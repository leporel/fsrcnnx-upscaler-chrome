"""Restore Framegen from GitHub or verify the local bundle with --check."""

import argparse
import hashlib
import urllib.request
from pathlib import Path

DEST = Path(__file__).resolve().parents[1] / "extension" / "vendor" / "framegen"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify local files offline")
    args = parser.parse_args()
    version = (DEST / "VERSION").read_text(encoding="utf-8")
    tag = version.split()[1]
    base = f"https://raw.githubusercontent.com/MONZikWasTaken/Framegen/{tag}"
    records = version.split("Upstream path\n", 1)[1].strip().splitlines()
    for record in records:
        expected, remote = record.split()
        target = DEST / remote.removeprefix("extension/")
        if args.check:
            data = target.read_bytes()
        else:
            with urllib.request.urlopen(f"{base}/{remote}", timeout=60) as response:
                data = response.read()
        actual = hashlib.sha256(data).hexdigest()
        if actual != expected:
            raise SystemExit(f"hash mismatch for {remote}: {actual} (expected {expected})")
        if not args.check:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        print(f"ok {target.name} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
