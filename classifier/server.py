"""Loopback classifier and local fixture server. Python 3.11+."""

import argparse
import json
import re
import sys
import threading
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
    return frames, poster, text


class Server(ThreadingHTTPServer):
    def __init__(self, classifier):
        self.classifier = classifier
        self.model_lock = threading.Lock()
        super().__init__((HOST, PORT), Handler)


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
            with self.server.model_lock:
                result = self.server.classifier.classify(evidence)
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
