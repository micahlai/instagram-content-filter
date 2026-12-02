"""Retrieve public media for submitted ratings with missing evidence."""
from contextlib import closing
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import time
from uuid import uuid4

from .app import FRAME_POINTS, REEL_ID, encode_rating

logger = logging.getLogger(__name__)
MAX_DOWNLOAD = 32 * 1024 * 1024
RETRY_SECONDS = 30 * 60
MAX_ATTEMPTS = 2
LEASE_SECONDS = 300
DOWNLOAD_WORKERS = 2


def extract_media(path, ffmpeg, want_frames, want_audio):
    command = [ffmpeg, "-nostdin", "-hide_banner", "-protocol_whitelist", "file,pipe"]
    probe = subprocess.run(command + ["-i", str(path)], capture_output=True, timeout=10)
    match = re.search(rb"Duration: (\d+):(\d+):([\d.]+)", probe.stderr)
    frames = []
    if want_frames and match:
        hours, minutes, seconds = map(float, match.groups())
        duration = hours * 3600 + minutes * 60 + seconds
        if 0 < duration <= 3600:
            for fraction in FRAME_POINTS:
                position = round(duration * fraction, 3)
                sample = subprocess.run(
                    command + ["-loglevel", "error", "-ss", str(position), "-i", str(path),
                               "-map", "0:v:0", "-vf", "scale=384:384:force_original_aspect_ratio=decrease",
                               "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
                    capture_output=True, timeout=10,
                )
                if sample.returncode == 0 and sample.stdout:
                    frames.append(({"fraction": fraction, "seconds": position, "source": "server_seek"}, sample.stdout))
    audio = None
    if want_audio:
        destination = path.parent / "audio.wav"
        sample = subprocess.run(
            command + ["-loglevel", "error", "-i", str(path), "-map", "0:a:0", "-t", "10",
                       "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(destination)],
            capture_output=True, timeout=10,
        )
        if sample.returncode == 0 and destination.is_file():
            audio = destination.read_bytes()
    return frames, audio


def download(shortcode, path, formats):
    result = subprocess.run([
        sys.executable, "-S", "-m", "yt_dlp", "--ignore-config", "--no-plugin-dirs", "--no-cookies",
        "--no-cookies-from-browser", "--no-playlist", "--no-cache-dir", "--socket-timeout", "6",
        "--retries", "0", "--extractor-retries", "0", "--fragment-retries", "0",
        "--max-filesize", str(MAX_DOWNLOAD), "--downloader", "native",
        "-f", formats, "-o", str(path), "--", f"https://www.instagram.com/reel/{shortcode}/",
    ], capture_output=True, timeout=28, env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
        cwd=path.parent)
    if result.returncode == 0 and path.is_file() and path.stat().st_size <= MAX_DOWNLOAD:
        return "downloaded"
    error = result.stderr.lower()
    if b"http error 429" in error or b"too many requests" in error:
        return "rate_limited"
    if b"403" in error and b"forbidden" in error:
        return "access_denied"
    if b"login required" in error or b"locked behind the login" in error:
        return "login_or_unavailable"
    return "public_media_unavailable"


def public_media(shortcode, ffmpeg, want_frames, want_audio):
    if not REEL_ID.fullmatch(shortcode):
        raise ValueError("Invalid Reel shortcode")
    with TemporaryDirectory(prefix="reels-backfill-") as temporary:
        directory = Path(temporary)
        frames, audio, outcome = [], None, "public_media_unavailable"
        if want_frames:
            video = directory / "reel.mp4"
            formats = "best[ext=mp4][protocol=https][height<=1280]/bestvideo[ext=mp4][protocol=https][height<=1280]"
            outcome = download(shortcode, video, formats)
            if outcome == "downloaded":
                frames, audio = extract_media(video, ffmpeg, True, want_audio)
        if want_audio and audio is None and outcome not in ("rate_limited", "access_denied", "login_or_unavailable"):
            soundtrack = directory / "soundtrack.m4a"
            formats = "bestaudio[protocol=https][ext=m4a]/bestaudio[protocol=https]/best[protocol=https][ext=mp4]"
            try:
                outcome = download(shortcode, soundtrack, formats)
                if outcome == "downloaded":
                    _, audio = extract_media(soundtrack, ffmpeg, False, True)
            except (OSError, subprocess.TimeoutExpired):
                outcome = "retrieval_error"
        if frames or audio:
            return frames, audio, "decoded"
        return [], None, "no_decodable_evidence" if outcome == "downloaded" else outcome


NEEDS_BACKFILL = """
    (json_array_length(record, '$.frames') < 4 OR json_type(record, '$.clap_vector') = 'null')
    AND coalesce(json_extract(record, '$.backfill.attempts'), 0) < ?
"""
READY_AT = "coalesce(json_extract(record, '$.backfill.retry_at'), 0)"


def seed_backfills(db_path):
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute(f"""
            INSERT INTO backfill_queue(reel_id, run_after)
            SELECT reel_id, min({READY_AT}) FROM ratings WHERE {NEEDS_BACKFILL}
            GROUP BY reel_id
            ON CONFLICT(reel_id) DO UPDATE SET run_after = min(run_after, excluded.run_after)
        """, (MAX_ATTEMPTS,))


def claim_reel(db_path):
    now = int(time())
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        job = db.execute("""
            SELECT reel_id FROM backfill_queue
            WHERE run_after <= ? AND lease_until <= ?
            ORDER BY run_after, reel_id LIMIT 1
        """, (now, now)).fetchone()
        if job is None:
            return None
        shortcode, = job
        token = uuid4().hex
        db.execute("UPDATE backfill_queue SET lease_until = ?, lease_token = ? WHERE reel_id = ?",
                   (now + LEASE_SECONDS, token, shortcode))
        return shortcode, token


def backfill_one(db_path, models, encoder_slot, retrieve, workers=None):
    claimed = claim_reel(db_path)
    if claimed is None:
        return False
    shortcode, token = claimed
    try:
        process_reel(db_path, shortcode, models, encoder_slot, retrieve, workers)
    except BaseException:
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("UPDATE backfill_queue SET lease_until = ?, lease_token = NULL "
                       "WHERE reel_id = ? AND lease_token = ?", (int(time()) + 30, shortcode, token))
        raise
    else:
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            next_attempt, = db.execute(f"""
                SELECT min({READY_AT}) FROM ratings WHERE reel_id = ? AND {NEEDS_BACKFILL}
            """, (shortcode, MAX_ATTEMPTS)).fetchone()
            if next_attempt is None:
                db.execute("DELETE FROM backfill_queue WHERE reel_id = ? AND lease_token = ?", (shortcode, token))
            else:
                db.execute("""
                    UPDATE backfill_queue SET run_after = ?, lease_until = 0, lease_token = NULL
                    WHERE reel_id = ? AND lease_token = ?
                """, (next_attempt, shortcode, token))
    return True


def process_reel(db_path, shortcode, models, encoder_slot, retrieve, workers):
    with closing(sqlite3.connect(db_path)) as db:
        rows = db.execute("SELECT record FROM ratings WHERE reel_id = ?", (shortcode,)).fetchall()
    records = [(value[0], json.loads(value[0])) for value in rows]
    records = [(before, row) for before, row in records if
               (len(row["frames"]) < 4 or row.get("clap_vector") is None)
               and row.get("backfill", {}).get("attempts", 0) < MAX_ATTEMPTS
               and row.get("backfill", {}).get("retry_at", 0) <= int(time())]
    if not records:
        return
    want_frames = any(len(row["frames"]) < 4 for _, row in records)
    want_audio = any(row.get("clap_vector") is None for _, row in records)
    try:
        frames, audio, outcome = retrieve(shortcode, want_frames, want_audio)
    except (OSError, subprocess.TimeoutExpired):
        frames, audio, outcome = [], None, "retrieval_error"
    enriched = {}
    if frames or audio:
        if not encoder_slot.acquire(timeout=10):
            return
        try:
            enriched = encode_rating({}, frames, audio, models, workers)
        finally:
            encoder_slot.release()
    next_retry = int(time()) + RETRY_SECONDS
    with closing(sqlite3.connect(db_path)) as db, db:
        for before, row in records:
            old_frames = {frame["fraction"]: frame for frame in row["frames"]}
            for frame in enriched.get("frames", []):
                old_frames.setdefault(frame["fraction"], frame)
            row["frames"] = [old_frames[fraction] for fraction in FRAME_POINTS if fraction in old_frames]
            if row.get("clap_vector") is None and enriched.get("clap_vector") is not None:
                row.update(clap_vector=enriched["clap_vector"], audio_seconds=enriched["audio_seconds"],
                           clap_revision=enriched["clap_revision"], audio_status="captured",
                           audio_source="server", audio_start_seconds=0)
            attempts = row.get("backfill", {}).get("attempts", 0) + 1
            row["backfill"] = {"attempts": attempts, "retry_at": next_retry, "outcome": outcome}
            db.execute("UPDATE ratings SET record = ? WHERE installation_id = ? AND reel_id = ? AND record = ?",
                       (json.dumps(row, allow_nan=False, separators=(",", ":")), row["installation_id"], shortcode, before))
    logger.info("Public Reel backfill outcome=%s frames=%d audio=%s", outcome,
                len(enriched.get("frames", [])), enriched.get("clap_vector") is not None)


def start_backfill(db_path, models, encoder_slot, workers):
    import imageio_ffmpeg

    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    seed_backfills(db_path)
    stop = Event()

    def retrieve(shortcode, frames, audio):
        return public_media(shortcode, ffmpeg, frames, audio)

    def run():
        while not stop.is_set():
            try:
                wait = 5 if backfill_one(db_path, models, encoder_slot, retrieve, workers) else 8
            except Exception:
                logger.exception("Public Reel backfill worker failed")
                wait = 30
            stop.wait(wait)

    for index in range(DOWNLOAD_WORKERS):
        Thread(target=run, name=f"public-reel-backfill-{index + 1}", daemon=True).start()
    return stop
