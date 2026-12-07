#!/usr/bin/env python3
"""
Example bot: draws a heart and defends it. As soon as someone paints over a pixel, the bot restores it.
Plain Python 3, no libraries. The --image mode needs Pillow (pip install pillow).

    python3 heart_bot.py --x 480 --y 480
    python3 heart_bot.py --server https://your-site --x 100 --y 100 --image logo.png
"""
import argparse
import gzip
import json
import re
import time
import urllib.error
import urllib.request

# Each letter is a palette color, a dot means "leave as is".
ART = [

]
COLORS = {"B": 12, "Y": 4}  # black, blue, yellow: indexes from /api/info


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
            return None  # the pixel already has this color, nothing to do
        raise


def target_from_art(ox, oy):
    return [(ox + x, oy + y, COLORS[ch])
            for y, row in enumerate(ART) for x, ch in enumerate(row) if ch in COLORS]


def target_from_image(path, ox, oy, palette):
    from PIL import Image  # imported here so the bot works without Pillow

    rgb = [tuple(int(h[i:i + 2], 16) for i in (1, 3, 5)) for h in palette]
    img = Image.open(path).convert("RGBA")
    out = []
    for y in range(img.height):
        for x in range(img.width):
            r, g, b, a = img.getpixel((x, y))
            if a < 128:
                continue  # skip transparent pixels
            nearest = min(range(len(rgb)),
                          key=lambda i: (rgb[i][0] - r) ** 2 + (rgb[i][1] - g) ** 2 + (rgb[i][2] - b) ** 2)
            out.append((ox + x, oy + y, nearest))
    return out


def check_name(name):
    """Same rule as the server: 1..24 letters, digits, spaces, '_', '-' or '.'."""
    if not re.fullmatch(r"[\w .-]{1,24}", name.strip()) or not name.strip():
        raise SystemExit("--name must be 1..24 letters, digits, spaces, '_', '-' or '.'")
    return name.strip()


def main():
    ap = argparse.ArgumentParser(description="Pixel battle bot")
    ap.add_argument("--server", default="http://localhost:8080")
    ap.add_argument("--name", default="heart-bot", help="name on the leaderboard")
    ap.add_argument("--x", type=int, default=490)
    ap.add_argument("--y", type=int, default=490)
    ap.add_argument("--image", help="PNG to draw (needs Pillow)")
    args = ap.parse_args()
    server = args.server.rstrip("/")
    name = check_name(args.name)

    info = json.loads(http_get(server + "/api/info"))
    width, height = info["width"], info["height"]
    target = (target_from_image(args.image, args.x, args.y, info["palette"]) if args.image
              else target_from_art(args.x, args.y))
    target = [(x, y, c) for x, y, c in target if 0 <= x < width and 0 <= y < height]
    print(f"Target: {len(target)} pixels at ({args.x}, {args.y}) on a {width}x{height} canvas")

    guarding = False
    while True:
        try:
            canvas = http_get(server + "/api/canvas")
            todo = [(x, y, c) for x, y, c in target if canvas[y * width + x] != c]
            if not todo:
                if not guarding:
                    print("Picture intact, guarding it")
                    guarding = True
                time.sleep(3)
                continue
            guarding = False
            print(f"Fixing {len(todo)} pixels")
            for x, y, c in todo:
                while (wait := place(server, x, y, c, name)) is not None:
                    time.sleep(wait / 1000 + 0.02)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            print("Server unreachable:", e)
            time.sleep(3)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
