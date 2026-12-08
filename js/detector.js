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
}

/* Compares two page signatures with brightness/contrast normalized away. 0 = identical. */
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  const za = zscore(a);
  const zb = zscore(b);
  let sum = 0;
  for (let i = 0; i < za.length; i++) sum += Math.abs(za[i] - zb[i]);
  return sum / za.length;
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
