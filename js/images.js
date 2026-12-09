/* iOS Safari refuses canvases above about 16.7 million pixels. */
export const MAX_CANVAS_PIXELS = 16_000_000;

export function scaledSize(width, height, maxSide) {
  const s = Math.min(1, maxSide / Math.max(width, height));
  return [Math.max(1, Math.round(width * s)), Math.max(1, Math.round(height * s))];
}

export function makeCanvas(width, height) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

/* Frees the canvas backing store right away. iOS Safari has a low total canvas memory cap. */
export function releaseCanvas(c) {
  c.width = 0;
  c.height = 0;
}

export function imageDataFrom(source, srcWidth, srcHeight, maxSide) {
  const [w, h] = scaledSize(srcWidth, srcHeight, maxSide);
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);
  releaseCanvas(c);
  return data;
}

/* Decodes with an <img>, which applies EXIF rotation in every current browser. */
export async function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function canvasToBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), type, quality);
  });
}

export async function imageDataToBlob({ data, width, height }, type = 'image/jpeg', quality = 0.85) {
  const c = makeCanvas(width, height);
  c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  const blob = await canvasToBlob(c, type, quality);
  releaseCanvas(c);
  return blob;
}

/* Full-size lossless PNG plus a small JPEG thumbnail, from one canvas. */
export async function encodePage({ data, width, height }, thumbSize) {
  const c = makeCanvas(width, height);
  c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return encodeCanvas(c, thumbSize);
}

/* Encodes and then frees the canvas. */
export async function encodeCanvas(c, thumbSize) {
  const png = await canvasToBlob(c, 'image/png');
  const [tw, th] = scaledSize(c.width, c.height, thumbSize);
  const t = makeCanvas(tw, th);
  const tctx = t.getContext('2d');
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(c, 0, 0, tw, th);
  const width = c.width;
  const height = c.height;
  releaseCanvas(c);
  const thumb = await canvasToBlob(t, 'image/jpeg', 0.85);
  releaseCanvas(t);
  return { png, thumb, width, height };
}

/* A quarter turn of an image blob: dir 1 = clockwise, -1 = counter-clockwise. */
export async function rotateQuarter(blob, dir, thumbSize) {
  const img = await loadImage(blob);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const c = makeCanvas(h, w);
  const ctx = c.getContext('2d');
  ctx.translate(h / 2, w / 2);
  ctx.rotate((dir * Math.PI) / 2);
  ctx.drawImage(img, -w / 2, -h / 2);
  return encodeCanvas(c, thumbSize);
}
