export class Detector {
  constructor(url = new URL('./detector.worker.js', import.meta.url)) {
    this.worker = new Worker(url);
    this.nextId = 1;
    this.calls = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.worker.addEventListener('message', (e) => {
        const m = e.data;
        if (m.type === 'ready') resolve();
        else if (m.type === 'fatal') reject(new Error(m.error));
        else if (m.id && this.calls.has(m.id)) {
          const { resolve: ok, reject: fail } = this.calls.get(m.id);
          this.calls.delete(m.id);
          if (m.ok) ok(m.result);
          else fail(new Error(m.error));
        }
      });
      this.worker.addEventListener('error', (e) => reject(new Error(e.message || 'Scanner failed to load')));
    });
  }

  detect(imageData, opts = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ id, type: 'detect', image: imageData, opts }, [imageData.data.buffer]);
    });
  }

  /* Full cleanup of one page at full resolution. imageData's buffer is transferred. */
  clean(imageData, quad, opts = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ id, type: 'clean', image: imageData, quad, opts }, [imageData.data.buffer]);
    });
  }
}

export const SIG_W = 24;
export const SIG_H = 32;

/* Compares two page signatures with brightness and contrast normalized away, allowing
   the pages to be misaligned by a cell. 0 = identical; different pages
   usually score above 0.5. */
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length || a.length !== SIG_W * SIG_H) return Infinity;
  const za = zscore(a);
  const zb = zscore(b);
  let best = Infinity;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let sum = 0;
      let n = 0;
      for (let y = 1; y < SIG_H - 1; y++) {
        const ra = y * SIG_W;
        const rb = (y + dy) * SIG_W + dx;
        for (let x = 1; x < SIG_W - 1; x++) {
          sum += Math.abs(za[ra + x] - zb[rb + x]);
          n++;
        }
      }
      best = Math.min(best, sum / n);
    }
  }
  return best;
}

function zscore(v) {
  let mean = 0;
  for (const x of v) mean += x;
  mean /= v.length;
  let variance = 0;
  for (const x of v) variance += (x - mean) ** 2;
  const sd = Math.sqrt(variance / v.length) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] - mean) / sd;
  return out;
}
