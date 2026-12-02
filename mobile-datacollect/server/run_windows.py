"""Run the Windows collector in the scheduled task's own process."""
import logging
import os
from pathlib import Path
import site
import sys

from .app import MAX_REQUEST_BYTES, create_app


def main():
    root = Path(__file__).resolve().parent.parent
    # Task Scheduler launches the base interpreter with -S on Windows. The
    # venv executable is a redirector that can leave a child running on stop.
    site.addsitedir(str(root / ".venv" / "Lib" / "site-packages"))
    from waitress import serve

    os.chdir(root)
    os.environ.update(
        COLLECTION_DB=str(root / "data" / "ratings.sqlite3"),
        HF_HOME=str(root / "cache" / "huggingface"),
        TORCH_HOME=str(root / "cache" / "torch"),
        HF_HUB_OFFLINE="1",
        COLLECTION_CPU_THREADS="2",
        TEMP=str(root / "cache" / "tmp"),
        TMP=str(root / "cache" / "tmp"),
    )
    for filename, setting in (("invite-code.txt", "COLLECTION_INVITE_CODES"),
                              ("apple-team-id.txt", "COLLECTION_APPLE_TEAM_ID")):
        path = root / "secrets" / filename
        if path.is_file():
            os.environ[setting] = path.read_text(encoding="ascii").strip()
    logging.basicConfig(filename=root / "logs" / "collector.log", level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        serve(create_app(), listen="127.0.0.1:8090", threads=4, max_request_body_size=MAX_REQUEST_BYTES)
    except Exception:
        logging.exception("Collector failed")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
