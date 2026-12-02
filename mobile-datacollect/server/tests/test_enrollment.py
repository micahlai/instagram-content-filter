import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import sqlite3
import unittest
from unittest.mock import patch
from uuid import uuid4

import cbor2
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from cryptography.x509.oid import NameOID

from server.app import create_app
from server.enrollment import Enrollment, NONCE_OID, PRODUCTION_AAGUID, verify_attestation
import test_collector
from test_collector import FakeEncoders


def make_attestation(app_id, challenge, category=b"\x02\x00\x00\x00"):
    now = datetime.now(timezone.utc)

    def certificate(name, key, issuer, issuer_key, ca, nonce=None):
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        builder = (
            x509.CertificateBuilder().subject_name(subject).issuer_name(issuer or subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca, None), critical=True)
        )
        if nonce is not None:
            builder = builder.add_extension(
                x509.UnrecognizedExtension(NONCE_OID, bytes.fromhex("3024a1220420") + nonce), critical=False
            )
        return builder.sign(issuer_key, hashes.SHA256())

    root_key, inter_key, leaf_key = (ec.generate_private_key(ec.SECP256R1()) for _ in range(3))
    root = certificate("Root", root_key, None, root_key, True)
    intermediate = certificate("Intermediate", inter_key, root.subject, root_key, True)
    point = leaf_key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    identifier = sha256(point).digest()
    auth = (sha256(app_id.encode()).digest() + b"\x40" + bytes(4) + PRODUCTION_AAGUID
            + b"\x00\x20" + identifier
            + cbor2.dumps({1: 2, 3: -7, -1: 1, -2: point[1:33], -3: point[33:]})
            + cbor2.dumps({"apple_validation_category_01": category}))
    nonce = sha256(auth + sha256(challenge.encode()).digest()).digest()
    leaf = certificate("Credential", leaf_key, intermediate.subject, inter_key, False, nonce)
    blob = cbor2.dumps({
        "fmt": "apple-appattest",
        "attStmt": {"x5c": [leaf.public_bytes(Encoding.DER), intermediate.public_bytes(Encoding.DER)]},
        "authData": auth,
    })
    return root, identifier, blob


class EnrollmentTest(unittest.TestCase):
    setUp = test_collector.CollectorTest.setUp
    rating = test_collector.CollectorTest.rating
    call = test_collector.CollectorTest.call

    def test_enrollment_replay_scope_and_revocation(self):
        enrollment = Enrollment(self.db, "0123456789")
        self.app = create_app(FakeEncoders(), self.db, ["invite"], enrollment)
        row = self.rating()
        identity = {"installation_id": row["installation_id"]}
        endpoint = "/v1/enrollment/challenge"
        status, issued = self.call(endpoint, identity, code="")
        self.assertEqual(status, 200)
        challenge = issued["challenge"]
        root, key_id, blob = make_attestation(enrollment.app_id, challenge)
        enrollment.root = root
        completed = {
            **identity, "challenge": challenge, "key_id": base64.b64encode(key_id).decode(),
            "attestation": base64.b64encode(blob).decode(),
        }
        endpoint = "/v1/enrollment/complete"
        self.assertEqual(self.call(endpoint, {**completed, "installation_id": str(uuid4())}, code="")[0], 401)
        status, session = self.call(endpoint, completed, code="")
        self.assertEqual(status, 201)
        self.assertEqual(self.call(endpoint, completed, code="")[0], 401)
        token = session["token"]
        self.assertEqual(self.call("/v1/ratings", {**row, "installation_id": str(uuid4())}, code=token)[0], 403)
        self.assertEqual(self.call("/v1/ratings", row, code=token)[0], 201)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE enrollment_tokens SET revoked = 1")
        self.assertEqual(self.call("/v1/ratings", row, code=token)[0], 401)

    def test_challenge_expires(self):
        enrollment = Enrollment(self.db, "0123456789")
        installation = str(uuid4())
        with patch("server.enrollment.time", return_value=1000):
            challenge = enrollment.issue_challenge(installation)
        with patch("server.enrollment.time", return_value=1300), patch("server.enrollment.verify_attestation") as verify:
            self.assertIsNone(enrollment.complete(installation, challenge, b"", b""))
            verify.assert_not_called()

    def test_rejects_wrong_app_challenge_category_and_root(self):
        app_id = "0123456789.com.micahlai.reelratings"
        root, key, blob = make_attestation(app_id, "challenge")
        self.assertTrue(verify_attestation(blob, key, "challenge", app_id, root))
        self.assertFalse(verify_attestation(blob, key, "wrong", app_id, root))
        self.assertFalse(verify_attestation(blob, key, "challenge", app_id + ".other", root))
        other_root, other_key, other_blob = make_attestation(app_id, "challenge", b"\x05\x00\x00\x00")
        self.assertFalse(verify_attestation(blob, key, "challenge", app_id, other_root))
        self.assertFalse(verify_attestation(other_blob, other_key, "challenge", app_id, other_root))
