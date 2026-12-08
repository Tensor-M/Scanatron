import { makeCanvas, releaseCanvas, canvasToBlob } from './images.js';

const RESOLUTION = { width: { ideal: 3840 }, height: { ideal: 2160 } };

export class CameraError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.photoMaxPixels = 0;
    this.torchSupported = false;
    this.torchOn = false;
  }

  static supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  get active() {
    return !!this.track && this.track.readyState === 'live';
  }

  get width() { return this.video.videoWidth; }
  get height() { return this.video.videoHeight; }

  async start(deviceId) {
    if (!Camera.supported()) {
      throw new CameraError('unsupported', window.isSecureContext
        ? 'This browser has no camera access.'
        : 'The camera only works over HTTPS.');
    }
    this.stop();

    const base = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, ...RESOLUTION } });
    } catch (err) {
      if (err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError') {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: base }).catch(mapError);
      } else {
        mapError(err);
      }
    }

    this.stream = stream;
    this.track = stream.getVideoTracks()[0];
    const v = this.video;
    v.setAttribute('playsinline', '');
    v.setAttribute('autoplay', '');
    v.muted = true;
    v.srcObject = stream;
    await v.play().catch(() => {});
    if (!v.videoWidth) {
      await new Promise((resolve) => v.addEventListener('loadedmetadata', resolve, { once: true }));
    }

    const caps = typeof this.track.getCapabilities === 'function' ? this.track.getCapabilities() : {};
    this.torchSupported = !!caps.torch;
    this.torchOn = false;
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }

    this.imageCapture = null;
    this.photoMaxPixels = 0;
    if ('ImageCapture' in window) {
      try {
        this.imageCapture = new ImageCapture(this.track);
        const pc = await withTimeout(this.imageCapture.getPhotoCapabilities(), 1500);
        this.photoMaxPixels = (pc.imageWidth?.max || 0) * (pc.imageHeight?.max || 0);
      } catch (_) {
        this.imageCapture = null;
      }
    }
    return this.track.getSettings ? this.track.getSettings() : {};
  }

  stop() {
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    this.track = null;
    this.imageCapture = null;
    this.video.srcObject = null;
  }

  async listCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'videoinput');
  }

  get deviceId() {
    return this.track?.getSettings?.().deviceId || null;
  }

  async setTorch(on) {
    if (!this.torchSupported) return false;
    await this.track.applyConstraints({ advanced: [{ torch: on }] });
    this.torchOn = on;
    return on;
  }

  /* Full-resolution still. Uses the photo pipeline when it gives clearly more pixels than the video. */
  async capture() {
    const videoPixels = this.width * this.height;
    if (this.imageCapture && this.photoMaxPixels > videoPixels * 1.5) {
      try {
        const blob = await withTimeout(this.imageCapture.takePhoto(), 4000);
        return { blob, fromVideo: false };
      } catch (_) {
        /* Some devices refuse takePhoto while streaming. Fall back to the video frame. */
      }
    }
    const c = makeCanvas(this.width, this.height);
    c.getContext('2d').drawImage(this.video, 0, 0);
    const blob = await canvasToBlob(c, 'image/png');
    releaseCanvas(c);
    return { blob, fromVideo: true };
  }
}

function mapError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    throw new CameraError('denied', 'Camera permission was blocked. Allow camera access for this site in your browser settings, then try again.');
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    throw new CameraError('none', 'No camera was found on this device.');
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    throw new CameraError('busy', 'The camera is being used by another app. Close it and try again.');
  }
  throw new CameraError('unknown', (err && err.message) || 'The camera could not start.');
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}
