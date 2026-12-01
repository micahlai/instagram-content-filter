import io
import json
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "classifier"))
from policy import TOPICS, FixtureClassifier, response
from server import Handler, parse_evidence


class Connection:
    def __init__(self, request):
        self.input, self.output = io.BytesIO(request), bytearray()

    def makefile(self, mode, *_):
        assert mode == "rb"
        return self.input

    def sendall(self, data):
        self.output.extend(data)

    def settimeout(self, _):
        pass


def request(raw):
    connection = Connection(raw)
    server = SimpleNamespace(classifier=FixtureClassifier(), model_lock=threading.Lock())
    Handler(connection, ("127.0.0.1", 9999), server)
    return bytes(connection.output)


class ClassifierTest(unittest.TestCase):
    def test_poster_only_cannot_admit(self):
        visual = {topic: 0.1 for topic in TOPICS} | {"art": 0.5}
        poster_only = response(visual, {}, False, False)
        self.assertEqual(poster_only["verdict"], "uncertain")
        self.assertEqual(poster_only["reason"], "no_video_frame")
        self.assertEqual(response(visual, {}, False, True)["verdict"], "allow")
        self.assertEqual(response(visual, {}, True, True)["verdict"], "skip")

    def test_close_scores_are_distinct_from_an_unwanted_topic(self):
        visual = {topic: 0.1 for topic in TOPICS} | {"art": 0.31, "filmmaking": 0.30}
        ambiguous = response(visual, {}, False, True)
        self.assertEqual(ambiguous["verdict"], "uncertain")
        self.assertEqual(ambiguous["reason"], "close_topics")
        visual["unwanted"] = 0.6
        rejected = response(visual, {}, False, True)
        self.assertEqual(rejected["verdict"], "skip")
        self.assertEqual(rejected["reason"], "other_topic")

    def test_validates_evidence(self):
        with self.assertRaises(ValueError):
            parse_evidence(b'{"frames":["https://example.com/image.jpg"],"text":"","poster":""}')

    def test_loopback_request_contract_without_a_listener(self):
        body = json.dumps({"frames": ["data:image/jpeg;base64,AAAA"], "text": "fixture art", "poster": ""}).encode()
        headers = b"POST /classify HTTP/1.0\r\nContent-Length: " + str(len(body)).encode() + b"\r\n"
        rejected = request(headers + b"\r\n" + body)
        self.assertTrue(rejected.startswith(b"HTTP/1.0 403"))
        accepted = request(headers + b"X-Reels-Filter: 1\r\n\r\n" + body)
        self.assertTrue(accepted.startswith(b"HTTP/1.0 200"))
        self.assertEqual(json.loads(accepted.split(b"\r\n\r\n", 1)[1])["verdict"], "allow")

    def test_fixture_media_is_seekable(self):
        data = request(b"GET /fixture/sample.mp4 HTTP/1.0\r\nRange: bytes=4-7\r\n\r\n")
        self.assertTrue(data.startswith(b"HTTP/1.0 206"))
        self.assertEqual(data.split(b"\r\n\r\n", 1)[1], b"ftyp")


if __name__ == "__main__":
    unittest.main()
