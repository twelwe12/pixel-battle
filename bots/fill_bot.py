#!/usr/bin/env python3
"""
Fill bot: paints the whole canvas (or a rectangle of it) one color, black by default,
and keeps it that way: pixels someone repaints are painted back.
Plain Python 3, no libraries.

    python3 fill_bot.py                                  # whole canvas black, spiral from the center
    python3 fill_bot.py --order rows                     # line by line from the top left
    python3 fill_bot.py --color 13 --x0 0 --y0 0 --x1 199 --y1 99   # a blue 200x100 rectangle
    python3 fill_bot.py --server https://your-site

With the default limit (one pixel every 2 seconds per IP address), a full
1000x1000 canvas takes about 23 days from one address.
"""
import argparse
import gzip
import json
import re
import random
import time
from array import array
from itertools import islice
import urllib.error
import urllib.request

REFETCH_EVERY = 60  # re-download the canvas after this many pixels to notice other players


def http_get(url):
    req = urllib.request.Request(url, headers={"Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=15) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            data = gzip.decompress(data)
        return data


def place(server, x, y, color, name):
    """Places a pixel. Returns None when done, or how many ms to wait before retrying."""
    # "bot" puts the pixel on the leaderboard under this name
    body = json.dumps({"x": x, "y": y, "color": color, "bot": name}, ensure_ascii=False).encode()
    req = urllib.request.Request(server + "/api/pixel", data=body, method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15):
            return None
    except urllib.error.HTTPError as e:
        if e.code == 429:
            return json.loads(e.read())["retryAfterMs"]
        if e.code == 409:
            return None  # already this color
        raise


def make_order(x0, y0, x1, y1, how):
    """Yields every pixel of the rectangle as (x, y), in the order to paint them."""
    if how != "spiral":  # "rows"; "random" is rows shuffled afterwards
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                yield x, y
        return
    # spiral: from the center outwards, ring by ring
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    yield cx, cy
    for r in range(1, max(cx - x0, x1 - cx, cy - y0, y1 - cy) + 1):
        ring = []
        ring += [(x, cy - r) for x in range(cx - r, cx + r + 1)]
        ring += [(cx + r, y) for y in range(cy - r + 1, cy + r + 1)]
        ring += [(x, cy + r) for x in range(cx + r - 1, cx - r - 1, -1)]
        ring += [(cx - r, y) for y in range(cy + r - 1, cy - r, -1)]
        for x, y in ring:
            if x0 <= x <= x1 and y0 <= y <= y1:
                yield x, y


def check_name(name):
    """Same rule as the server: 1..24 letters, digits, spaces, '_', '-' or '.'."""
    if not re.fullmatch(r"[\w .-]{1,24}", name.strip()) or not name.strip():
        raise SystemExit("--name must be 1..24 letters, digits, spaces, '_', '-' or '.'")
    return name.strip()


def main():
    ap = argparse.ArgumentParser(description="Fills the canvas with one color")
    ap.add_argument("--server", default="http://localhost:8080")
    ap.add_argument("--name", default="fill-bot", help="name on the leaderboard")
    ap.add_argument("--color", type=int, default=27, help="palette index, 27 is black")
    ap.add_argument("--x0", type=int, default=0)
    ap.add_argument("--y0", type=int, default=0)
    ap.add_argument("--x1", type=int, help="last column, default: right edge")
    ap.add_argument("--y1", type=int, help="last row, default: bottom edge")
    ap.add_argument("--order", choices=["spiral", "rows", "random"], default="spiral")
    args = ap.parse_args()
    server = args.server.rstrip("/")
    name = check_name(args.name)

    info = json.loads(http_get(server + "/api/info"))
    width, height = info["width"], info["height"]
    if not 0 <= args.color < len(info["palette"]):
        raise SystemExit(f"--color must be 0..{len(info['palette']) - 1}")
    x0, y0 = max(0, args.x0), max(0, args.y0)
    x1 = min(width - 1, args.x1 if args.x1 is not None else width - 1)
    y1 = min(height - 1, args.y1 if args.y1 is not None else height - 1)
    if x1 < x0 or y1 < y0:
        raise SystemExit("Empty rectangle")

    # A compact array of pixel indexes: about 4 MB for a full canvas instead of ~100 MB of tuples
    order = array("i", (y * width + x for x, y in make_order(x0, y0, x1, y1, args.order)))
    if args.order == "random":
        random.shuffle(order)
    color = args.color
    print(f"Filling ({x0},{y0})-({x1},{y1}) with color {color} {info['palette'][color]}, "
          f"{len(order)} pixels, order: {args.order}")

    done_reported = False
    while True:
        try:
            canvas = http_get(server + "/api/canvas")
            left = sum(1 for i in order if canvas[i] != color)
            if not left:
                if not done_reported:
                    print("Everything is filled, guarding it")
                    done_reported = True
                time.sleep(5)
                continue
            done_reported = False
            total = len(order)
            print(f"{total - left}/{total} filled ({100 * (total - left) / total:.1f}%), {left} to go")
            for i in islice((i for i in order if canvas[i] != color), REFETCH_EVERY):
                x, y = i % width, i // width
                while (wait := place(server, x, y, color, name)) is not None:
                    time.sleep(wait / 1000 + 0.02)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            print("Server unreachable:", e)
            time.sleep(5)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
