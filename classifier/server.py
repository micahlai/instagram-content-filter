"""Loopback classifier and local fixture server. Python 3.11+."""

import argparse
import json
import re
import sys
import threading
import time
from collections import deque
from concurrent.futures import Future
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from policy import FixtureClassifier, MobileClassifier

HOST, PORT = "127.0.0.1", 8765
MAX_REQUEST = 750_000
FIXTURE = Path(__file__).resolve().parents[1] / "fixture"
JPEG = re.compile(r"data:image/jpeg;base64,[A-Za-z0-9+/]+={0,2}\Z")


def parse_evidence(raw):
    body = json.loads(raw)
    if not isinstance(body, dict):
        raise ValueError("Invalid evidence")
    frames, poster, text = body.get("frames"), body.get("poster"), body.get("text")
    if (not isinstance(text, str) or len(text) > 1200 or not isinstance(poster, str)
            or not isinstance(frames, list) or len(frames) > 4):
        raise ValueError("Invalid evidence shape")
    for image in frames + ([poster] if poster else []):
        if not isinstance(image, str) or len(image) > 150_000 or not JPEG.fullmatch(image):
            raise ValueError("Invalid JPEG data URL")
    if "rules" not in body:
        return frames, poster, text
    rules = body["rules"]
    if not isinstance(rules, dict) or rules.get("strength") not in ("standard", "strict"):
        raise ValueError("Invalid filter rules")
    lists = []
    for name in ("include", "block"):
        phrases = rules.get(name)
        max_text, max_topics = (2500, 300) if name == "block" else (500, 250)
        if (not isinstance(phrases, list) or len(phrases) > max_topics
                or not all(isinstance(item, str) and 0 < len(item.strip()) <= 500 for item in phrases)
                or sum(map(len, phrases)) > max_text):
            raise ValueError("Invalid filter topics")
        lists.append(tuple(item.strip().casefold() for item in phrases))
    preset = rules.get("presetBlock", [])
    if not isinstance(preset, list) or len(preset) > 100 or not all(
            isinstance(item, str) and item.strip().casefold() in lists[1] for item in preset):
        raise ValueError("Invalid preset block topics")
    normalized = tuple(dict.fromkeys(item.strip().casefold() for item in preset))
    profile = (*lists, rules["strength"])
    return frames, poster, text, (*profile, normalized) if normalized else profile


class BatchClassifier:
    def __init__(self, classifier, batch_size=4, wait_seconds=0.02):
        self.classifier = classifier
        self.batch_size = batch_size
        self.wait_seconds = wait_seconds
        self.pending = deque()
        self.condition = threading.Condition()
        self.closed = False
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def classify(self, evidence):
        result = Future()
        with self.condition:
            if self.closed or len(self.pending) >= 16:
                raise RuntimeError("Classifier queue unavailable")
            self.pending.append((time.perf_counter(), evidence, result))
            self.condition.notify()
        try:
            return result.result(timeout=10)
        except TimeoutError:
            result.cancel()
            raise

    def run(self):
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.pending or self.closed)
                if not self.pending:
                    return
                self.condition.wait_for(lambda: len(self.pending) >= self.batch_size or self.closed,
                                        timeout=self.wait_seconds)
                batch = [self.pending.popleft() for _ in range(min(len(self.pending), self.batch_size))]
            batch = [entry for entry in batch if entry[2].set_running_or_notify_cancel()]
            if not batch:
                continue
            started = time.perf_counter()
            try:
                predictions = self.classifier.classify_batch([evidence for _, evidence, _ in batch])
                if len(predictions) != len(batch):
                    raise RuntimeError("Classifier returned the wrong number of results")
            except Exception as error:
                predictions = [error] * len(batch)
            elapsed_ms = round((time.perf_counter() - started) * 1000)
            for (submitted, _, future), prediction in zip(batch, predictions):
                if isinstance(prediction, Exception):
                    future.set_exception(prediction)
                else:
                    future.set_result({
                        **prediction,
                        "batch_size": len(batch),
                        "queue_ms": round((started - submitted) * 1000),
                        "model_ms": elapsed_ms,
                    })

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
        self.thread.join(timeout=10)


class Server(ThreadingHTTPServer):
    def __init__(self, classifier):
        self.classifier = classifier
        self.batch_classifier = None
        super().__init__((HOST, PORT), Handler)
        self.batch_classifier = BatchClassifier(classifier)

    def server_close(self):
        super().server_close()
        if self.batch_classifier is not None:
            self.batch_classifier.close()


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *args):
        pass

    def json_response(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/health":
            self.json_response(HTTPStatus.OK, {"engine": self.server.classifier.name})
            return
        if path in {"/fixture/", "/fixture/index.html", "/fixture/feed.js", "/fixture/sample.mp4"}:
            filename = path.split("/")[-1] or "index.html"
            media_type = {".html": "text/html; charset=utf-8", ".js": "text/javascript",
                          ".mp4": "video/mp4"}[Path(filename).suffix]
            data = (FIXTURE / filename).read_bytes()
            status = HTTPStatus.OK
            content_range = None
            requested_range = self.headers.get("Range")
            if filename.endswith(".mp4") and requested_range:
                match = re.fullmatch(r"bytes=([0-9]+)-([0-9]*)", requested_range)
                if not match:
                    self.send_error(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    return
                start = int(match[1])
                end = min(len(data) - 1, int(match[2])) if match[2] else len(data) - 1
                if start > end:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{len(data)}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                content_range = f"bytes {start}-{end}/{len(data)}"
                data = data[start:end + 1]
                status = HTTPStatus.PARTIAL_CONTENT
            self.send_response(status)
            self.send_header("Content-Type", media_type)
            self.send_header("Content-Length", str(len(data)))
            if filename.endswith(".mp4"):
                self.send_header("Accept-Ranges", "bytes")
            if content_range:
                self.send_header("Content-Range", content_range)
            self.end_headers()
            self.wfile.write(data)
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        if self.path != "/classify" or self.headers.get("X-Reels-Filter") != "1":
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_REQUEST:
                raise ValueError("Request too large or empty")
            evidence = parse_evidence(self.rfile.read(length))
            result = self.server.batch_classifier.classify(evidence)
        except (ValueError, OSError):
            self.json_response(HTTPStatus.BAD_REQUEST, {"error": "Invalid evidence"})
            return
        except Exception as error:
            print(f"Classifier failed ({type(error).__name__}).", file=sys.stderr)
            self.json_response(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Classifier failed"})
            return
        self.json_response(HTTPStatus.OK, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true", help="Use deterministic rules on the local fixture only")
    args = parser.parse_args()
    if args.demo:
        classifier = FixtureClassifier()
    else:
        print("Loading MobileCLIP-S2. The first run may download model weights.", flush=True)
        try:
            classifier = MobileClassifier()
        except Exception as error:
            parser.exit(1, f"Could not load MobileCLIP: {error}\nInstall classifier/requirements.txt and check model access.\n")
    with Server(classifier) as server:
        print(f"{classifier.name} listening at http://{HOST}:{PORT}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
