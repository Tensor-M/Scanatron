/* Runs OpenCV off the main thread so the camera preview stays smooth.
   Classic worker (not a module) because opencv.js is loaded with importScripts.

   Page finding: several methods propose candidate quadrilaterals (straight-line
   intersections, edge contours, bright and paper-coloured regions). Each candidate
   is scored by how well all four sides sit on real edges in the image, how
   paper-like its inside is, and its size. Requiring every side to be a real edge
   stops a corner from jumping out to a table edge or to the pages under the top
   sheet of a packet. */

let ready = false;
const pending = [];

self.onmessage = (e) => {
  if (ready) handle(e.data);
  else pending.push(e.data);
};

try {
  importScripts('../vendor/opencv/opencv.js');
  if (self.cv && self.cv.Mat) onReady();
  else self.cv.onRuntimeInitialized = onReady;
} catch (err) {
  self.postMessage({ type: 'fatal', error: String(err && err.message || err) });
}

function onReady() {
  if (ready) return;
  ready = true;
  self.postMessage({ type: 'ready' });
  for (const m of pending.splice(0)) handle(m);
}

function errorText(err) {
  if (typeof err === 'number' && cv.exceptionFromPtr) {
    try { return cv.exceptionFromPtr(err).msg; } catch (_) { /* fall through */ }
  }
  return String(err && err.message || err);
}

function handle(m) {
  try {
    if (m.type === 'detect') {
      const result = detect(m.image, m.opts || {});
      const transfer = [];
      if (result.sig) transfer.push(result.sig.buffer);
      if (result.thumb) transfer.push(result.thumb.data.buffer);
      self.postMessage({ id: m.id, ok: true, result }, transfer);
    } else {
      throw new Error('Unknown request ' + m.type);
    }
  } catch (err) {
    self.postMessage({ id: m.id, ok: false, error: errorText(err) });
  }
}

const SIG_W = 24;
const SIG_H = 32;
const MIN_SIDE_SUPPORT = 0.4;
const EDGE_STRENGTH = 40;

/* image: ImageData (RGBA). opts.hint: a quad (normalized) to prefer, such as the live tracked one.
   Returns corners normalized to 0..1 in tl, tr, br, bl order. */
function detect(image, opts) {
  const src = cv.matFromImageData(image);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const W = gray.cols;
  const H = gray.rows;

  /* Closing (dilate then erode) paints over dark print, so text lines and drawings
     can't be mistaken for page edges. Everything below works on this text-free image. */
  const textless = new cv.Mat();
  const k = Math.max(5, Math.round(Math.min(W, H) / 60) | 1);
  const closeKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k));
  cv.morphologyEx(gray, textless, cv.MORPH_CLOSE, closeKernel);
  closeKernel.delete();
  const blurred = new cv.Mat();
  cv.GaussianBlur(textless, blurred, new cv.Size(5, 5), 0);
  textless.delete();

  const rgb = new cv.Mat();
  cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
  const hsv = new cv.Mat();
  cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
  rgb.delete();

  const gx = new cv.Mat();
  const gy = new cv.Mat();
  cv.Sobel(blurred, gx, cv.CV_16S, 1, 0, 3);
  cv.Sobel(blurred, gy, cv.CV_16S, 0, 1, 3);
  const ctx = { W, H, gx: gx.data16S, gy: gy.data16S, hsv: hsv.data, minDim: Math.min(W, H) };

  const candidates = [];
  const edgesLow = canny(blurred, 20, 60);
  const edgesHigh = canny(blurred, 50, 150);
  lineCandidates(edgesHigh, ctx, candidates);
  lineCandidates(edgesLow, ctx, candidates);
  contourCandidates(dilated(edgesLow), W, H, cv.RETR_LIST, candidates);
  contourCandidates(dilated(edgesHigh), W, H, cv.RETR_LIST, candidates);
  contourCandidates(brightMask(blurred), W, H, cv.RETR_EXTERNAL, candidates);
  contourCandidates(paperMask(hsv), W, H, cv.RETR_EXTERNAL, candidates);
  edgesLow.delete();
  edgesHigh.delete();

  const hint = opts.hint ? opts.hint.map(([x, y]) => [x * W, y * H]) : null;
  if (hint) candidates.push(hint);

  let best = null;
  let bestScore = -Infinity;
  for (const q of candidates) {
    const s = scoreQuad(q, ctx, hint);
    if (s > bestScore) { bestScore = s; best = q; }
  }
  gx.delete();
  gy.delete();
  hsv.delete();
  blurred.delete();

  const corners = best ? refineToTopSheet(best, gray, ctx) : null;
  const brightness = cv.mean(gray)[0];
  let sharpness;
  let sig = null;
  let thumb = null;

  if (corners) {
    const page = warp(gray, corners, fitSize(corners, 480));
    sharpness = laplacianVariance(page);
    page.delete();
    sig = signature(gray, corners);
  } else {
    sharpness = laplacianVariance(gray);
  }

  if (opts.thumbSize) {
    const box = corners || [[0, 0], [W, 0], [W, H], [0, H]];
    const out = warp(src, box, fitSize(box, opts.thumbSize));
    thumb = { data: new Uint8ClampedArray(out.data), width: out.cols, height: out.rows };
    out.delete();
  }

  src.delete();
  gray.delete();

  return {
    quad: corners ? corners.map(([x, y]) => [clamp01(x / W), clamp01(y / H)]) : null,
    score: corners ? bestScore : 0,
    candidates: candidates.length,
    sharpness,
    brightness,
    sig,
    thumb,
    width: W,
    height: H,
  };
}

/* ---------- image prep ---------- */

function canny(blurred, lo, hi) {
  const edges = new cv.Mat();
  cv.Canny(blurred, edges, lo, hi);
  return edges;
}

function dilated(edges) {
  const out = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  cv.dilate(edges, out, kernel);
  kernel.delete();
  return out;
}

function brightMask(blurred) {
  const bin = new cv.Mat();
  cv.threshold(blurred, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  close(bin, 7);
  return bin;
}

/* Bright, low-saturation pixels: white or cream paper under most lighting. */
function paperMask(hsv) {
  const channels = new cv.MatVector();
  cv.split(hsv, channels);
  const s = channels.get(1);
  const v = channels.get(2);
  const vBin = new cv.Mat();
  cv.threshold(v, vBin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  const sBin = new cv.Mat();
  cv.threshold(s, sBin, 70, 255, cv.THRESH_BINARY_INV);
  const mask = new cv.Mat();
  cv.bitwise_and(vBin, sBin, mask);
  close(mask, 7);
  s.delete(); v.delete(); vBin.delete(); sBin.delete(); channels.delete();
  return mask;
}

function close(bin, size) {
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(size, size));
  cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, kernel);
  kernel.delete();
}

/* ---------- candidates from contours (consumes `binary`) ---------- */

function contourCandidates(binary, W, H, mode, out) {
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  cv.findContours(binary, contours, hierarchy, mode, cv.CHAIN_APPROX_SIMPLE);
  hierarchy.delete();
  binary.delete();

  const minArea = W * H * 0.1;
  const approx = new cv.Mat();
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    if (cv.contourArea(c) < minArea) { c.delete(); continue; }
    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    for (const poly of [c, hull]) {
      const peri = cv.arcLength(poly, true);
      for (const eps of [0.01, 0.02, 0.03, 0.045]) {
        cv.approxPolyDP(poly, approx, eps * peri, true);
        if (approx.rows === 4) {
          const pts = [];
          for (let k = 0; k < 4; k++) pts.push([approx.data32S[k * 2], approx.data32S[k * 2 + 1]]);
          out.push(orderCorners(pts));
        }
        if (approx.rows <= 4) break;
      }
    }
    hull.delete();
    c.delete();
  }
  approx.delete();
  contours.delete();
}

/* ---------- candidates from straight lines ---------- */

function lineCandidates(edges, ctx, out) {
  const lines = new cv.Mat();
  const minLen = ctx.minDim * 0.2;
  cv.HoughLinesP(edges, lines, 1, Math.PI / 180, Math.round(minLen * 0.5), minLen, ctx.minDim * 0.03);
  const segs = [];
  const d = lines.data32S;
  for (let i = 0; i < lines.rows; i++) segs.push([d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]]);
  lines.delete();

  const merged = mergeSegments(segs, ctx.minDim);
  merged.sort((a, b) => b.len - a.len);
  const L = merged.slice(0, 12);
  const n = L.length;
  const pairings = [[0, 1, 2, 3], [0, 2, 1, 3], [0, 3, 1, 2]];
  const { W, H } = ctx;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let e = c + 1; e < n; e++) {
    const four = [L[a], L[b], L[c], L[e]];
    for (const [p, q, r, s] of pairings) {
      const l1 = four[p], l2 = four[q], m1 = four[r], m2 = four[s];
      if (angleDiff(l1.theta, l2.theta) > 30 || angleDiff(m1.theta, m2.theta) > 30) continue;
      if (angleDiff(l1.theta, m1.theta) < 45) continue;
      const pts = [intersect(l1, m1), intersect(m1, l2), intersect(l2, m2), intersect(m2, l1)];
      if (pts.some((pt) => !pt || pt[0] < -0.03 * W || pt[0] > 1.03 * W || pt[1] < -0.03 * H || pt[1] > 1.03 * H)) continue;
      out.push(orderCorners(pts));
    }
  }
}

/* Each line keeps a point, a unit direction and a normal offset; segments on the same line are merged. */
function mergeSegments(segs, minDim) {
  const lines = [];
  for (const [x1, y1, x2, y2] of segs) {
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (!len) continue;
    let theta = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
    if (theta < 0) theta += 180;
    if (theta >= 180) theta -= 180;
    const dx = (x2 - x1) / len;
    const dy = (y2 - y1) / len;
    const found = lines.find((l) => angleDiff(l.theta, theta) < 3 && Math.abs(-l.dy * (x1 - l.px) + l.dx * (y1 - l.py)) < minDim * 0.015);
    if (found) found.len += len;
    else lines.push({ theta, px: x1, py: y1, dx, dy, len });
  }
  return lines;
}

function angleDiff(a, b) {
  const d = Math.abs(a - b) % 180;
  return Math.min(d, 180 - d);
}

function intersect(l, m) {
  const den = l.dx * m.dy - l.dy * m.dx;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((m.px - l.px) * m.dy - (m.py - l.py) * m.dx) / den;
  return [l.px + t * l.dx, l.py + t * l.dy];
}

/* ---------- scoring ---------- */

function scoreQuad(q, ctx, hint) {
  const { W, H } = ctx;
  const area = polygonArea(q);
  if (!plausible(q, area, W, H)) return -Infinity;

  let minS = 1;
  let sumS = 0;
  for (let i = 0; i < 4; i++) {
    const s = sideSupport(q[i], q[(i + 1) % 4], ctx);
    minS = Math.min(minS, s);
    sumS += s;
    if (minS < MIN_SIDE_SUPPORT) return -Infinity;
  }

  const paper = paperLikeness(q, ctx);
  if (paper < 0) return -Infinity;

  let score = 0.45 * minS + 0.2 * (sumS / 4) + 0.2 * Math.sqrt(area / (W * H)) + 0.15 * paper;
  if (hint && maxShift(q, hint) < ctx.minDim * 0.04) score += 0.08;
  return score;
}

/* Fraction of points along a side that sit on an edge running the same way as the side,
   with the brightness changing in the same direction all along it (searching a few
   pixels across the side). Paper texture, carpet or a background with mixed edges
   fails this. Sampling runs nearly corner to corner, so a quad whose sides overshoot
   the page (onto a table edge, say) loses support where they overshoot. */
function sideSupport(a, b, { W, H, gx, gy }, radius = 2, strength = EDGE_STRENGTH) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const nx = -(b[1] - a[1]) / len;
  const ny = (b[0] - a[0]) / len;
  const N = 48;
  let pos = 0;
  let neg = 0;
  let total = 0;
  for (let k = 0; k < N; k++) {
    const t = 0.03 + 0.94 * (k / (N - 1));
    const x = a[0] + (b[0] - a[0]) * t;
    const y = a[1] + (b[1] - a[1]) * t;
    if (x < 2 || y < 2 || x >= W - 2 || y >= H - 2) continue;
    total++;
    let best = 0;
    for (let o = -radius; o <= radius; o++) {
      const xi = Math.round(x + nx * o);
      const yi = Math.round(y + ny * o);
      if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue;
      const i = yi * W + xi;
      const proj = gx[i] * nx + gy[i] * ny;
      if (Math.abs(proj) > Math.abs(best) && proj * proj > 0.6 * (gx[i] * gx[i] + gy[i] * gy[i])) best = proj;
    }
    if (best > strength) pos++;
    else if (best < -strength) neg++;
  }
  /* A side running along the frame border can't show an edge; count it as neutral. */
  if (total < N * 0.5) return 0.6;
  return Math.max(pos, neg) / total;
}

/* The text-free image merges a packet's sheets into one shape, so the best quad can
   sit on an under-sheet edge. On the original image, move each side inward to the
   innermost strong parallel edge close by: that is the top sheet's edge (the sheets
   below stick out around it). The search is short enough not to reach the text. */
function refineToTopSheet(q, gray, ctx) {
  const fine = new cv.Mat();
  cv.GaussianBlur(gray, fine, new cv.Size(3, 3), 0);
  const fx = new cv.Mat();
  const fy = new cv.Mat();
  cv.Sobel(fine, fx, cv.CV_16S, 1, 0, 3);
  cv.Sobel(fine, fy, cv.CV_16S, 0, 1, 3);
  fine.delete();
  const fctx = { W: ctx.W, H: ctx.H, gx: fx.data16S, gy: fy.data16S };

  const cx = q.reduce((s, p) => s + p[0], 0) / 4;
  const cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const maxIn = Math.max(3, Math.round(ctx.minDim * 0.03));
  const maxOut = Math.max(2, Math.round(ctx.minDim * 0.01));
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let nx = -(b[1] - a[1]) / len;
    let ny = (b[0] - a[0]) / len;
    if ((cx - a[0]) * nx + (cy - a[1]) * ny < 0) { nx = -nx; ny = -ny; }
    const supports = [];
    for (let d = -maxOut; d <= maxIn; d++) {
      supports.push([d, sideSupport([a[0] + nx * d, a[1] + ny * d], [b[0] + nx * d, b[1] + ny * d], fctx, 0, 16)]);
    }
    const top = Math.max(...supports.map(([, s]) => s));
    let pick = 0;
    for (const [d, s] of supports) if (s >= 0.55 && s >= top * 0.6) pick = d;
    lines.push({ px: a[0] + nx * pick, py: a[1] + ny * pick, dx: (b[0] - a[0]) / len, dy: (b[1] - a[1]) / len });
  }
  fx.delete();
  fy.delete();

  const out = [];
  for (let i = 0; i < 4; i++) {
    const p = intersect(lines[(i + 3) % 4], lines[i]);
    if (!p) return q;
    out.push(p);
  }
  return out;
}

/* 0..1 for how paper-like the inside is (bright, little colour). -1 when clearly not a page. */
function paperLikeness(q, { W, H, hsv }) {
  let sumS = 0;
  let sumV = 0;
  let n = 0;
  for (let i = 1; i < 8; i++) {
    for (let j = 1; j < 8; j++) {
      const top = lerp2(q[0], q[1], i / 8);
      const bottom = lerp2(q[3], q[2], i / 8);
      const p = lerp2(top, bottom, j / 8);
      const xi = Math.round(p[0]);
      const yi = Math.round(p[1]);
      if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue;
      const k = (yi * W + xi) * 3;
      sumS += hsv[k + 1];
      sumV += hsv[k + 2];
      n++;
    }
  }
  if (!n) return 0;
  const S = sumS / n;
  const V = sumV / n;
  if (V < 60) return -1;
  return clamp01((V - 80) / 100) * clamp01((110 - S) / 70);
}

function plausible(q, area, W, H) {
  if (area < W * H * 0.1 || area > W * H * 0.995) return false;
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4];
    const b = q[i];
    const c = q[(i + 1) % 4];
    const angle = angleAt(a, b, c);
    if (angle < 45 || angle > 135) return false;
    if (Math.hypot(c[0] - b[0], c[1] - b[1]) < Math.min(W, H) * 0.15) return false;
  }
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const s = Math.sign((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]));
    if (!sign) sign = s;
    else if (s && s !== sign) return false;
  }
  return true;
}

/* ---------- geometry helpers ---------- */

function clamp01(x) { return Math.max(0, Math.min(1, x)); }
function lerp2(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }

function maxShift(a, b) {
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}

function angleAt(a, b, c) {
  const v1x = a[0] - b[0], v1y = a[1] - b[1];
  const v2x = c[0] - b[0], v2y = c[1] - b[1];
  const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1);
  return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
}

function polygonArea(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) {
    const [x1, y1] = q[i];
    const [x2, y2] = q[(i + 1) % q.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

/* Clockwise starting top-left: tl, tr, br, bl. */
function orderCorners(pts) {
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
  const cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let start = 0;
  for (let i = 1; i < 4; i++) {
    if (sorted[i][0] + sorted[i][1] < sorted[start][0] + sorted[start][1]) start = i;
  }
  return [0, 1, 2, 3].map((k) => sorted[(start + k) % 4]);
}

function fitSize(q, maxSide) {
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  const h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const s = maxSide / Math.max(w, h);
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

function warp(mat, q, [w, h]) {
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, q.flat());
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
  const M = cv.getPerspectiveTransform(from, to);
  const out = new cv.Mat();
  cv.warpPerspective(mat, out, M, new cv.Size(w, h), cv.INTER_AREA, cv.BORDER_REPLICATE);
  from.delete();
  to.delete();
  M.delete();
  return out;
}

function laplacianVariance(gray) {
  const lap = new cv.Mat();
  cv.Laplacian(gray, lap, cv.CV_64F);
  const mean = new cv.Mat();
  const std = new cv.Mat();
  cv.meanStdDev(lap, mean, std);
  const v = std.doubleAt(0, 0) ** 2;
  lap.delete();
  mean.delete();
  std.delete();
  return v;
}

/* Small grayscale thumbnail of the page, used to tell whether the page under the
   camera changed. It is area-averaged down to a coarse grid so individual text lines
   blur away (they would alias as the phone shakes) and only the layout remains:
   paragraphs, gaps, drawings, line lengths. */
function signature(gray, q) {
  const page = warp(gray, q, [SIG_W * 4, SIG_H * 4]);
  const small = new cv.Mat();
  cv.resize(page, small, new cv.Size(SIG_W, SIG_H), 0, 0, cv.INTER_AREA);
  cv.GaussianBlur(small, small, new cv.Size(3, 3), 0);
  const sig = new Uint8Array(small.data);
  small.delete();
  page.delete();
  return sig;
}
