/* Runs OpenCV off the main thread so the camera preview stays smooth.
   Classic worker (not a module) because opencv.js is loaded with importScripts. */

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

const SIG_W = 36;
const SIG_H = 48;

/* image: ImageData (RGBA). Returns corners normalized to 0..1, tl,tr,br,bl order. */
function detect(image, opts) {
  const src = cv.matFromImageData(image);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const W = gray.cols;
  const H = gray.rows;

  const blurred = new cv.Mat();
  cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);

  let corners = findByEdges(blurred, W, H) || findByThreshold(blurred, W, H);
  blurred.delete();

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
    const size = fitSize(box, opts.thumbSize);
    const out = warp(src, box, size);
    thumb = { data: new Uint8ClampedArray(out.data), width: out.cols, height: out.rows };
    out.delete();
  }

  src.delete();
  gray.delete();

  return {
    quad: corners ? corners.map(([x, y]) => [x / W, y / H]) : null,
    sharpness,
    brightness,
    sig,
    thumb,
    width: W,
    height: H,
  };
}

function findByEdges(blurred, W, H) {
  const edges = new cv.Mat();
  cv.Canny(blurred, edges, 40, 120);
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
  cv.dilate(edges, edges, kernel);
  kernel.delete();
  const quad = bestQuad(edges, W, H, cv.RETR_LIST);
  edges.delete();
  return quad;
}

function findByThreshold(blurred, W, H) {
  const bin = new cv.Mat();
  cv.threshold(blurred, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
  cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, kernel);
  kernel.delete();
  const quad = bestQuad(bin, W, H, cv.RETR_EXTERNAL);
  bin.delete();
  return quad;
}

function bestQuad(binary, W, H, mode) {
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  cv.findContours(binary, contours, hierarchy, mode, cv.CHAIN_APPROX_SIMPLE);
  hierarchy.delete();

  const frameArea = W * H;
  let best = null;
  let bestArea = 0;

  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    const rough = cv.contourArea(c);
    if (rough < frameArea * 0.12) { c.delete(); continue; }

    const hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    c.delete();
    const hullArea = cv.contourArea(hull);
    if (hullArea <= bestArea) { hull.delete(); continue; }

    const peri = cv.arcLength(hull, true);
    const approx = new cv.Mat();
    for (const eps of [0.015, 0.025, 0.035, 0.05]) {
      cv.approxPolyDP(hull, approx, eps * peri, true);
      if (approx.rows <= 4) break;
    }
    if (approx.rows === 4) {
      const pts = [];
      for (let k = 0; k < 4; k++) pts.push([approx.data32S[k * 2], approx.data32S[k * 2 + 1]]);
      const ordered = orderCorners(pts);
      const area = polygonArea(ordered);
      if (area > bestArea && plausible(ordered, area, W, H)) {
        best = ordered;
        bestArea = area;
      }
    }
    approx.delete();
    hull.delete();
  }
  contours.delete();
  return best;
}

function plausible(q, area, W, H) {
  if (area < W * H * 0.12 || area > W * H * 0.985) return false;
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4];
    const b = q[i];
    const c = q[(i + 1) % 4];
    const angle = angleAt(a, b, c);
    if (angle < 40 || angle > 140) return false;
    if (Math.hypot(c[0] - b[0], c[1] - b[1]) < Math.min(W, H) * 0.15) return false;
  }
  return true;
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

/* Small grayscale thumbnail of the page, used to tell whether the page under the camera changed. */
function signature(gray, q) {
  const page = warp(gray, q, [SIG_W, SIG_H]);
  const sig = new Uint8Array(page.data);
  page.delete();
  return sig;
}
