#!/usr/bin/env bash
# Independent re-implementation of explorer_db_builder.archive_writer.tree_digest.
# The contract gate uses this checker on both GNU and BSD systems.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <directory>" >&2
  exit 2
fi

CDPATH= cd -- "$1"
find . -type f -print0 | python3 -c '
import hashlib
import sys

tree = hashlib.sha256()
# find prefixes every path with "./". Sorting bytes is equivalent to LC_ALL=C sort.
for path in sorted(sys.stdin.buffer.read().split(b"\0")[:-1]):
    file_hash = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            file_hash.update(chunk)

    name = path[2:]
    # GNU sha256sum marks an escaped output line with a leading backslash.
    escaped = name.replace(b"\\", b"\\\\").replace(b"\n", b"\\n").replace(b"\r", b"\\r")
    if escaped != name:
        tree.update(b"\\")
    tree.update(file_hash.hexdigest().encode("ascii") + b"  " + escaped + b"\n")

print(tree.hexdigest())
'
