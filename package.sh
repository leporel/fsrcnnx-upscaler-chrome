#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
for interpreter in python3 python py; do
  if "$interpreter" -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
    exec "$interpreter" tools/package.py
  fi
done

if command -v uv >/dev/null; then
  exec uv run --offline --no-project --no-cache --python '>=3.9' tools/package.py
fi

echo "Python 3.9 or newer is required to package the extension." >&2
exit 1
