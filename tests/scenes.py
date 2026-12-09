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
    if rng.random() < 0.6:
        # a straight-edged object or table edge crossing the frame
        a = rng.uniform(0, np.pi)
        px, py = rng.uniform(0.1, 0.9) * W, rng.choice([rng.uniform(0, 0.15), rng.uniform(0.85, 1)]) * H
        side = (x - px) * np.sin(a) - (y - py) * np.cos(a) > 0
        img = np.where(side[..., None], img * rng.uniform(0.35, 0.6), img)
    if rng.random() < 0.4:
        x0, y0 = rng.uniform(0, 0.6) * W, rng.choice([0, 0.8]) * H
        img[int(y0):int(y0 + 0.2 * H), int(x0):int(x0 + 0.4 * W)] = rng.choice([25, 200])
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


def homography(src, dst):
    A, B = [], []
    for (x, y), (X, Y) in zip(src, dst):
        A.append([x, y, 1, 0, 0, 0, -X * x, -X * y]); B.append(X)
        A.append([0, 0, 0, x, y, 1, -Y * x, -Y * y]); B.append(Y)
    h = np.linalg.solve(np.array(A, float), np.array(B, float))
    return np.append(h, 1).reshape(3, 3)


def apply_h(Hm, pts):
    out = []
    for x, y in pts:
        v = Hm @ np.array([x, y, 1.0])
        out.append((v[0] / v[2], v[1] / v[2]))
    return out


def paste(out, page, quad, shadow_strength=0.35):
    H, W = out.shape[:2]
    pw, ph = page.size
    coeffs = perspective_coeffs(quad, [(0, 0), (pw, 0), (pw, ph), (0, ph)])
    warped = page.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)
    mask = Image.new("L", (pw, ph), 255).transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)
    shadow = np.asarray(mask.filter(ImageFilter.GaussianBlur(6)), float)[..., None] / 255.0
    out = out * (1 - shadow_strength * np.roll(np.roll(shadow, 4, 0), 4, 1))
    m = np.asarray(mask, float)[..., None] / 255.0
    return out * (1 - m) + np.asarray(warped, float) * m


def packet_quads(rng, page_size, quad, sheets):
    """Quads of the sheets under the top one: each slightly shifted and rotated in page space."""
    pw, ph = page_size
    Hm = homography([(0, 0), (pw, 0), (pw, ph), (0, ph)], quad)
    quads = []
    for _ in range(sheets):
        ang = np.radians(rng.uniform(-1.8, 1.8))
        dx, dy = rng.uniform(-16, 16), rng.uniform(-16, 16)
        cx, cy = pw / 2, ph / 2
        rect = []
        for x, y in [(0, 0), (pw, 0), (pw, ph), (0, ph)]:
            rx = cx + (x - cx) * np.cos(ang) - (y - cy) * np.sin(ang) + dx
            ry = cy + (x - cx) * np.sin(ang) + (y - cy) * np.cos(ang) + dy
            rect.append((rx, ry))
        quads.append(apply_h(Hm, rect))
    return quads


def composite(page, quad, bg, rng, blur=0.8, shade=True, under=()):
    """under: list of (page_image, quad) drawn first, e.g. the other sheets of a packet."""
    H, W = bg.shape[:2]
    out = bg.astype(float)
    for img, q in under:
        out = paste(out, img, q)
    out = paste(out, page, quad, 0.45 if under else 0.35)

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


def staple(page):
    d = ImageDraw.Draw(page)
    d.line((30, 60, 70, 25), fill=(110, 110, 115), width=5)
    return page


def make_packet(rng, quad, n_under):
    top = staple(make_page(rng))
    sheets = [make_page(rng) for _ in range(n_under)]
    under = list(zip(sheets, packet_quads(rng, top.size, quad, n_under)))
    return top, under


def stills(out_dir, count=24):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(7)
    truth = {}
    for i in range(count):
        W, H = rng.choice([(1200, 1600), (1600, 1200), (1080, 1920)])
        bg, kind = background(rng, W, H)
        quad = random_quad(rng, W, H)
        packet = i % 2 == 1
        if packet:
            top, under = make_packet(rng, quad, rng.randint(1, 3))
        else:
            top, under = make_page(rng), ()
        img = composite(top, quad, bg, rng, blur=rng.uniform(0.3, 1.5), under=under)
        name = f"scene{i:02d}.png"
        img.save(out / name)
        truth[name] = {"quad": [[x / W, y / H] for x, y in quad], "background": kind + (" packet" if packet else "")}
    (out / "truth.json").write_text(json.dumps(truth, indent=1))

    # A shot too blurry to fix, which the app should flag.
    extra = out / "extra"
    extra.mkdir(exist_ok=True)
    W, H = 1200, 1600
    bg, _ = background(rng, W, H)
    composite(make_page(rng), random_quad(rng, W, H), bg, rng, blur=7).save(extra / "too-blurry.png")


def video(path, W=720, H=960, fps=15):
    """A handheld packet: 0-1s empty, 1-4s packet with page A on top (hand shake),
    4-5s page being turned (big motion), 5-8s page B on top (hand shake),
    8-9s page B wobbling more (same page, must not be captured twice), 9-12s empty."""
    rng = random.Random(3)
    bg, _ = background(random.Random(11), W, H)
    y, x = np.mgrid[0:H, 0:W]
    bg = np.where((y > 0.9 * H - 0.12 * x)[..., None], bg * 0.45, bg).astype(np.uint8)  # table edge
    qa = random_quad(rng, W, H)
    qb = [(px + rng.uniform(-6, 6), py + rng.uniform(-6, 6)) for px, py in qa]
    top_a, under = make_packet(rng, qa, 3)
    top_b = staple(make_page(rng))
    under_b = under[1:]
    empty = Image.fromarray(bg)

    walk = np.zeros(2)

    def shaken(q, amp):
        nonlocal walk
        walk = 0.7 * walk + np.array([rng.gauss(0, amp), rng.gauss(0, amp)])
        rot = rng.gauss(0, amp * 0.0015)
        cx = sum(p[0] for p in q) / 4
        cy = sum(p[1] for p in q) / 4
        return [(cx + (px - cx) * np.cos(rot) - (py - cy) * np.sin(rot) + walk[0],
                 cy + (px - cx) * np.sin(rot) + (py - cy) * np.cos(rot) + walk[1]) for px, py in q]

    def move_all(q, dx, dy):
        return [(px + dx, py + dy) for px, py in q]

    frames = []
    for f in range(12 * fps):
        t = f / fps
        if t < 1 or t >= 9:
            frames.append(None)
        elif t < 4:
            frames.append((top_a, shaken(qa, 3.0), under))
        elif t < 5:
            k = t - 4
            frames.append((top_a, move_all(qa, 300 * k, -150 * k), under))
        elif t < 8:
            frames.append((top_b, shaken(qb, 3.0), under_b))
        else:
            frames.append((top_b, shaken(qb, 6.0), under_b))

    with open(path, "wb") as fh:
        fh.write(f"YUV4MPEG2 W{W} H{H} F{fps}:1 Ip A1:1 C420jpeg\n".encode())
        for fr in frames:
            if fr is None:
                img = empty
            else:
                top, quad, und = fr
                # the hand moves the whole packet together
                dx = quad[0][0] - (qa if top is top_a else qb)[0][0]
                dy = quad[0][1] - (qa if top is top_a else qb)[0][1]
                img = composite(top, quad, bg, random.Random(5), blur=0.9, under=[(p, move_all(q, dx, dy)) for p, q in und])
            yuv = np.asarray(img.convert("YCbCr"))
            yy = yuv[..., 0]
            u = yuv[..., 1].reshape(H // 2, 2, W // 2, 2).mean((1, 3)).astype(np.uint8)
            v = yuv[..., 2].reshape(H // 2, 2, W // 2, 2).mean((1, 3)).astype(np.uint8)
            fh.write(b"FRAME\n")
            fh.write(yy.tobytes()); fh.write(u.tobytes()); fh.write(v.tobytes())
    Path(str(path) + ".json").write_text(json.dumps({
        "a": [[px / W, py / H] for px, py in qa],
        "b": [[px / W, py / H] for px, py in qb],
        "expectedPages": 2,
    }))


if __name__ == "__main__":
    if sys.argv[1] == "stills":
        stills(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 24)
    else:
        video(sys.argv[2])
