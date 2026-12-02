import io
import json
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "classifier"))
from policy import TOPICS, FixtureClassifier, custom_response, response
from server import BatchClassifier, Handler, parse_evidence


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
    classifier = FixtureClassifier()
    worker = BatchClassifier(classifier, batch_size=1)
    try:
        server = SimpleNamespace(classifier=classifier, batch_classifier=worker)
        Handler(connection, ("127.0.0.1", 9999), server)
    finally:
        worker.close()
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
        visual = {topic: 0.1 for topic in TOPICS} | {"art": 0.31, "low_value": 0.30}
        ambiguous = response(visual, {}, False, True)
        self.assertEqual(ambiguous["verdict"], "uncertain")
        self.assertEqual(ambiguous["reason"], "close_topics")
        visual["unwanted"] = 0.6
        rejected = response(visual, {}, False, True)
        self.assertEqual(rejected["verdict"], "skip")
        self.assertEqual(rejected["reason"], "other_topic")

    def test_two_desired_topics_do_not_cancel_an_approval(self):
        visual = {topic: 0.1 for topic in TOPICS} | {"art": 0.31, "filmmaking": 0.30, "low_value": 0.20}
        approved = response(visual, {}, False, True)
        self.assertEqual(approved["verdict"], "allow")
        self.assertEqual(approved["topic"], "art")
        self.assertEqual(approved["competing_topic"], "low_value")

    def test_strong_caption_resolves_close_match_with_ambiguous_frames(self):
        caption = {topic: 0.1 for topic in TOPICS} | {"faith": 0.43, "low_value": 0.36}
        visual = {topic: 0.1 for topic in TOPICS} | {"faith": 0.15, "low_value": 0.17}
        approved = response(visual, caption, False, True)
        self.assertEqual(approved["verdict"], "allow")
        self.assertEqual(approved["reason"], "caption_supported_topic")
        self.assertEqual(response(visual, caption, False, False)["verdict"], "uncertain")
        self.assertEqual(response(visual, caption, True, True)["verdict"], "skip")

        visual.update(faith=0.175, low_value=0.195)
        conflicted = response(visual, caption, False, True)
        self.assertEqual(conflicted["verdict"], "uncertain")
        self.assertEqual(conflicted["visual_only"], "skip")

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
        result = json.loads(accepted.split(b"\r\n\r\n", 1)[1])
        self.assertEqual(result["verdict"], "allow")
        self.assertEqual(result["batch_size"], 1)
        self.assertGreaterEqual(result["queue_ms"], 0)
        self.assertGreaterEqual(result["model_ms"], 0)

    def test_parallel_requests_share_a_batch_and_bad_evidence_does_not_poison_it(self):
        class Classifier:
            def classify_batch(self, items):
                return [{"topic": item} if item != "bad" else ValueError("Bad image") for item in items]

        worker = BatchClassifier(Classifier(), batch_size=3, wait_seconds=0.5)
        try:
            with ThreadPoolExecutor(max_workers=3) as threads:
                art, bad, faith = [threads.submit(worker.classify, topic) for topic in ("art", "bad", "faith")]
                self.assertEqual(art.result()["topic"], "art")
                self.assertEqual(art.result()["batch_size"], 3)
                self.assertEqual(faith.result()["topic"], "faith")
                self.assertEqual(faith.result()["batch_size"], 3)
                with self.assertRaisesRegex(ValueError, "Bad image"):
                    bad.result()
        finally:
            worker.close()

    def test_fixture_media_is_seekable(self):
        data = request(b"GET /fixture/sample.mp4 HTTP/1.0\r\nRange: bytes=4-7\r\n\r\n")
        self.assertTrue(data.startswith(b"HTTP/1.0 206"))
        self.assertEqual(data.split(b"\r\n\r\n", 1)[1], b"ftyp")


if __name__ == "__main__":
    unittest.main()


class CustomRulesTest(unittest.TestCase):
    def test_visual_and_caption_can_each_match_and_blocks_win(self):
        rules = (("charcoal", "hiking"), ("giveaway",), "standard")
        self.assertEqual(custom_response(rules, "", {"hiking": .30}, {})["verdict"], "allow")
        self.assertEqual(custom_response(rules, "", {}, {"charcoal": .38})["verdict"], "allow")
        self.assertEqual(custom_response(rules, "Charcoal giveaway", {}, {})["reason"], "block_match")
        self.assertEqual(custom_response(rules, "Something else", {}, {})["verdict"], "skip")

    def test_strength_and_empty_rules(self):
        self.assertEqual(custom_response((("art",), (), "strict"), "", {"art": .23}, {})["verdict"], "skip")
        self.assertEqual(custom_response((("art",), (), "strict"), "Art study", {}, {})["verdict"], "allow")
        self.assertEqual(custom_response(((), (), "standard"), "made with AI", {}, {})["verdict"], "allow")
        self.assertEqual(custom_response(((), ("prank",), "standard"), "An ordinary post", {}, {})["verdict"], "allow")

    def test_parser_preserves_the_selected_topics(self):
        body = {"frames": [], "poster": "", "text": "", "rules": {
            "include": ["  Hiking  "], "block": ["Spam"], "strength": "strict",
        }}
        self.assertEqual(parse_evidence(json.dumps(body))[3], (("hiking",), ("spam",), "strict"))

    def test_preset_needs_strong_evidence_against_an_ordinary_clip(self):
        topic = "split-screen gameplay"
        rules = ((), (topic,), "standard", (topic,))
        self.assertEqual(custom_response(rules, "", {topic: .23}, {})["verdict"], "allow")
        self.assertEqual(custom_response(rules, "", {topic: .30, "@ordinary": .29}, {})["verdict"], "allow")
        self.assertEqual(custom_response(rules, "", {topic: .36, "@ordinary": .28}, {})["verdict"], "skip")
        self.assertEqual(custom_response(rules, "Split-screen gameplay in this Reel", {}, {})["verdict"], "skip")
        self.assertEqual(custom_response(rules[:3], "", {topic: .23}, {})["verdict"], "skip")
