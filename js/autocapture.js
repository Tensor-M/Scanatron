import { signatureDistance } from './detector.js';

/* Decides when to take a shot: a page must be found, stay roughly in place for holdMs,
   and look different from the last page captured (so you can just keep turning pages).

   Handheld phones shake, and detection occasionally misses a frame or picks a wrong
   outline, so a few odd frames in a row are ignored instead of restarting the hold.
   The outline shown and used for the capture is the average over the hold. */
export class AutoCapture {
  constructor({
    holdMs = 550,
    cooldownMs = 900,
    moveTolerance = 0.04,
    driftTolerance = 0.06,
    graceFrames = 3,
    samePageDistance = 0.25,
    minSharpnessRatio = 0.6,
  } = {}) {
    Object.assign(this, { holdMs, cooldownMs, moveTolerance, driftTolerance, graceFrames, samePageDistance, minSharpnessRatio });
    this.reset();
  }

  reset() {
    this.anchorQuad = null;
    this.smoothQuad = null;
    this.stableSince = 0;
    this.misses = 0;
    this.peakSharpness = 0;
    this.lastCaptureAt = 0;
    this.lastSig = null;
    this.lastResult = { state: 'searching', progress: 0, shouldCapture: false, quad: null };
  }

  /* Forget the last page so the same page can be captured again. */
  forgetLastPage() {
    this.lastSig = null;
  }

  markCaptured(sig, now = performance.now()) {
    this.lastCaptureAt = now;
    if (sig) this.lastSig = sig;
    this.stableSince = now;
  }

  /* Returns { state, progress, shouldCapture, quad }.
     state: 'searching' | 'moving' | 'holding' | 'same-page' | 'cooldown' */
  update(result, now = performance.now()) {
    const quad = result && result.quad;
    const fits = quad && this.anchorQuad && maxCornerShift(quad, this.smoothQuad) <= this.moveTolerance && maxCornerShift(quad, this.anchorQuad) <= this.driftTolerance;

    if (!fits) {
      /* Ride out a few missed or odd frames while we were tracking a page. */
      if (this.anchorQuad && this.misses < this.graceFrames) {
        this.misses++;
        return { ...this.lastResult, shouldCapture: false };
      }
      this.misses = 0;
      if (!quad) {
        this.anchorQuad = null;
        this.smoothQuad = null;
        return this.remember({ state: 'searching', progress: 0, shouldCapture: false, quad: null });
      }
      this.anchorQuad = quad;
      this.smoothQuad = quad;
      this.stableSince = now;
      this.peakSharpness = result.sharpness || 0;
      return this.remember({ state: 'moving', progress: 0, shouldCapture: false, quad });
    }

    this.misses = 0;
    this.smoothQuad = blend(this.smoothQuad, quad, 0.35);
    this.peakSharpness = Math.max(this.peakSharpness, result.sharpness || 0);
    const base = { quad: this.smoothQuad };

    if (now - this.lastCaptureAt < this.cooldownMs) {
      return this.remember({ ...base, state: 'cooldown', progress: 0, shouldCapture: false });
    }

    if (this.lastSig && signatureDistance(result.sig, this.lastSig) < this.samePageDistance) {
      this.stableSince = now;
      return this.remember({ ...base, state: 'same-page', progress: 0, shouldCapture: false });
    }

    const progress = Math.min(1, (now - this.stableSince) / this.holdMs);
    const sharpEnough = (result.sharpness || 0) >= this.peakSharpness * this.minSharpnessRatio;
    return this.remember({ ...base, state: 'holding', progress, shouldCapture: progress >= 1 && sharpEnough });
  }

  remember(r) {
    this.lastResult = r;
    return r;
  }
}

export function maxCornerShift(a, b) {
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}

function blend(a, b, t) {
  return a.map((p, i) => [p[0] + (b[i][0] - p[0]) * t, p[1] + (b[i][1] - p[1]) * t]);
}
