"""Write the latest rating per installation and Reel as JSON Lines."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    args = parser.parse_args()
    with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        for (record,) in db.execute("SELECT record FROM ratings ORDER BY reel_id, installation_id"):
            print(record)


if __name__ == "__main__":
    main()
