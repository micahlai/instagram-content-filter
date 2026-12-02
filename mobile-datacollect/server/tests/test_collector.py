import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import io
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier, BoundedSemaphore
import unittest
from unittest.mock import patch

from server.app import create_app, encode_rating
from server.backfill import backfill_one, claim_reel, public_media


class FakeEncoders:
    revision = "test"

    def images(self, frames):
        return [[1, 0] for _ in frames]

    def audio(self, audio):
        return [0, 1], 2


class CollectorTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = Path(directory.name) / "ratings.sqlite3"
        self.app = create_app(FakeEncoders(), self.db, ["invite"])

    def call(self, path, body=None, code="invite", method="POST", content_type="application/json"):
        data = json.dumps(body).encode()
        env = {
            "PATH_INFO": path, "REQUEST_METHOD": method,
            "HTTP_AUTHORIZATION": "Bearer " + code, "CONTENT_TYPE": content_type,
            "CONTENT_LENGTH": str(len(data)), "wsgi.input": io.BytesIO(data),
        }
        status = []
        result = b"".join(self.app(env, lambda value, headers: status.append(value)))
        return int(status[0].split()[0]), json.loads(result)

    def rating(self, revision=1, value=3):
        return {
            "schema_version": 1,
            "installation_id": "c0a00000-0000-0000-0000-000000000001",
            "submission_id": f"c0b00000-0000-0000-0000-{revision:012d}",
            "reel_id": "DjMF012_-",
            "rating": value,
            "revision": revision,
            "platform": "ios",
            "rated_at_ms": 1700000000000,
            "capture_ms": 200, "player_muted": True, "video_duration_seconds": 20,
            "audio_status": "captured", "audio_source": "detached", "audio_start_seconds": 0,
            "audio_wav": base64.b64encode(b"sample audio").decode(),
            "frames": [{
                "fraction": 0.12, "seconds": 2.4, "source": "seek",
                "jpeg": base64.b64encode(b"sample frame").decode(),
            }],
        }

    def records(self):
        with closing(sqlite3.connect(self.db)) as connection:
            return [json.loads(row[0]) for row in connection.execute("SELECT record FROM ratings")]

    def test_invitation_and_input_validation(self):
        self.assertEqual(self.call("/health", method="GET")[0], 200)
        self.assertEqual(self.call("/v1/invite", code="wrong")[0], 401)
        self.assertEqual(self.call("/v1/invite")[0], 200)
        self.assertEqual(self.call("/v1/ratings", self.rating(value=6))[0], 400)
        self.assertEqual(self.call("/v1/ratings", self.rating(), code="wrong")[0], 401)
        self.assertEqual(self.records(), [])

    def test_embeddings_storage_and_retries(self):
        self.assertEqual(self.call("/v1/ratings", self.rating())[0], 201)
        self.assertEqual(self.call("/v1/ratings", self.rating())[0], 200)
        self.assertEqual(self.call("/v1/ratings", self.rating(3, 5))[0], 201)
        self.assertEqual(self.call("/v1/ratings", self.rating(2, 1))[0], 200)
        row, = self.records()
        self.assertEqual(row["rating"], 5)
        self.assertEqual(row["clip_model"], "MobileCLIP-S2")
        self.assertEqual(row["clap_vector"], [0, 1])
        self.assertEqual(row["frames"], [{"fraction": 0.12, "seconds": 2.4, "source": "seek", "vector": [1, 0]}])
        self.assertNotIn("audio_wav", row)

    def test_authenticated_json_upload_can_omit_content_type(self):
        self.assertEqual(self.call("/v1/ratings", self.rating(), content_type="")[0], 201)
        self.assertEqual(self.call("/v1/ratings", [], content_type="text/plain")[0], 400)

    def test_unavailable_evidence_does_not_prevent_submission(self):
        rating = self.rating()
        rating.update(audio_status="unavailable", audio_wav=None, audio_source=None,
                      audio_start_seconds=None, frames=[])
        self.assertEqual(self.call("/v1/ratings", rating)[0], 201)
        row, = self.records()
        self.assertEqual(row["audio_status"], "unavailable")
        self.assertIsNone(row["clap_vector"])
        self.assertEqual(row["frames"], [])

    def test_backfill_adds_missing_evidence_and_keeps_phone_frames(self):
        rating = self.rating()
        rating.update(audio_status="unavailable", audio_wav=None, audio_source=None, audio_start_seconds=None,
                      capture_diagnostics={"seek_issue": "seeked_timeout", "ignored": "private"})
        self.assertEqual(self.call("/v1/ratings", rating)[0], 201)

        def retrieve(shortcode, frames, audio):
            self.assertEqual((shortcode, frames, audio), (rating["reel_id"], True, True))
            return [
                ({"fraction": 0.12, "seconds": 2.5, "source": "server_seek"}, b"frame"),
                ({"fraction": 0.34, "seconds": 6.8, "source": "server_seek"}, b"frame"),
            ], b"audio", "decoded"

        slot = BoundedSemaphore(1)
        self.assertTrue(backfill_one(self.db, FakeEncoders(), slot, retrieve))
        row, = self.records()
        self.assertEqual([frame["source"] for frame in row["frames"]], ["seek", "server_seek"])
        self.assertEqual(row["audio_source"], "server")
        self.assertEqual(row["capture_diagnostics"], {"seek_issue": "seeked_timeout"})
        self.assertFalse(backfill_one(self.db, FakeEncoders(), slot, retrieve))

    def test_backfill_fetches_a_separate_soundtrack_when_video_has_no_audio(self):
        frame = ({"fraction": 0.12, "seconds": 2.5, "source": "server_seek"}, b"frame")
        with patch("server.backfill.download", return_value="downloaded") as download, \
                patch("server.backfill.extract_media", side_effect=[([frame], None), ([], b"audio")]):
            self.assertEqual(public_media("Example123", "ffmpeg", True, True), ([frame], b"audio", "decoded"))
        self.assertEqual(download.call_count, 2)
        self.assertIn("bestaudio", download.call_args.args[2])

    def test_two_workers_lease_distinct_reels_and_reclaim_an_expired_lease(self):
        for shortcode in ("ReelNumberOne", "ReelNumberTwo"):
            self.assertEqual(self.call("/v1/ratings", dict(self.rating(), reel_id=shortcode))[0], 201)
        with ThreadPoolExecutor(max_workers=2) as workers:
            first, second = workers.map(lambda _: claim_reel(self.db), range(2))
        self.assertEqual({first[0], second[0]}, {"ReelNumberOne", "ReelNumberTwo"})
        self.assertIsNone(claim_reel(self.db))
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("UPDATE backfill_queue SET lease_until=0 WHERE reel_id=?", (first[0],))
        reclaimed = claim_reel(self.db)
        self.assertEqual(reclaimed[0], first[0])
        self.assertNotEqual(reclaimed[1], first[1])

    def test_frame_and_audio_inference_can_run_concurrently(self):
        ready = Barrier(2, timeout=2)

        class SynchronizedEncoders(FakeEncoders):
            def images(self, frames):
                ready.wait()
                return super().images(frames)

            def audio(self, audio):
                ready.wait()
                return super().audio(audio)

        with ThreadPoolExecutor(max_workers=1) as clip, ThreadPoolExecutor(max_workers=1) as clap:
            result = encode_rating({}, [({"fraction": 0.12}, b"frame")], b"audio",
                                   SynchronizedEncoders(), (clip, clap))
        self.assertEqual(result["frames"][0]["vector"], [1, 0])
        self.assertEqual(result["clap_vector"], [0, 1])
