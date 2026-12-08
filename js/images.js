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
