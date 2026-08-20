"""Generates the extension icons: a red record dot on a dark rounded square.

Kept as a script (rather than committing opaque binaries with no source) so the
icons can be regenerated. Writes PNGs with the standard library only.
"""
import struct
import zlib
from pathlib import Path

BG = (32, 33, 36, 255)      # Chrome-ish dark grey
DOT = (217, 48, 37, 255)    # same red as the REC badge
SIZES = (16, 48, 128)


def in_rounded_square(x, y, size, radius):
    cx = min(max(x, radius), size - 1 - radius)
    cy = min(max(y, radius), size - 1 - radius)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2


def build_pixels(size):
    radius = max(2, size // 5)
    dot_radius = size * 0.30
    center = (size - 1) / 2
    rows = []
    for y in range(size):
        row = bytearray()
        for x in range(size):
            pixel = (0, 0, 0, 0)
            if in_rounded_square(x, y, size, radius):
                pixel = BG
                if (x - center) ** 2 + (y - center) ** 2 <= dot_radius ** 2:
                    pixel = DOT
            row.extend(pixel)
        rows.append(bytes(row))
    return rows


def png_chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path, size):
    rows = build_pixels(size)
    raw = b"".join(b"\x00" + row for row in rows)  # filter type 0 per scanline
    png = b"\x89PNG\r\n\x1a\n"
    png += png_chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += png_chunk(b"IDAT", zlib.compress(raw, 9))
    png += png_chunk(b"IEND", b"")
    path.write_bytes(png)
    return len(png)


if __name__ == "__main__":
    out = Path(__file__).resolve().parent.parent / "icons"
    out.mkdir(exist_ok=True)
    for size in SIZES:
        written = write_png(out / f"icon{size}.png", size)
        print(f"icons/icon{size}.png ({written} bytes)")
