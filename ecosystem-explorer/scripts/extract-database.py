#!/usr/bin/env python3
# Copyright The OpenTelemetry Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
"""Unpack an ecosystem database archive into a private, empty staging directory."""

import argparse
import shutil
import sys
import tarfile
import unicodedata
from pathlib import Path


def extract(archive_path: Path, destination: Path) -> None:
    if destination.is_symlink() or not destination.is_dir() or any(destination.iterdir()):
        raise ValueError("destination must be an empty directory")

    entries = {}
    declared = set()
    with tarfile.open(archive_path, "r:gz") as archive:
        for member in archive:
            # isreg() also accepts contiguous and GNU sparse files.
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or member.sparse is not None:
                raise ValueError(f"unsupported archive member type for {member.name!r}")
            parts = member.name.split("/")
            if member.name.startswith("/") or ".." in parts or any(c in member.name for c in ("\\", "\n", "\r", "\0")):
                raise ValueError(f"invalid archive path {member.name!r}")
            if not member.name or (not member.isdir() and parts[-1] in ("", ".")):
                raise ValueError(f"invalid archive path {member.name!r}")
            if member.size < 0 or (member.isdir() and member.size):
                raise ValueError(f"invalid archive member {member.name!r}")
            # Some tar writers prefix paths with "./" and emit an explicit root directory.
            parts = [part for part in parts if part not in ("", ".")]
            relative = "/".join(parts)
            if relative in declared:
                raise ValueError(f"duplicate archive member {member.name!r}")
            declared.add(relative)

            path = destination
            for index, part in enumerate(parts):
                path /= part
                directory = index < len(parts) - 1 or member.isdir()
                # Check each prefix so differently spelled parents cannot merge on macOS.
                key = unicodedata.normalize("NFC", str(path).casefold())
                if key in entries:
                    if not directory or entries[key] != (path, True):
                        raise ValueError(f"colliding archive path in {member.name!r}")
                else:
                    entries[key] = (path, directory)
                    if directory:
                        path.mkdir()

            if not member.isdir():
                with archive.extractfile(member) as source, path.open("xb") as target:
                    shutil.copyfileobj(source, target)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        extract(args.archive, args.destination)
    except (EOFError, OSError, ValueError, tarfile.TarError) as error:
        sys.exit(f"database extraction failed: {error}")


if __name__ == "__main__":
    main()
