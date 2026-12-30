"""The Hub's own release for its self-update, from the CIA `make cia` built.

Writes to build/hub-release-<version>/:
    hub.sql     the row of hub_releases, a draft (published = 0)
    upload.sh   the wrangler commands that put the CIA and the draft online
Nothing here touches production: you run upload.sh, then the publish command it prints.

The CIA must be the very file of the GitHub release: the console checks its sha256.

Usage (`make hub-release NOTES=notes.txt` runs it; the notes: a point per line, "Що нового"):
    .venv/bin/python tools/hub_release.py build/3ds-ua-hub-1.6.0.cia 1.6.0 notes.txt
"""

from __future__ import annotations

import hashlib
import shlex
import struct
import sys
from pathlib import Path

from cia_version import TMD_VERSION, align, body, pack_version

TITLE_ID = 0x000400000B3DA200  # app/cia.rsf, UniqueId 0xB3DA2
TMD_TITLE_ID = 0x4C  # from the TMD's body, as TMD_VERSION
BUCKET = "3ds-ua-hub-files"
DATABASE = "3ds-ua-hub"
MAX_LINES = 6
MAX_BYTES = 500  # CatRelease.notes in app/source/catalog.h holds 511
CHARSET = Path("build/fonts/charset.txt")  # `make fonts`: what the app's fonts can draw


def tmd(data: bytes) -> tuple[int, int]:
    """The title ID and version AM will read."""
    header, _, _, certs, ticket = struct.unpack_from("<IHHII", data, 0)
    start = body(bytearray(data), align(header) + align(certs) + align(ticket))
    (title_id,) = struct.unpack_from(">Q", data, start + TMD_TITLE_ID)
    (version,) = struct.unpack_from(">H", data, start + TMD_VERSION)
    return title_id, version


def check_cia(data: bytes, version: str) -> None:
    title_id, packed = tmd(data)
    if title_id != TITLE_ID:
        raise ValueError(f"title ID {title_id:016X}, the Hub's is {TITLE_ID:016X}")
    if packed != pack_version(version):
        raise ValueError(f"the CIA is version {packed >> 10}.{packed >> 4 & 63}.{packed & 15}, not {version}")


def clean_notes(text: str, charset: set[int]) -> str:
    lines = [line.strip().removeprefix("- ") for line in text.splitlines() if line.strip()]
    notes = "\n".join(lines)
    if not lines or len(lines) > MAX_LINES:
        raise ValueError(f"{len(lines)} lines of notes, 1 to {MAX_LINES} fit the screen")
    if len(notes.encode()) > MAX_BYTES:
        raise ValueError(f"the notes take {len(notes.encode())} bytes, the app keeps {MAX_BYTES}")
    missing = sorted({c for c in notes if c != "\n" and ord(c) not in charset})
    if missing:
        raise ValueError(f"the app's fonts have no {' '.join(missing)}")
    return notes


def sql(version: str, notes: str, key: str, data: bytes) -> str:
    quoted = notes.replace("'", "''")
    return (
        f"-- 3DS UA Hub {version}, made by tools/hub_release.py. A draft until published.\n"
        f"DELETE FROM hub_releases WHERE version = '{version}';\n"
        "INSERT INTO hub_releases (version, notes, file_key, file_size, file_sha256) VALUES\n"
        f"  ('{version}', '{quoted}',\n   '{key}', {len(data)}, '{hashlib.sha256(data).hexdigest()}');\n"
    )


def main() -> None:
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    cia, version, notes_file = Path(sys.argv[1]).resolve(), sys.argv[2], Path(sys.argv[3])
    data = cia.read_bytes()
    try:
        check_cia(data, version)
        notes = clean_notes(notes_file.read_text("utf-8"), set(map(int, CHARSET.read_text().split())))
    except ValueError as error:
        sys.exit(f"hub_release: {error}")

    out = Path(f"build/hub-release-{version}").resolve()
    out.mkdir(parents=True, exist_ok=True)
    key = f"3ds-ua-hub/cia/{version}/hub.cia"
    (out / "hub.sql").write_text(sql(version, notes, key, data), "utf-8")
    script = out / "upload.sh"
    script.write_text(
        "#!/bin/sh\n# PRODUCTION: puts the CIA and the draft online. Needs `npx wrangler login`.\nset -eu\n"
        f"cd {shlex.quote(str(Path('worker').resolve()))}\n"
        f"npx wrangler r2 object put {BUCKET}/{key} --file {shlex.quote(str(cia))} --remote\n"
        f"npx wrangler d1 execute {DATABASE} --remote --file {shlex.quote(str(out / 'hub.sql'))}\n"
    )
    script.chmod(0o755)

    print(f"3DS UA Hub {version}: {len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()}\n{notes}\n")
    print(f"1. {script}")
    print("2. publish, from worker/ (0 instead of 1 takes it back):")
    print(f"   npx wrangler d1 execute {DATABASE} --remote --command "
          f"\"UPDATE hub_releases SET published = 1 WHERE version = '{version}'\"")


if __name__ == "__main__":
    main()
