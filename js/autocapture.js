import { signatureDistance } from './detector.js';

/* Decides when to take a shot: a page must be found, held still for holdMs,
   and look different from the last page captured (so you can just keep turning pages). */
export class AutoCapture {
  constructor({ holdMs = 700, cooldownMs = 900, moveTolerance = 0.012, driftTolerance = 0.025, samePageDistance = 0.35 } = {}) {
    Object.assign(this, { holdMs, cooldownMs, moveTolerance, driftTolerance, samePageDistance });
    this.reset();
  }

  reset() {
    this.prevQuad = null;
    this.anchorQuad = null;
    this.stableSince = 0;
    this.peakSharpness = 0;
    this.lastCaptureAt = 0;
    this.lastSig = null;
  }

  /* Forget the last page so the same page can be captured again. */
  forgetLastPage() {
    this.lastSig = null;
  }

  markCaptured(sig, now = performance.now()) {
    this.lastCaptureAt = now;
    if (sig) this.lastSig = sig;
    this.stableSince = 0;
    this.anchorQuad = null;
  }

  /* Returns { state, progress, shouldCapture }.
     state: 'searching' | 'moving' | 'holding' | 'same-page' | 'cooldown' */
  update(result, now = performance.now()) {
    const quad = result && result.quad;
    if (!quad) {
      this.prevQuad = null;
      this.anchorQuad = null;
      this.stableSince = 0;
      return { state: 'searching', progress: 0, shouldCapture: false };
    }

    const step = this.prevQuad ? maxCornerShift(quad, this.prevQuad) : Infinity;
    const drift = this.anchorQuad ? maxCornerShift(quad, this.anchorQuad) : Infinity;
    this.prevQuad = quad;

    if (step > this.moveTolerance || drift > this.driftTolerance) {
      this.anchorQuad = quad;
      this.stableSince = now;
      this.peakSharpness = result.sharpness || 0;
      return { state: 'moving', progress: 0, shouldCapture: false };
    }

    this.peakSharpness = Math.max(this.peakSharpness, result.sharpness || 0);

    if (now - this.lastCaptureAt < this.cooldownMs) {
      return { state: 'cooldown', progress: 0, shouldCapture: false };
    }

    if (this.lastSig && signatureDistance(result.sig, this.lastSig) < this.samePageDistance) {
      return { state: 'same-page', progress: 0, shouldCapture: false };
    }

    const progress = Math.min(1, (now - this.stableSince) / this.holdMs);
    const sharpEnough = (result.sharpness || 0) >= this.peakSharpness * 0.75;
    return { state: 'holding', progress, shouldCapture: progress >= 1 && sharpEnough };
  }
}

export function maxCornerShift(a, b) {
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}
