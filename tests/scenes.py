"""Synthetic camera scenes with known page corners, for testing page detection.

  python3 tests/scenes.py stills OUT_DIR [count]   -> PNG photos + truth.json
  python3 tests/scenes.py video OUT.y4m            -> fake-camera video + OUT.y4m.json

Needs Pillow and numpy.
"""
import json
import random
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
WORDS = ("the of and to in is that for it as was with be by on not he this are or his from at which "
         "but have an they you were her she there been one all we their has would when if so what no "
         "scanner page light edge paper camera document river morning history chapter figure table").split()


def font(size):
    for p in FONT_PATHS:
        if Path(p).exists():
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def make_page(rng, w=850, h=1100):
    tone = rng.randint(232, 252)
    page = Image.new("RGB", (w, h), (tone, tone, max(0, tone - rng.randint(0, 10))))
    d = ImageDraw.Draw(page)
    f = font(rng.choice([20, 22, 24]))
    title = font(40)
    y = 80
    d.text((80, y), " ".join(rng.choice(WORDS) for _ in range(3)).title(), fill=(20, 20, 20), font=title)
    y += 80
    while y < h - 100:
        if rng.random() < 0.12:
            y += 30
            continue
        line = " ".join(rng.choice(WORDS) for _ in range(rng.randint(6, 11)))
        d.text((80, y), line, fill=(30, 30, 30), font=f)
        y += 34
    if rng.random() < 0.4:
        bx = rng.randint(100, 400)
        d.rectangle((bx, 300, bx + 300, 500), outline=(40, 40, 40), width=3)
    return page


def background(rng, W, H):
    kind = rng.choice(["wood", "dark", "fabric", "light"])
    y, x = np.mgrid[0:H, 0:W]
    noise = np.random.default_rng(rng.randint(0, 1 << 30)).normal(0, 1, (H, W))
    if kind == "wood":
        base = np.array([120, 80, 50]) + 25 * np.sin(x / 9.0 + 3 * np.sin(y / 60.0))[..., None]
    elif kind == "dark":
        base = np.array([40, 42, 48]) + np.zeros((H, W, 1))
    elif kind == "fabric":
        base = np.array([70, 90, 120]) + 12 * (np.sin(x / 2.5) * np.sin(y / 2.5))[..., None]
    else:
        base = np.array([175, 170, 160]) + np.zeros((H, W, 1))
    img = base + noise[..., None] * 8
    return np.clip(img, 0, 255).astype(np.uint8), kind


def perspective_coeffs(dst, src):
    """Coefficients for PIL's transform mapping output (dst) coords to input (src) coords."""
    A, B = [], []
    for (X, Y), (x, y) in zip(dst, src):
        A.append([X, Y, 1, 0, 0, 0, -x * X, -x * Y]); B.append(x)
        A.append([0, 0, 0, X, Y, 1, -y * X, -y * Y]); B.append(y)
    return np.linalg.solve(np.array(A, float), np.array(B, float)).tolist()


def random_quad(rng, W, H):
    while True:
        q = _random_quad(rng, W, H)
        if all(0.03 * W < x < 0.97 * W and 0.03 * H < y < 0.97 * H for x, y in q):
            return q


def _random_quad(rng, W, H):
    cx, cy = W * rng.uniform(0.42, 0.58), H * rng.uniform(0.42, 0.58)
    scale = rng.uniform(0.55, 0.8)
    pw, ph = W * scale * 0.5, H * scale * 0.5
    if pw / ph > 0.77:
        pw = ph * 0.77
    ang = rng.uniform(-0.25, 0.25)
    base = [(-pw, -ph), (pw, -ph), (pw, ph), (-pw, ph)]
    q = []
    for bx, by in base:
        jx, jy = rng.uniform(-0.07, 0.07) * W, rng.uniform(-0.05, 0.05) * H
        rx = bx * np.cos(ang) - by * np.sin(ang)
        ry = bx * np.sin(ang) + by * np.cos(ang)
        q.append((cx + rx + jx, cy + ry + jy))
    return q


def composite(page, quad, bg, rng, blur=0.8, shade=True):
    H, W = bg.shape[:2]
    pw, ph = page.size
    coeffs = perspective_coeffs(quad, [(0, 0), (pw, 0), (pw, ph), (0, ph)])
    warped = page.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)
    mask = Image.new("L", (pw, ph), 255).transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)

    # soft drop shadow
    sh = mask.filter(ImageFilter.GaussianBlur(8))
    shadow = np.asarray(sh, float)[..., None] / 255.0
    out = bg.astype(float) * (1 - 0.35 * np.roll(np.roll(shadow, 6, 0), 6, 1))
    m = np.asarray(mask, float)[..., None] / 255.0
    out = out * (1 - m) + np.asarray(warped, float) * m

    if shade:
        y, x = np.mgrid[0:H, 0:W]
        gx, gy = rng.uniform(-1, 1), rng.uniform(-1, 1)
        light = 1 - 0.22 * ((x / W - 0.5) * gx + (y / H - 0.5) * gy + 0.5)
        out *= light[..., None]
    img = Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))
    if blur:
        img = img.filter(ImageFilter.GaussianBlur(blur))
    arr = np.asarray(img, float) + np.random.default_rng(rng.randint(0, 1 << 30)).normal(0, 3, (H, W, 3))
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))


def stills(out_dir, count=24):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(7)
    truth = {}
    for i in range(count):
        W, H = rng.choice([(1200, 1600), (1600, 1200), (1080, 1920)])
        bg, kind = background(rng, W, H)
        quad = random_quad(rng, W, H)
        img = composite(make_page(rng), quad, bg, rng, blur=rng.uniform(0.3, 1.5))
        name = f"scene{i:02d}.png"
        img.save(out / name)
        truth[name] = {"quad": [[x / W, y / H] for x, y in quad], "background": kind}
    (out / "truth.json").write_text(json.dumps(truth, indent=1))


def video(path, W=720, H=960, fps=15):
    """0-1s empty, 1-4s page A (tiny jitter), 4-5s page moving, 5-8s page B,
    8-9s page B wobbling (same page), 9-12s empty."""
    rng = random.Random(3)
    bg, _ = background(random.Random(11), W, H)
    page_a, page_b = make_page(rng), make_page(rng)
    qa = random_quad(rng, W, H)
    qb = random_quad(rng, W, H)
    empty = Image.fromarray(bg)
    frames = []

    def shifted(q, dx, dy):
        return [(x + dx, y + dy) for x, y in q]

    n = 12 * fps
    for f in range(n):
        t = f / fps
        jx, jy = rng.uniform(-0.6, 0.6), rng.uniform(-0.6, 0.6)
        if t < 1 or t >= 9:
            frames.append(("empty", None, None))
        elif t < 4:
            frames.append(("a", shifted(qa, jx, jy), None))
        elif t < 5:
            k = (t - 4)
            frames.append(("a", shifted(qa, 260 * k, -120 * k), None))
        elif t < 8:
            frames.append(("b", shifted(qb, jx, jy), None))
        else:
            k = (t - 8)
            frames.append(("b", shifted(qb, 25 * np.sin(k * 6), 18 * np.cos(k * 5)), None))

    cache = {}
    with open(path, "wb") as fh:
        fh.write(f"YUV4MPEG2 W{W} H{H} F{fps}:1 Ip A1:1 C420jpeg\n".encode())
        for which, quad, _ in frames:
            if which == "empty":
                img = empty
            else:
                key = (which, tuple(round(c, 1) for p in quad for c in p))
                img = cache.get(key)
                if img is None:
                    img = composite(page_a if which == "a" else page_b, quad, bg, random.Random(5), blur=0.7)
                    cache[key] = img
            yuv = np.asarray(img.convert("YCbCr"))
            y = yuv[..., 0]
            u = yuv[..., 1].reshape(H // 2, 2, W // 2, 2).mean((1, 3)).astype(np.uint8)
            v = yuv[..., 2].reshape(H // 2, 2, W // 2, 2).mean((1, 3)).astype(np.uint8)
            fh.write(b"FRAME\n")
            fh.write(y.tobytes()); fh.write(u.tobytes()); fh.write(v.tobytes())
    Path(str(path) + ".json").write_text(json.dumps({
        "a": [[x / W, y / H] for x, y in qa],
        "b": [[x / W, y / H] for x, y in qb],
        "expectedPages": 2,
    }))


if __name__ == "__main__":
    if sys.argv[1] == "stills":
        stills(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 24)
    else:
        video(sys.argv[2])
