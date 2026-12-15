"""Take a consistent SQLite backup without copying a live WAL/database pair."""
import argparse
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def backup(source, output):
    source = source.resolve(strict=True)
    if not source.is_file():
        raise ValueError("SQLite source must be a file.")
    output.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    final = output / f"robot-{timestamp}.db"
    with tempfile.TemporaryDirectory(prefix=".sqlite-", dir=output) as scratch:
        temp = Path(scratch) / "backup.db"
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=10)) as original:
            with closing(sqlite3.connect(temp)) as copy:
                original.backup(copy, pages=256)
                if copy.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise ValueError("SQLite backup did not pass quick_check.")
        if final.exists():
            raise FileExistsError(final)
        temp.rename(final)
    return final.resolve()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=ROOT / "backend/prisma/dev.db")
    parser.add_argument("--out", type=Path, default=ROOT / ".tools/data-backups")
    args = parser.parse_args()
    print(backup(args.db, args.out))
