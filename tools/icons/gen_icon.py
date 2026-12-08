#!/usr/bin/env python3
"""Scanatron site icon generator.

Draws a blueprint-style camera on a transparent 512x512 canvas. Every shape
is computed from the parameters in DESIGN; nothing is placed by eye.

  python3 gen_icon.py OUTDIR            writes the standard icon set
  python3 gen_icon.py OUTDIR --compare  also writes the +12 degree variant
  python3 gen_icon.py --angle -12 --detail small --out icon.svg

Geometry model (design units, origin at the body centre, y down):
  * The body and the prism hump are one polygon whose corners are replaced
    by tangent fillet arcs (convex and concave), giving a single closed
    outline S0 made only of lines and circular arcs.
  * Every inner outline is a true offset of S0: lines move along their
    normal, arcs keep their centre and change radius by the offset.
  * The whole drawing is rotated about its centre, then scaled and centred
    so the rotated bounding box (strokes included) has even padding.
Stdlib only.
"""
import argparse
import math
import os
import re

TAU = 2 * math.pi
EPS = 1e-9
CANVAS = 512.0

# ---------------------------------------------------------------- design
# Grid unit g: the body is exactly 24 x 16 grid cells, so grid lines land
# on the lens axis and on the body edges.
G = 19.0
DESIGN = dict(
    grid=G,
    body_w=24 * G,           # 456
    body_h=16 * G,           # 304
    body_r=32.0,             # body corner fillet
    hump_base_half=114.0,    # half width of the trapezoid base (sharp corners)
    hump_top_half=72.0,      # half width of the trapezoid top (sharp corners)
    hump_h=64.0,             # trapezoid height above the body top
    hump_top_r=28.0,         # convex fillet at the hump's top corners
    hump_base_r=18.0,        # concave fillet where the hump meets the body
    btn_w=48.0,              # shutter button (sits on the body's top-left)
    btn_h=19.0,
    btn_r=9.0,
    btn_gap=12.0,            # gap from the body corner's tangent point
    btn_min_clear=12.0,      # required gap to the hump's base fillet
    band_top=0.21,           # top band: fraction of body height from the top
    band_bottom_lift=4.0,    # bottom band: this far above the corner tangent
    lens_gap=12.0,           # lens clearance to inner outline and bottom band
    pad_frac=0.05,           # canvas padding around the rotated drawing
)

COLORS = dict(
    body0="#3d95ff", body1="#1f6ff0", body2="#0b4fd0",   # glass body gradient
    rim="#0a3fae",                                       # dark outer edge
    line="#e6f3ff",                                      # main line work
    line2="#bfe0ff",                                     # secondary lines
    grid="#cfe6ff",
    barrel0="#1a63e6", barrel1="#0a3aa0",                # lens barrel
    glass0="#9bd0ff", glass1="#3a86f5", glass2="#0d48c2",  # lens glass
    pupil="#0a3aa0",
    white="#ffffff",
)

STYLES = {
    # full detail: 48 px and up
    "full": dict(
        rim=5.0,            # dark edge: stroke of width 2*rim centred on S0
        line=8.0,           # outer light outline (inside S0)
        inner_d=18.0,       # centre line of the inset outline
        inner_w=4.0,
        grid=True, grid_w=1.4, grid_op=0.22,
        bands=True, band_w=3.0, band_op=0.75,
        sheen=0.20,
        btn_line=7.0,
        lens_ring=8.0, lens_inner=True,
        glass_frac=0.72, glass_ring=4.0,
        rings=[(0.55, 3.0, 0.8), (0.38, 3.0, 0.65)],
        pupil_frac=0.38, pupil_op=0.55,
        crescent=(0.63, 0.10, 0.42),   # radius, shift, opacity (fractions of R)
        spec=(0.46, 0.06, 0.9),        # distance, radius, opacity
    ),
    # simplified: 16 and 32 px. Same outline and tilt; the body is a solid
    # glass silhouette (a light outline turns to noise below 1 px), the lens
    # is one thick ring around a dark pupil with a single highlight.
    "small": dict(
        rim=4.0,            # no light outline here, so the rim straddles the edge
        line=0.0,
        inner_d=None,
        inner_w=0.0,
        grid=False,
        bands=False,
        sheen=0.16,
        btn_line=0.0,
        lens_ring=36.0, lens_inner=False,
        glass_frac=0.55, glass_ring=0.0,
        rings=[],
        pupil_frac=0.30, pupil_op=0.7,
        crescent=None,
        spec=(0.30, 0.13, 0.95),
        colors=dict(body2="#1559de"),   # lift the dark end for dark tabs
    ),
}


# ---------------------------------------------------------------- vectors
def add(a, b): return (a[0] + b[0], a[1] + b[1])
def sub(a, b): return (a[0] - b[0], a[1] - b[1])
def mul(a, k): return (a[0] * k, a[1] * k)
def dot(a, b): return a[0] * b[0] + a[1] * b[1]
def cross(a, b): return a[0] * b[1] - a[1] * b[0]
def length(a): return math.hypot(a[0], a[1])
def unit(a):
    n = length(a)
    assert n > EPS, "zero-length vector"
    return (a[0] / n, a[1] / n)
def rnormal(u): return (-u[1], u[0])   # right of travel (y down) = inward for a clockwise path
def lnormal(u): return (u[1], -u[0])
def rot(p, deg):
    t = math.radians(deg)
    c, s = math.cos(t), math.sin(t)
    return (p[0] * c - p[1] * s, p[0] * s + p[1] * c)
def close(a, b, tol=1e-9): return length(sub(a, b)) <= tol


# ---------------------------------------------------------------- segments
class Line:
    def __init__(self, p0, p1):
        self.p0, self.p1 = p0, p1

    start = property(lambda s: s.p0)
    end = property(lambda s: s.p1)

    def tan_start(self): return unit(sub(self.p1, self.p0))
    tan_end = tan_start

    def offset(self, d):
        n = mul(rnormal(self.tan_start()), d)
        return Line(add(self.p0, n), add(self.p1, n))

    def scaled(self, k): return Line(mul(self.p0, k), mul(self.p1, k))

    def support(self, u): return max(dot(self.p0, u), dot(self.p1, u))

    def dist(self, q):
        d = sub(self.p1, self.p0)
        t = max(0.0, min(1.0, dot(sub(q, self.p0), d) / dot(d, d)))
        return length(sub(q, add(self.p0, mul(d, t))))

    def sample(self, n):
        return [add(self.p0, mul(sub(self.p1, self.p0), i / n)) for i in range(n + 1)]

    def hits_y(self, y):
        (x0, y0), (x1, y1) = self.p0, self.p1
        if abs(y1 - y0) < EPS or not (min(y0, y1) - EPS <= y <= max(y0, y1) + EPS):
            return []
        return [x0 + (x1 - x0) * (y - y0) / (y1 - y0)]


class Arc:
    """Circular arc: centre c, radius r, start angle a0, signed sweep da.
    da > 0 is clockwise on screen (SVG sweep-flag 1)."""

    def __init__(self, c, r, a0, da):
        self.c, self.r, self.a0, self.da = c, r, a0, da

    def at(self, a): return add(self.c, (self.r * math.cos(a), self.r * math.sin(a)))
    start = property(lambda s: s.at(s.a0))
    end = property(lambda s: s.at(s.a0 + s.da))

    def _tan(self, a):
        t = (-math.sin(a), math.cos(a))
        return t if self.da > 0 else mul(t, -1)

    def tan_start(self): return self._tan(self.a0)
    def tan_end(self): return self._tan(self.a0 + self.da)

    def offset(self, d):
        r = self.r - d if self.da > 0 else self.r + d
        assert r > EPS, f"offset {d} collapses an arc of radius {self.r}"
        return Arc(self.c, r, self.a0, self.da)

    def scaled(self, k): return Arc(mul(self.c, k), self.r * k, self.a0, self.da)

    def covers(self, a):
        if self.da > 0:
            return (a - self.a0) % TAU <= self.da + 1e-12
        return (self.a0 - a) % TAU <= -self.da + 1e-12

    def support(self, u):
        best = max(dot(self.start, u), dot(self.end, u))
        if self.covers(math.atan2(u[1], u[0])):
            best = max(best, dot(self.c, u) + self.r)
        return best

    def dist(self, q):
        v = sub(q, self.c)
        if length(v) > EPS and self.covers(math.atan2(v[1], v[0])):
            return abs(length(v) - self.r)
        return min(length(sub(q, self.start)), length(sub(q, self.end)))

    def sample(self, n):
        return [self.at(self.a0 + self.da * i / n) for i in range(n + 1)]

    def hits_y(self, y):
        dy = y - self.c[1]
        if abs(dy) > self.r:
            return []
        dx = math.sqrt(self.r ** 2 - dy ** 2)
        out = []
        for x in (self.c[0] - dx, self.c[0] + dx):
            if self.covers(math.atan2(dy, x - self.c[0])):
                out.append(x)
        return out


class Path:
    def __init__(self, segs, closed=True):
        self.segs, self.closed = segs, closed

    def offset(self, d): return Path([s.offset(d) for s in self.segs], self.closed)
    def scaled(self, k): return Path([s.scaled(k) for s in self.segs], self.closed)
    def support(self, u): return max(s.support(u) for s in self.segs)
    def dist(self, q): return min(s.dist(q) for s in self.segs)
    def hits_y(self, y): return sorted(x for s in self.segs for x in s.hits_y(y))

    def d(self):
        p = self.segs[0].start
        out = [f"M{fmt(p[0])} {fmt(p[1])}"]
        for s in self.segs:
            e = s.end
            if isinstance(s, Line):
                if fmt(s.p0[1]) == fmt(e[1]):
                    out.append(f"H{fmt(e[0])}")
                elif fmt(s.p0[0]) == fmt(e[0]):
                    out.append(f"V{fmt(e[1])}")
                else:
                    out.append(f"L{fmt(e[0])} {fmt(e[1])}")
            else:
                sweep = 1 if s.da > 0 else 0
                large = 1 if abs(s.da) > math.pi else 0
                out.append(f"A{fmt(s.r)} {fmt(s.r)} 0 {large} {sweep} {fmt(e[0])} {fmt(e[1])}")
        if self.closed:
            out.append("Z")
        return "".join(out)


def fmt(x):
    """Round to 2 decimals. Odd-symmetric: fmt(-x) == '-' + fmt(x)."""
    s = f"{round(x, 2):.2f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


# ---------------------------------------------------------------- fillets
def fillet_polygon(verts, radii):
    """Replace every corner of a polygon by a tangent arc.
    verts must run clockwise on screen. Returns (Path, corner records)."""
    n = len(verts)
    corners = []
    for i in range(n):
        P, V, N = verts[i - 1], verts[i], verts[(i + 1) % n]
        uin, uout = unit(sub(V, P)), unit(sub(N, V))
        turn = math.acos(max(-1.0, min(1.0, dot(uin, uout))))
        convex = cross(uin, uout) > 0
        r = radii[i]
        t = r * math.tan(turn / 2)
        T1, T2 = sub(V, mul(uin, t)), add(V, mul(uout, t))
        C = add(T1, mul(rnormal(uin) if convex else lnormal(uin), r))
        a0 = math.atan2(T1[1] - C[1], T1[0] - C[0])
        arc = Arc(C, r, a0, turn if convex else -turn)
        corners.append(dict(V=V, P=P, N=N, r=r, t=t, T1=T1, T2=T2, C=C,
                            convex=convex, arc=arc))
    segs = []
    for i in range(n):
        segs.append(corners[i]["arc"])
        segs.append(Line(corners[i]["T2"], corners[(i + 1) % n]["T1"]))
    return Path(segs), corners


# ---------------------------------------------------------------- layout
def build_geometry(D, S):
    """All geometry in design units, origin at the body centre."""
    a, b = D["body_w"] / 2, D["body_h"] / 2
    hb, ht, hh = D["hump_base_half"], D["hump_top_half"], D["hump_h"]
    lens_cx = 0.0                       # lens is centred on the body
    hx = lens_cx                        # hump axis = lens axis
    verts = [(-a, -b), (hx - hb, -b), (hx - ht, -b - hh), (hx + ht, -b - hh),
             (hx + hb, -b), (a, -b), (a, b), (-a, b)]
    radii = [D["body_r"], D["hump_base_r"], D["hump_top_r"], D["hump_top_r"],
             D["hump_base_r"], D["body_r"], D["body_r"], D["body_r"]]
    S0, corners = fillet_polygon(verts, radii)

    full = STYLES["full"]
    # Bands and lens are laid out once from the full-detail metrics so the
    # small icon keeps the same composition.
    y_band_top = -b + D["band_top"] * D["body_h"]
    y_band_bot = b - D["body_r"] - D["band_bottom_lift"]
    lens_top_limit = -b + full["inner_d"] + full["inner_w"] / 2
    lens_bot_limit = y_band_bot - full["band_w"] / 2
    lens_cy = (lens_top_limit + lens_bot_limit) / 2
    R = (lens_bot_limit - lens_top_limit) / 2 - D["lens_gap"]

    # shutter button: x range on the flat part of the body's top edge
    bx0 = -a + D["body_r"] + D["btn_gap"]
    bx1 = bx0 + D["btn_w"]
    by_top = -b - D["btn_h"]

    return dict(a=a, b=b, verts=verts, radii=radii, corners=corners, S0=S0,
                hump_axis=hx, lens=(lens_cx, lens_cy), R=R,
                y_band_top=y_band_top, y_band_bot=y_band_bot,
                btn=(bx0, bx1, by_top))


def button_path(bx0, bx1, by_top, r, y_bottom, closed):
    """Rounded-top rectangle, clockwise. Open version starts/ends at y_bottom."""
    segs = [Line((bx0, y_bottom), (bx0, by_top + r)),
            Arc((bx0 + r, by_top + r), r, math.pi, math.pi / 2),
            Line((bx0 + r, by_top), (bx1 - r, by_top)),
            Arc((bx1 - r, by_top + r), r, -math.pi / 2, math.pi / 2),
            Line((bx1, by_top + r), (bx1, y_bottom))]
    if closed:
        segs.append(Line((bx1, y_bottom), (bx0, y_bottom)))
    return Path(segs, closed)


def silhouette_support(geo, S, u):
    """Support function of everything that reaches the outside, strokes included."""
    D = DESIGN
    bx0, bx1, by_top = geo["btn"]
    B0 = button_path(bx0, bx1, by_top, D["btn_r"], geo["b"] + 0.0, True)
    return max(geo["S0"].support(u), B0.support(u)) + S["rim"]


def fit(geo, S, angle):
    """Scale and translation so the rotated drawing fills the canvas evenly."""
    def ext(v):  # support along screen direction v, after rotation
        return silhouette_support(geo, S, rot(v, -angle))
    xmax, xmin = ext((1, 0)), -ext((-1, 0))
    ymax, ymin = ext((0, 1)), -ext((0, -1))
    pad = DESIGN["pad_frac"] * CANVAS
    k = (CANVAS - 2 * pad) / max(xmax - xmin, ymax - ymin)
    c_rot = ((xmin + xmax) / 2, (ymin + ymax) / 2)
    t = mul(rot(c_rot, -angle), -k)      # translate in the unrotated frame
    return k, (round(t[0], 2), round(t[1], 2)), pad


# ---------------------------------------------------------------- checks
def check_geometry(geo, S, k, t, angle, pad):
    D = DESIGN
    S0, corners = geo["S0"], geo["corners"]
    a, b = geo["a"], geo["b"]
    lx, ly = geo["lens"]
    checks = []

    # 1. hump symmetric about the lens axis; lens centred on the body
    assert abs(geo["hump_axis"] - lx) < EPS, "hump axis is not the lens axis"
    assert abs(lx - 0.0) < EPS, "lens is not centred on the body"
    hump = geo["verts"][1:5]
    for (x, y) in hump:
        assert any(close((2 * lx - x, y), q) for q in hump), "hump vertex not mirrored"
    pts = [s.start for s in S0.segs] + [s.c for s in S0.segs if isinstance(s, Arc)]
    for p in pts:
        assert any(close((2 * lx - p[0], p[1]), q, 1e-9) for q in pts), f"outline not symmetric at {p}"
    out_pts = {(fmt(k * p[0]), fmt(k * p[1])) for p in pts}
    for x, y in out_pts:
        mx = "0" if x == "0" else (x[1:] if x.startswith("-") else "-" + x)
        assert (mx, y) in out_pts, f"rounded outline not symmetric at {x},{y}"
    checks.append("hump and outline mirror-symmetric about the lens axis (exact and after rounding)")

    # 2. hump base on the body top edge, inside the flat part of it
    for c in (corners[1], corners[4]):
        assert abs(c["V"][1] - (-b)) < EPS, "hump base not on the body top"
        assert -a < c["V"][0] < a, "hump base outside the body's x-range"
        flat0, flat1 = corners[0]["T2"][0], corners[5]["T1"][0]
        assert abs(corners[0]["T2"][1] + b) < EPS and abs(corners[5]["T1"][1] + b) < EPS
        assert flat0 + 1.0 < min(c["T1"][0], c["T2"][0]) and max(c["T1"][0], c["T2"][0]) < flat1 - 1.0, \
            "hump base fillet runs into the body's corner fillet"
        assert not c["convex"], "hump base fillet should be concave"
    checks.append("hump base vertices on y = body top, fillets inside the flat run of the top edge")

    # 3. fillet tangency and G1 continuity of the whole outline
    for c in corners:
        for T, A, B in ((c["T1"], c["P"], c["V"]), (c["T2"], c["V"], c["N"])):
            assert abs(length(sub(T, c["C"])) - c["r"]) < 1e-9, "tangent point not on the fillet circle"
            assert Line(A, B).dist(T) < 1e-9, "tangent point not on its edge"
            assert abs(dot(sub(T, c["C"]), unit(sub(B, A)))) < 1e-9, "radius not perpendicular to edge"
        assert close(c["arc"].start, c["T1"]) and close(c["arc"].end, c["T2"]), "arc ends miss tangent points"
    for i, s in enumerate(S0.segs):
        nxt = S0.segs[(i + 1) % len(S0.segs)]
        assert close(s.end, nxt.start), f"gap after segment {i}"
        if isinstance(s, Line):
            assert dot(sub(s.p1, s.p0), sub(corners[(i // 2 + 1) % 8]["V"], corners[i // 2]["V"])) >= 0, \
                "fillets overlap on an edge"
        assert close(s.tan_end(), nxt.tan_start(), 1e-9), f"tangent break after segment {i}"
    checks.append("fillet tangent points on both edges, radius perpendicular, outline closed and G1 smooth")

    # 4. offsets are true offsets of S0
    offs = [S["line"] / 2]
    if S["inner_d"]:
        offs.append(S["inner_d"])
    for d in offs:
        P = S0.offset(d)
        for s in P.segs:
            for q in s.sample(24):
                assert abs(S0.dist(q) - d) < 1e-6, f"offset {d} not at constant distance"
        for i, s in enumerate(P.segs):
            assert close(s.end, P.segs[(i + 1) % len(P.segs)].start, 1e-9), f"offset {d} path not closed"
    checks.append("every inset outline is at constant distance from S0 and stays closed")

    # 5. lens fits under the inner outline and above the bottom band
    R = geo["R"]
    inner = S0.offset(STYLES["full"]["inner_d"])
    assert inner.dist((lx, ly)) - STYLES["full"]["inner_w"] / 2 - R >= D["lens_gap"] - 1e-6
    assert (geo["y_band_bot"] - STYLES["full"]["band_w"] / 2) - (ly + R) >= D["lens_gap"] - 1e-6
    assert abs(geo["y_band_top"] - ly) < R * 0.9, "top band should pass clearly behind the lens"
    checks.append("lens clears the inner outline and bottom band by lens_gap; top band passes behind it")

    # 6. bands end on the outer light line and cross straight sides
    line_c = S0.offset(S["line"] / 2)
    for y in (geo["y_band_top"], geo["y_band_bot"]):
        assert -b + D["body_r"] <= y <= b - D["body_r"], "band must meet the straight sides"
        xs = line_c.hits_y(y)
        assert len(xs) == 2 and abs(xs[0] + xs[1]) < 1e-9, "band does not cross the outline symmetrically"
        for x in xs:
            assert line_c.dist((x, y)) < 1e-9, "band endpoint is off the outline"
    checks.append("band endpoints lie on the outline and are symmetric")

    # 7. shutter button on the flat top, clear of the corner and the hump
    bx0, bx1, by_top = geo["btn"]
    assert bx0 >= corners[0]["T2"][0] + 1.0, "button overlaps the body corner"
    assert corners[1]["T1"][0] - bx1 >= D["btn_min_clear"], "button too close to the hump"
    assert D["btn_r"] > S["btn_line"] / 2 or not S["btn_line"]
    if S["line"]:
        assert S["line"] >= S["rim"] and S["btn_line"] >= S["rim"], "inner half of the rim must sit under the outline"
    checks.append("shutter button on the flat run of the top edge, clear of corner and hump")

    # 8. rotated drawing, strokes included, inside the canvas with even padding
    def final_ext(v):
        # final = (256,256) + rot(angle)(k*p + t); support of k*X + t is k*h(u) + t.u
        u = rot(v, -angle)
        return k * silhouette_support(geo, S, u) + dot(t, u) + dot((CANVAS / 2,) * 2, v)
    xmax, xmin = final_ext((1, 0)), -final_ext((-1, 0))
    ymax, ymin = final_ext((0, 1)), -final_ext((0, -1))
    margins = (xmin, CANVAS - xmax, ymin, CANVAS - ymax)
    assert min(margins) >= pad - 0.02, f"clipped: margins {margins}"
    assert abs(margins[0] - margins[1]) < 0.02 and abs(margins[2] - margins[3]) < 0.02, f"uneven padding {margins}"
    assert abs(min(margins) - pad) < 0.02, "padding not tight"
    checks.append(f"rotated bbox incl. strokes fits with padding {pad:.1f}: "
                  f"L {margins[0]:.2f} R {margins[1]:.2f} T {margins[2]:.2f} B {margins[3]:.2f}")
    return checks


def check_svg(svg):
    assert re.search(r'viewBox="0 0 512 512"', svg)
    assert "<text" not in svg and "http://" not in svg.replace('xmlns="http://www.w3.org/2000/svg"', "")
    assert "href" not in svg and "<image" not in svg and "<filter" not in svg
    for num in re.findall(r"-?\d+\.\d+", svg):
        assert len(num.split(".")[1]) <= 2, f"unrounded number {num}"
    for hx in re.findall(r"#([0-9a-fA-F]{6})\b", svg):
        r, g, bl = (int(hx[i:i + 2], 16) for i in (0, 2, 4))
        assert bl >= r and bl >= g, f"#{hx} is not blue/white"
        if not (r == g == bl == 255):
            assert bl - min(r, g) >= 20, f"#{hx} is too grey"
    return ["SVG: 512 viewBox, 2-decimal numbers, no text/images/filters/links, only blue/white colours"]


# ---------------------------------------------------------------- SVG
def build_svg(angle=-12.0, detail="full", report=None):
    D, S = DESIGN, STYLES[detail]
    C = dict(COLORS, **S.get("colors", {}))
    geo = build_geometry(D, S)
    k, t, pad = fit(geo, S, angle)
    checks = check_geometry(geo, S, k, t, angle, pad)

    a, b = geo["a"] * k, geo["b"] * k
    S0 = geo["S0"].scaled(k)
    lx, ly = geo["lens"][0] * k, geo["lens"][1] * k
    R = geo["R"] * k
    w = {key: (v * k if isinstance(v, float) else v) for key, v in S.items() if key != "colors"}
    top = -b - D["hump_h"] * k
    bx0, bx1, by_top = (v * k for v in geo["btn"])
    br = D["btn_r"] * k

    defs, body = [], []
    E = body.append

    defs.append(
        f'<linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="{fmt(-a)}" y1="{fmt(top)}" '
        f'x2="{fmt(a)}" y2="{fmt(b)}"><stop offset="0" stop-color="{C["body0"]}"/>'
        f'<stop offset=".5" stop-color="{C["body1"]}"/><stop offset="1" stop-color="{C["body2"]}"/>'
        f'</linearGradient>')
    defs.append(
        f'<linearGradient id="sh" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(top)}" x2="0" y2="{fmt(ly)}">'
        f'<stop offset="0" stop-color="{C["white"]}" stop-opacity="{S["sheen"]}"/>'
        f'<stop offset="1" stop-color="{C["white"]}" stop-opacity="0"/></linearGradient>')
    defs.append(
        f'<linearGradient id="lb" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(ly - R)}" x2="0" y2="{fmt(ly + R)}">'
        f'<stop offset="0" stop-color="{C["barrel0"]}"/><stop offset="1" stop-color="{C["barrel1"]}"/>'
        f'</linearGradient>')
    Rg = R * S["glass_frac"]
    defs.append(
        f'<radialGradient id="lg" gradientUnits="userSpaceOnUse" cx="{fmt(lx)}" cy="{fmt(ly)}" r="{fmt(Rg)}" '
        f'fx="{fmt(lx - 0.38 * Rg)}" fy="{fmt(ly - 0.38 * Rg)}">'
        f'<stop offset="0" stop-color="{C["glass0"]}"/><stop offset=".5" stop-color="{C["glass1"]}"/>'
        f'<stop offset="1" stop-color="{C["glass2"]}"/></radialGradient>')

    # shutter button (behind the body)
    B_fill = button_path(bx0, bx1, by_top, br, -b + 0.5 * D["body_r"] * k, True)
    # The rim is a stroke centred on the edge: its outer half is the dark
    # silhouette edge, its inner half sits under the light outline.
    E(f'<path d="{B_fill.d()}" fill="url(#bg)" stroke="{C["rim"]}" stroke-width="{fmt(2 * w["rim"])}"/>')
    hl = w["btn_line"] / 2
    B_line = button_path(bx0 + hl, bx1 - hl, by_top + hl, br - hl, -b, False)
    if w["btn_line"]:
        E(f'<path d="{B_line.d()}" fill="none" stroke="{C["line"]}" stroke-width="{fmt(w["btn_line"])}"/>')

    # body: fill + dark rim, grid, sheen
    E(f'<path d="{S0.d()}" fill="url(#bg)" stroke="{C["rim"]}" stroke-width="{fmt(2 * w["rim"])}"/>')
    if S["grid"]:
        defs.append(f'<clipPath id="cl"><path d="{S0.d()}"/></clipPath>')
        g = D["grid"] * k
        cmds = []
        n = int(round(D["body_w"] / D["grid"] / 2))
        for i in range(-n + 1, n):
            cmds.append(f"M{fmt(lx + i * g)} {fmt(top)}V{fmt(b)}")
        j = int(math.floor((-top) / g))
        for i in range(-j, int(round(D["body_h"] / D["grid"] / 2))):
            if abs(i * g - (-b)) > 1e-6:
                cmds.append(f"M{fmt(-a)} {fmt(i * g)}H{fmt(a)}")
        E(f'<path d="{"".join(cmds)}" clip-path="url(#cl)" fill="none" stroke="{C["grid"]}" '
          f'stroke-opacity="{S["grid_op"]}" stroke-width="{fmt(w["grid_w"])}"/>')
    E(f'<path d="{S0.d()}" fill="url(#sh)"/>')

    # bands, inner outline, outer outline
    line_c = S0.offset(w["line"] / 2)
    if S["bands"]:
        cmds = []
        for y in (geo["y_band_top"] * k, geo["y_band_bot"] * k):
            x0, x1 = line_c.hits_y(y)
            cmds.append(f"M{fmt(x0)} {fmt(y)}H{fmt(x1)}")
        E(f'<path d="{"".join(cmds)}" fill="none" stroke="{C["line2"]}" stroke-opacity="{S["band_op"]}" '
          f'stroke-width="{fmt(w["band_w"])}"/>')
    if S["inner_d"]:
        E(f'<path d="{S0.offset(w["inner_d"]).d()}" fill="none" stroke="{C["line2"]}" '
          f'stroke-opacity="0.85" stroke-width="{fmt(w["inner_w"])}"/>')
    if w["line"]:
        E(f'<path d="{line_c.d()}" fill="none" stroke="{C["line"]}" stroke-width="{fmt(w["line"])}"/>')

    # lens
    def circ(r, extra):
        return f'<circle cx="{fmt(lx)}" cy="{fmt(ly)}" r="{fmt(r)}" {extra}/>'
    E(circ(R, 'fill="url(#lb)"'))
    E(circ(R - w["lens_ring"] / 2, f'fill="none" stroke="{C["line"]}" stroke-width="{fmt(w["lens_ring"])}"'))
    if S["lens_inner"]:
        E(circ(R - w["inner_d"], f'fill="none" stroke="{C["line2"]}" stroke-opacity="0.85" '
                                 f'stroke-width="{fmt(w["inner_w"])}"'))
    E(circ(Rg, 'fill="url(#lg)"'))
    E(circ(R * S["pupil_frac"], f'fill="{C["pupil"]}" fill-opacity="{S["pupil_op"]}"'))
    if S["glass_ring"]:
        E(circ(Rg, f'fill="none" stroke="{C["line"]}" stroke-width="{fmt(w["glass_ring"])}"'))
    for frac, sw, op in S["rings"]:
        E(circ(R * frac, f'fill="none" stroke="{C["line2"]}" stroke-opacity="{op}" stroke-width="{fmt(sw * k)}"'))
    if S["crescent"]:
        rc, sh, op = S["crescent"]
        rc, sh = rc * R, sh * R
        # lit crescent on the upper left: circle A minus circle B shifted down-right
        u = unit((1, 1))
        cB = add((lx, ly), mul(u, sh))
        # A and B have equal radii; they cross on the perpendicular bisector
        m = add((lx, ly), mul(u, sh / 2))
        hlen = math.sqrt(rc ** 2 - (sh / 2) ** 2)
        p1, p2 = add(m, mul(rnormal(u), hlen)), add(m, mul(lnormal(u), hlen))
        d = (f"M{fmt(p1[0])} {fmt(p1[1])}A{fmt(rc)} {fmt(rc)} 0 1 1 {fmt(p2[0])} {fmt(p2[1])}"
             f"A{fmt(rc)} {fmt(rc)} 0 0 0 {fmt(p1[0])} {fmt(p1[1])}Z")
        E(f'<path d="{d}" fill="{C["white"]}" fill-opacity="{op}"/>')
    if S["spec"]:
        dist_, rad, op = S["spec"]
        u = unit((-1, -1))
        p = add((lx, ly), mul(u, dist_ * R))
        E(f'<circle cx="{fmt(p[0])}" cy="{fmt(p[1])}" r="{fmt(rad * R)}" fill="{C["white"]}" fill-opacity="{op}"/>')

    tr = f"translate(256 256) rotate({fmt(angle)}) translate({fmt(t[0])} {fmt(t[1])})" if angle \
        else f"translate({fmt(256 + t[0])} {fmt(256 + t[1])})"
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">'
           f'<defs>{"".join(defs)}</defs>'
           f'<g transform="{tr}" stroke-linejoin="round">' + "".join(body) + "</g></svg>\n")
    checks += check_svg(svg)
    if report is not None:
        report.update(geo=geo, k=k, t=t, checks=checks, R=R, lens=(lx, ly))
    return svg


OUTPUTS = [("scanatron-icon.svg", -12.0, "full"),
           ("scanatron-icon-small.svg", -12.0, "small"),
           ("scanatron-icon-upright.svg", 0.0, "full")]
COMPARE = [("scanatron-icon-plus12.svg", 12.0, "full")]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("outdir", nargs="?")
    ap.add_argument("--compare", action="store_true", help="also write the +12 degree variant")
    ap.add_argument("--angle", type=float, default=-12.0)
    ap.add_argument("--detail", choices=sorted(STYLES), default="full")
    ap.add_argument("--out", help="write one SVG with --angle/--detail")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    jobs = []
    if args.out:
        jobs.append((args.out, args.angle, args.detail))
    if args.outdir:
        os.makedirs(args.outdir, exist_ok=True)
        jobs += [(os.path.join(args.outdir, n), ang, det)
                 for n, ang, det in OUTPUTS + (COMPARE if args.compare else [])]
    if not jobs:
        ap.error("give OUTDIR or --out")
    for path, ang, det in jobs:
        rep = {}
        svg = build_svg(ang, det, rep)
        with open(path, "w") as f:
            f.write(svg)
        print(f"{path}: {len(svg)} bytes, angle {ang:g}, {det}, scale {rep['k']:.4f}")
        if args.verbose:
            for c in rep["checks"]:
                print("   ok:", c)


if __name__ == "__main__":
    main()
