"""Licence check for every font the release ships, loose or embedded in an HTML file.

    python scripts/release-fonts.py FILE...     (called by release-check.mjs)

A font passes when its name table carries an open licence (SIL OFL, Apache,
MIT, Ubuntu Font Licence) in the licence description (name ID 13) or URL (14).
Embedded fonts are found as base64 runs whose decoded bytes start with a font
signature. Prints one line per failing font; prints nothing when all pass.
"""
import base64
import io
import math
import os
import re
import struct
import sys

try:
    from fontTools.ttLib import TTFont
except ImportError:
    print("fontTools missing: python -m pip install fonttools brotli")
    sys.exit(1)

try:
    import brotli  # noqa: F401
except ImportError:
    print("brotli missing: python -m pip install fonttools brotli")
    sys.exit(1)

OPEN = re.compile(r"open font licen[cs]e|scripts\.sil\.org/OFL|openfontlicense|apache licen[cs]e|"
                  r"\bMIT\b|ubuntu font licen[cs]e", re.I)
SIGS = (b"wOF2", b"wOFF", b"\x00\x01\x00\x00", b"OTTO", b"true")
FONT_EXTS = {".woff2", ".woff", ".ttf", ".otf"}
B64 = re.compile(rb"[A-Za-z0-9+/]{2000,}={0,2}")


def _looks_like_font_payload(data):
    """Distinguish verified font payloads from incidental base64 runs."""
    if len(data) < 12:
        return False
    sig = data[:4]
    if sig in (b"wOF2", b"wOFF"):
        return True
    if sig in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
        num_tables, search_range, entry_selector, range_shift = struct.unpack(">HHHH", data[4:12])
        if 1 <= num_tables <= 256:
            max_pow2 = 1 << int(math.log2(num_tables))
            if search_range == max_pow2 * 16 and range_shift == num_tables * 16 - search_range:
                return True
    return False


def verdict(data, where):
    try:
        font = TTFont(io.BytesIO(data), lazy=True)
        names = font["name"]
    except Exception as e:
        return f"{where}: unreadable font payload ({type(e).__name__}: {e})"
    def get(i):
        r = names.getName(i, 3, 1, 0x409) or names.getName(i, 1, 0, 0)
        return str(r) if r else ""
    fam = get(1) or "?"
    lic = get(13) + " " + get(14)
    if OPEN.search(lic):
        return None
    return f"{where}: font '{fam}' has no open licence in its name table ({get(0)[:90]!r})"


def main(paths):
    bad = []
    for p in paths:
        try:
            raw = open(p, "rb").read()
        except OSError as e:
            bad.append(f"{p}: unreadable file ({e})")
            continue
        is_font_file = os.path.splitext(p)[1].lower() in FONT_EXTS
        if is_font_file or raw[:4] in SIGS:
            v = verdict(raw, p)
            if v:
                bad.append(v)
            continue
        for m in B64.finditer(raw):
            blob = m.group(0)
            try:
                head = base64.b64decode(blob[:16], validate=False)
            except Exception:
                continue
            if head[:4] not in SIGS:
                continue
            try:
                data = base64.b64decode(blob + b"=" * (-len(blob) % 4))
            except Exception as e:
                bad.append(f"{p} @{m.start()}: invalid base64 font payload ({e})")
                continue
            if not _looks_like_font_payload(data):
                continue
            v = verdict(data, f"{p} @{m.start()}")
            if v:
                bad.append(v)
    if bad:
        print("\n".join(bad))


if __name__ == "__main__":
    main(sys.argv[1:])
