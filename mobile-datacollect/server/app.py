"""Invitation-only Reel ratings and in-memory media inference."""
import base64
import binascii
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
import hmac
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from threading import BoundedSemaphore
from time import monotonic
from datetime import datetime, timezone
import wave

from .encoders import CLAP_MODEL, CLIP_CHECKPOINT, CLIP_MODEL, Encoders

MAX_REQUEST_BYTES = 1_000_000
logger = logging.getLogger(__name__)
FRAME_POINTS = (0.12, 0.34, 0.58, 0.82)
AUDIO_STATES = {"captured", "pending", "unreadable", "unavailable"}
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")
REEL_ID = re.compile(r"[\w-]{3,32}\Z", re.ASCII)
CAPTURE_ISSUES = {
    "frame_not_ready", "frame_too_large", "canvas_empty", "canvas_security", "canvas_failed",
    "media_error", "capture_aborted", "loadedmetadata_timeout", "seeked_timeout", "loadeddata_timeout",
    "duration_unavailable", "seek_failed", "audio_api_unavailable", "audio_fetch", "audio_read", "audio_decode",
}
CAPTURE_DIAGNOSTICS = {
    "source_kind": {"blob", "https", "unavailable"},
    "seek_issue": CAPTURE_ISSUES,
    "playback_issue": CAPTURE_ISSUES,
    "audio_issue": CAPTURE_ISSUES,
    "preparation": {"finished", "pending", "not_started"},
    "frame_input": {"local_blob", "direct"},
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS ratings (
    installation_id TEXT NOT NULL,
    reel_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (installation_id, reel_id)
) WITHOUT ROWID
"""
BACKFILL_SCHEMA = """
CREATE TABLE IF NOT EXISTS backfill_queue (
    reel_id TEXT PRIMARY KEY,
    run_after INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT
) WITHOUT ROWID
"""


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def number(value, minimum, maximum):
    if type(value) not in (int, float) or not minimum <= value <= maximum:
        raise ValueError("Invalid numeric field")
    return value


def identity(value, pattern):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError("Invalid identifier")
    return value


def decode(value, maximum):
    if not isinstance(value, str) or len(value) > 4 * ((maximum + 2) // 3):
        raise ValueError("Encoded media exceeds capture limits")
    decoded = base64.b64decode(value, validate=True)
    if not decoded or len(decoded) > maximum:
        raise ValueError("Invalid media length")
    return decoded


def parse_rating(body):
    if not isinstance(body, dict) or body.get("schema_version") != 1:
        raise ValueError("Invalid schema version")
    installation = identity(body.get("installation_id"), UUID)
    submission = identity(body.get("submission_id"), UUID)
    reel = identity(body.get("reel_id"), REEL_ID)
    score, revision = body.get("rating"), body.get("revision")
    if type(score) is not int or not 1 <= score <= 5:
        raise ValueError("Rating must be 1–5")
    if type(revision) is not int or not 0 < revision < 2**53:
        raise ValueError("Invalid client revision")
    if body.get("platform") not in ("ios", "android"):
        raise ValueError("Invalid platform")
    duration = body.get("video_duration_seconds")
    muted = body.get("player_muted")
    if muted is not None and type(muted) is not bool:
        raise ValueError("Invalid mute state")
    latency = body.get("capture_ms")
    audio_state = body.get("audio_status")
    if not isinstance(audio_state, str) or audio_state not in AUDIO_STATES:
        raise ValueError("Invalid audio status")
    raw_frames = body.get("frames")
    if not isinstance(raw_frames, list) or len(raw_frames) > len(FRAME_POINTS):
        raise ValueError("Invalid frames")
    frames = {}
    for frame in raw_frames:
        if not isinstance(frame, dict):
            raise ValueError("Invalid frame")
        point = frame.get("fraction")
        if type(point) not in (int, float) or point not in FRAME_POINTS or point in frames:
            raise ValueError("Invalid frame target")
        if frame.get("source") not in ("seek", "playback"):
            raise ValueError("Invalid frame source")
        time = number(frame.get("seconds"), 0, 3600)
        media = decode(frame.get("jpeg"), 100_000)
        frames[point] = ({"fraction": point, "seconds": time, "source": frame["source"]}, media)

    waveform = body.get("audio_wav")
    audio = decode(waveform, 320_044) if waveform is not None else None
    if bool(audio) != (audio_state == "captured"):
        raise ValueError("Audio status does not match evidence")
    audio_source = body.get("audio_source")
    audio_start = body.get("audio_start_seconds")
    if audio:
        if audio_source not in ("detached", "playback"):
            raise ValueError("Invalid audio source")
        number(audio_start, 0, 3600)
    elif audio_source is not None or audio_start is not None:
        raise ValueError("Audio metadata requires captured audio")
    record = {
        "schema_version": 1,
        "installation_id": installation,
        "submission_id": submission,
        "reel_id": reel,
        "rating": score,
        "revision": revision,
        "rated_at_ms": number(body.get("rated_at_ms"), 0, 2**53 - 1),
        "platform": body["platform"],
        "received_at": utc_now(),
        "video_duration_seconds": None if duration is None else number(duration, 0, 3600),
        "player_muted": muted,
        "capture_ms": None if latency is None else number(latency, 0, 120_000),
        "requested_frame_fractions": FRAME_POINTS,
        "audio_status": audio_state,
        "audio_source": audio_source,
        "audio_start_seconds": audio_start,
    }
    diagnostics = body.get("capture_diagnostics")
    if isinstance(diagnostics, dict):
        record["capture_diagnostics"] = {
            key: value for key, choices in CAPTURE_DIAGNOSTICS.items()
            if isinstance(value := diagnostics.get(key), str) and value in choices
        }
    entries = [frames[point] for point in FRAME_POINTS if point in frames]
    return record, entries, audio


class Ratings:
    def __init__(self, path):
        self.path = path
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as connection, connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute(SCHEMA)
            connection.execute(BACKFILL_SCHEMA)

    def already_received(self, row):
        with closing(sqlite3.connect(self.path)) as connection:
            existing = connection.execute(
                "SELECT revision, submission_id FROM ratings WHERE installation_id = ? AND reel_id = ?",
                (row["installation_id"], row["reel_id"]),
            ).fetchone()
        return existing is not None and existing >= (row["revision"], row["submission_id"])

    def save(self, row):
        with closing(sqlite3.connect(self.path)) as connection, connection:
            saved = connection.execute(
                """
                INSERT INTO ratings VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(installation_id, reel_id) DO UPDATE SET
                  submission_id = excluded.submission_id,
                  revision = excluded.revision,
                  record = excluded.record
                WHERE (excluded.revision, excluded.submission_id) > (ratings.revision, ratings.submission_id)
                """,
                (row["installation_id"], row["reel_id"], row["submission_id"], row["revision"],
                 json.dumps(row, allow_nan=False, separators=(",", ":"))),
            )
            if saved.rowcount and (len(row["frames"]) < len(FRAME_POINTS) or row["clap_vector"] is None):
                connection.execute("""
                    INSERT INTO backfill_queue(reel_id, run_after) VALUES (?, 0)
                    ON CONFLICT(reel_id) DO UPDATE SET run_after = 0
                """, (row["reel_id"],))


def encode_rating(row, frames, audio, encoders, workers=None):
    row.update(clip_model=CLIP_MODEL, clip_checkpoint=CLIP_CHECKPOINT, clap_model=CLAP_MODEL,
               clap_revision=encoders.revision, frames=[], clap_vector=None, audio_seconds=None)

    def images():
        return encoders.images([media for _, media in frames])

    # One worker per model prevents simultaneous calls into the same model while
    # allowing frame and audio preprocessing and inference to overlap.
    image_job = workers[0].submit(images) if frames and workers else None
    audio_job = workers[1].submit(encoders.audio, audio) if audio and workers else None
    try:
        if frames:
            try:
                vectors = image_job.result() if image_job else images()
                row["frames"] = [{**metadata, "vector": vector} for (metadata, _), vector in zip(frames, vectors)]
            except (ValueError, OSError):
                row["visual_error"] = "invalid_media"
        if audio:
            try:
                row["clap_vector"], row["audio_seconds"] = audio_job.result() if audio_job else encoders.audio(audio)
            except (ValueError, EOFError, wave.Error):
                row["audio_status"] = "invalid_media"
    finally:
        # Keep admission control in effect until both jobs are done, even if one raises.
        if audio_job:
            wait([audio_job])
    return row


def response(start, http_status, **body):
    data = json.dumps(body).encode("utf-8")
    start(http_status, [("Content-Type", "application/json"), ("Content-Length", str(len(data))),
                        ("Cache-Control", "no-store")])
    return [data]


def create_app(encoders=None, db_path=None, invite_codes=None, enrollment=None, backfill=False):
    codes = invite_codes if invite_codes is not None else os.getenv("COLLECTION_INVITE_CODES", "").split(",")
    codes = [code.strip().encode() for code in codes if code.strip()]
    ratings = Ratings(db_path or os.getenv("COLLECTION_DB", "data/ratings.sqlite3"))
    team_id = os.getenv("COLLECTION_APPLE_TEAM_ID")
    if enrollment is None and team_id:
        from .enrollment import Enrollment
        enrollment = Enrollment(ratings.path, team_id)
    if not codes and enrollment is None:
        raise RuntimeError("Configure invite codes or Apple App Attest enrollment")
    models = encoders if encoders is not None else Encoders()
    workers = (ThreadPoolExecutor(max_workers=1, thread_name_prefix="mobileclip"),
               ThreadPoolExecutor(max_workers=1, thread_name_prefix="clap"))
    available = BoundedSemaphore(2)
    if backfill:
        from .backfill import start_backfill
        start_backfill(ratings.path, models, available, workers)

    def enroll(path, environ, start):
        if enrollment is None:
            return response(start, "503 Service Unavailable", error="enrollment_disabled")
        from .enrollment import CHALLENGE_PATTERN, decode_bytes
        try:
            length = int(environ.get("CONTENT_LENGTH") or 0)
            if not 0 < length <= 32_000:
                return response(start, "413 Content Too Large", error="invalid_length")
            body = json.loads(environ["wsgi.input"].read(length))
            installation = identity(body["installation_id"], UUID)
            if path == "/v1/enrollment/challenge":
                challenge = enrollment.issue_challenge(installation)
                if not challenge:
                    return response(start, "429 Too Many Requests", error="enrollment_busy")
                return response(start, "200 OK", challenge=challenge)
            challenge = identity(body["challenge"], CHALLENGE_PATTERN)
            key_id = decode_bytes(body["key_id"], 48)
            attestation = decode_bytes(body["attestation"], 30_000)
            if len(key_id) != 32:
                raise ValueError("Invalid key ID")
            token = enrollment.complete(installation, challenge, key_id, attestation)
        except (ValueError, KeyError, TypeError, UnicodeError, RecursionError):
            return response(start, "400 Bad Request", error="invalid_enrollment")
        if not token:
            return response(start, "401 Unauthorized", error="app_verification_failed")
        return response(start, "201 Created", token=token)

    def dispatch(environ, start):
        path, method = environ.get("PATH_INFO"), environ.get("REQUEST_METHOD")
        if path == "/health" and method == "GET":
            return response(start, "200 OK", status="ok", clip=CLIP_MODEL, clap=CLAP_MODEL,
                            device=getattr(models, "device", "cpu"))
        if method == "POST" and path in ("/v1/enrollment/challenge", "/v1/enrollment/complete"):
            return enroll(path, environ, start)
        if path not in ("/v1/invite", "/v1/ratings") or method != "POST":
            return response(start, "404 Not Found", error="not_found")
        auth = environ.get("HTTP_AUTHORIZATION", "")
        token = auth[7:].encode("utf-8") if auth.startswith("Bearer ") and len(auth) <= 263 else b""
        has_invite = any(hmac.compare_digest(token, code) for code in codes)
        installation = (
            enrollment.installation_for(token.decode("utf-8"))
            if not has_invite and enrollment is not None and path == "/v1/ratings" else None
        )
        if not has_invite and installation is None:
            return response(start, "401 Unauthorized", error="invalid_invite")
        if path == "/v1/invite":
            return response(start, "200 OK", status="ok")
        # The bearer credential, size limit, and rating schema gate this endpoint.
        # Parse the JSON body even when the mobile networking stack omits its media type.
        try:
            length = int(environ.get("CONTENT_LENGTH") or 0)
            if not 0 < length <= MAX_REQUEST_BYTES:
                return response(start, "413 Content Too Large", error="invalid_length")
            row, frames, audio = parse_rating(json.loads(environ["wsgi.input"].read(length)))
        except (ValueError, binascii.Error, UnicodeError, RecursionError):
            return response(start, "400 Bad Request", error="invalid_rating")
        if installation is not None and (row["installation_id"] != installation or row["platform"] != "ios"):
            return response(start, "403 Forbidden", error="installation_mismatch")
        if ratings.already_received(row):
            return response(start, "200 OK", status="received")
        if (frames or audio) and not available.acquire(timeout=10):
            return response(start, "429 Too Many Requests", error="encoder_busy")
        try:
            ratings.save(encode_rating(row, frames, audio, models, workers))
        finally:
            if frames or audio:
                available.release()
        return response(start, "201 Created", status="received")

    def application(environ, start):
        if environ.get("PATH_INFO") != "/v1/ratings" or environ.get("REQUEST_METHOD") != "POST":
            return dispatch(environ, start)
        began = monotonic()
        status = None

        def record_status(value, headers):
            nonlocal status
            status = value.split(" ", 1)[0]
            return start(value, headers)

        try:
            result = dispatch(environ, record_status)
        except Exception:
            logger.exception("Rating upload failed")
            return response(start, "503 Service Unavailable", error="collector_unavailable")
        reason = json.loads(result[0]).get("error", "received")
        logger.info("Rating upload status=%s result=%s duration_ms=%.0f", status, reason,
                    (monotonic() - began) * 1000)
        return result

    return application


if __name__ == "__main__":
    from wsgiref.simple_server import make_server

    host, port = os.getenv("COLLECTION_BIND", "127.0.0.1"), int(os.getenv("PORT", "8080"))
    with make_server(host, port, create_app()) as server:
        print(f"Collection service listening at {host}:{port}", flush=True)
        server.serve_forever()
