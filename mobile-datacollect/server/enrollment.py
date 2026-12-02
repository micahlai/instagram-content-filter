"""Apple App Attest enrollment and scoped pilot tokens."""
import base64
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import logging
from pathlib import Path
import re
import secrets
import sqlite3
from time import time

import cbor2
from cryptography import x509
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ObjectIdentifier

APP_ID = "com.micahlai.reelratings"
ROOT_PATH = Path(__file__).with_name("apple-app-attestation-root.pem")
NONCE_OID = ObjectIdentifier("1.2.840.113635.100.8.2")
PRODUCTION_AAGUID = b"appattest" + bytes(7)
CHALLENGE_SECONDS = 300
TOKEN_SECONDS = 90 * 24 * 60 * 60
TOKEN_PATTERN = re.compile(r"rra_[A-Za-z0-9_-]{43}\Z")
CHALLENGE_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
logger = logging.getLogger(__name__)


def reject(reason):
    logger.info("App Attest rejected: %s", reason)
    return False


def decode_bytes(value, maximum):
    if not isinstance(value, str) or len(value) > maximum:
        raise ValueError("Invalid encoded data")
    return base64.b64decode(value, validate=True)


def certificate_valid(cert, now, ca):
    constraints = cert.extensions.get_extension_for_class(x509.BasicConstraints).value
    return constraints.ca is ca and cert.not_valid_before_utc <= now <= cert.not_valid_after_utc


def verify_attestation(blob, key_id, challenge, app_id, root, now=None):
    now = now or datetime.now(timezone.utc)
    try:
        stream = BytesIO(blob)
        attestation = cbor2.load(stream)
        if stream.read(1) or attestation["fmt"] != "apple-appattest":
            return reject("attestation format")
        auth = attestation["authData"]
        chain = attestation["attStmt"]["x5c"]
        if (not isinstance(auth, bytes) or len(auth) < 88 or not auth[32] & 0x40
                or not isinstance(chain, list) or len(chain) != 2
                or any(not isinstance(der, bytes) or len(der) > 4096 for der in chain)):
            return reject("authenticator data or certificate chain shape")
        leaf, intermediate = [x509.load_der_x509_certificate(der) for der in chain]
        intermediate.verify_directly_issued_by(root)
        leaf.verify_directly_issued_by(intermediate)
        if not (certificate_valid(root, now, True) and certificate_valid(intermediate, now, True)
                and certificate_valid(leaf, now, False)):
            return reject("certificate validity")
        nonce = sha256(auth + sha256(challenge.encode("ascii")).digest()).digest()
        # Apple's extension is a DER sequence containing one explicit [1] octet string.
        extension = leaf.extensions.get_extension_for_oid(NONCE_OID).value
        if extension.value != bytes.fromhex("3024a1220420") + nonce:
            return reject("nonce mismatch")
        key = leaf.public_key()
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
            return reject("certificate public key type")
        point = key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        if sha256(point).digest() != key_id or auth[53:55] != bytes((0, 32)) or auth[55:87] != key_id:
            return reject("key ID mismatch")
        if auth[:32] != sha256(app_id.encode()).digest():
            return reject("app ID mismatch")
        if auth[33:37] != bytes(4):
            return reject("signature counter")
        if auth[37:53] != PRODUCTION_AAGUID:
            return reject("attestation environment")
        trailing = BytesIO(auth[87:])
        cose = cbor2.load(trailing)
        if (cose[1], cose[3], cose[-1], cose[-2], cose[-3]) != (2, -7, 1, point[1:33], point[33:]):
            return reject("authenticator public key mismatch")
        # Apple may append its extension map without setting the WebAuthn ED bit.
        if trailing.tell() < len(auth) - 87:
            extensions = cbor2.load(trailing)
            if not isinstance(extensions, dict):
                return reject("authenticator extensions")
            if "apple_validation_category_01" in extensions:
                category = extensions["apple_validation_category_01"]
                if category != b"\x02\x00\x00\x00" and (type(category) is not int or category != 2):
                    return reject("launch category")
        elif auth[32] & 0x80:
            return reject("missing authenticator extensions")
        if trailing.read(1):
            return reject("unexpected trailing authenticator data")
        return True
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError, cbor2.CBORDecodeError,
            x509.ExtensionNotFound, x509.DuplicateExtension, InvalidSignature, UnsupportedAlgorithm) as error:
        return reject(type(error).__name__)


class Enrollment:
    def __init__(self, db_path, team_id):
        if not re.fullmatch(r"[A-Z0-9]{10}", team_id):
            raise ValueError("COLLECTION_APPLE_TEAM_ID must be a 10-character Team ID")
        self.path = db_path
        self.app_id = team_id + "." + APP_ID
        self.root = x509.load_pem_x509_certificate(ROOT_PATH.read_bytes())
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS enrollment_challenges (
                    challenge TEXT PRIMARY KEY, installation_id TEXT NOT NULL, expires INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS enrollment_tokens (
                    token_hash BLOB PRIMARY KEY, installation_id TEXT NOT NULL, key_id BLOB NOT NULL UNIQUE,
                    expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
                );
            """)

    def issue_challenge(self, installation):
        now = int(time())
        challenge = secrets.token_urlsafe(32)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM enrollment_challenges WHERE expires <= ?", (now,))
            if db.execute("SELECT COUNT(*) FROM enrollment_challenges").fetchone()[0] >= 300:
                return None
            db.execute("INSERT INTO enrollment_challenges VALUES (?, ?, ?)",
                       (challenge, installation, now + CHALLENGE_SECONDS))
        logger.info("App Attest challenge issued")
        return challenge

    def complete(self, installation, challenge, key_id, blob):
        with closing(sqlite3.connect(self.path)) as db, db:
            count = db.execute(
                "DELETE FROM enrollment_challenges WHERE challenge = ? AND installation_id = ? AND expires > ?",
                (challenge, installation, int(time())),
            ).rowcount
        if not count:
            reject("unknown, expired or used challenge")
            return None
        if not verify_attestation(blob, key_id, challenge, self.app_id, self.root):
            return None
        token = "rra_" + secrets.token_urlsafe(32)
        expires = int(time()) + TOKEN_SECONDS
        try:
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("INSERT INTO enrollment_tokens VALUES (?, ?, ?, ?, 0)",
                           (sha256(token.encode()).digest(), installation, key_id, expires))
        except sqlite3.IntegrityError:
            reject("key already enrolled")
            return None
        logger.info("App Attest enrollment completed")
        return token

    def installation_for(self, token):
        if not TOKEN_PATTERN.fullmatch(token):
            return None
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                "SELECT installation_id FROM enrollment_tokens WHERE token_hash = ? AND expires > ? AND revoked = 0",
                (sha256(token.encode()).digest(), int(time())),
            ).fetchone()
        return row[0] if row else None
