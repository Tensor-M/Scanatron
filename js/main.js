import { Camera, CameraError } from './camera.js';
import { Detector } from './detector.js';
import { makeZip } from './zip.js';
import { PageViewer } from './viewer.js';
import { enableReorder } from './reorder.js';
import { AutoCapture } from './autocapture.js';
import { pages, newId, requestPersistence } from './store.js';
import { imageDataFrom, loadImage, encodePage, rotateQuarter, scaledSize, MAX_CANVAS_PIXELS } from './images.js';

const $ = (id) => document.getElementById(id);
const els = {
  viewer: $('viewer'), video: $('video'), overlay: $('overlay'), flash: $('flash'),
  hint: $('hint'), debug: $('debug'), shutter: $('shutter'), ring: $('ring'),
  autoBtn: $('autoBtn'), torchBtn: $('torchBtn'), switchBtn: $('switchBtn'),
  trayBtn: $('trayBtn'), lastThumb: $('lastThumb'), count: $('count'), importBtn: $('importBtn'),
  start: $('start'), startBtn: $('startBtn'), startImportBtn: $('startImportBtn'), startPagesBtn: $('startPagesBtn'), startError: $('startError'),
  tray: $('tray'), trayClose: $('trayClose'), trayCount: $('trayCount'), trayEmpty: $('trayEmpty'),
  blurPrompt: $('blurPrompt'), blurText: $('blurText'), blurThumb: $('blurThumb'), blurRetake: $('blurRetake'), blurKeep: $('blurKeep'),
  pageView: $('pageView'), installBtn: $('installBtn'), iosInstall: $('iosInstall'), trayTip: $('trayTip'),
  exportBar: $('exportBar'), shareBtn: $('shareBtn'), zipBtn: $('zipBtn'),
  pageList: $('pageList'), clearBtn: $('clearBtn'), dropzone: $('dropzone'), toast: $('toast'), fileInput: $('fileInput'),
};

const LIVE_SIZE = 480;
const STILL_SIZE = 1200;
const THUMB_SIZE = 400;
const RING_LENGTH = 226.2;
const DEBUG = new URLSearchParams(location.search).has('debug');

const camera = new Camera(els.video);
const detector = new Detector();
const auto = new AutoCapture();

const state = {
  detectorReady: false,
  cameraWanted: false,
  autoMode: localStorage.getItem('scanatron.auto') !== 'off',
  inflight: false,
  capturing: false,
  last: null,
  decision: { state: 'searching', progress: 0 },
  shown: null,
  shownAlpha: 0,
  pages: [],
  pendingCount: 0,
  thumbUrls: new Map(),
  retakeOrder: null,
  fps: 0,
};

detector.ready
  .then(() => { state.detectorReady = true; })
  .catch((err) => toast('The scanner failed to load: ' + err.message, 8000));

/* ---------- camera ---------- */

async function startCamera(deviceId) {
  els.startError.hidden = true;
  state.cameraWanted = true;
  try {
    const settings = await camera.start(deviceId);
    els.start.hidden = true;
    els.shutter.disabled = false;
    els.torchBtn.hidden = !camera.torchSupported;
    els.torchBtn.setAttribute('aria-pressed', 'false');
    camera.track.addEventListener('ended', onTrackEnded);
    const cams = await camera.listCameras();
    els.switchBtn.hidden = cams.length < 2;
    auto.reset();
    if (DEBUG) console.log('camera settings', settings);
  } catch (err) {
    state.cameraWanted = false;
    els.start.hidden = false;
    els.startError.textContent = err instanceof CameraError ? err.message : 'The camera could not start: ' + err.message;
    els.startError.hidden = false;
  }
}

function onTrackEnded() {
  if (document.visibilityState === 'visible') {
    els.start.hidden = false;
    els.startBtn.textContent = 'Resume camera';
  }
}

async function switchCamera() {
  const cams = await camera.listCameras();
  if (cams.length < 2) return;
  const i = cams.findIndex((c) => c.deviceId === camera.deviceId);
  await startCamera(cams[(i + 1) % cams.length].deviceId);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.cameraWanted && !camera.active) {
    startCamera(camera.deviceId || undefined);
  }
});

/* ---------- live detection loop ---------- */

function frame(now) {
  requestAnimationFrame(frame);
  if (camera.active && state.detectorReady && !state.inflight && !state.capturing && els.video.readyState >= 2 && camera.width) {
    state.inflight = true;
    const started = performance.now();
    const img = grabLiveFrame();
    detector.detect(img).then((r) => {
      state.fps = 1000 / Math.max(1, performance.now() - started);
      onLiveResult(r);
    }).catch((err) => console.warn(err)).finally(() => { state.inflight = false; });
  }
  draw(now);
}

const liveCanvas = document.createElement('canvas');
const liveCtx = liveCanvas.getContext('2d', { willReadFrequently: true });
function grabLiveFrame() {
  const [w, h] = scaledSize(camera.width, camera.height, LIVE_SIZE);
  if (liveCanvas.width !== w || liveCanvas.height !== h) { liveCanvas.width = w; liveCanvas.height = h; }
  liveCtx.drawImage(els.video, 0, 0, w, h);
  return liveCtx.getImageData(0, 0, w, h);
}

function onLiveResult(r) {
  state.last = r;
  state.decision = auto.update(r);
  if (state.autoMode && state.decision.shouldCapture) capture('auto');
  updateHint();
  if (DEBUG) {
    els.debug.hidden = false;
    els.debug.textContent = `${camera.width}x${camera.height}  ${state.fps.toFixed(0)} fps\n` +
      `sharp ${r.sharpness.toFixed(0)}  light ${r.brightness.toFixed(0)}\n` +
      `score ${(r.score || 0).toFixed(2)} of ${r.candidates}  ${state.decision.state}`;
  }
}

function updateHint() {
  let text = '';
  const r = state.last;
  if (!state.detectorReady) text = 'Loading scanner…';
  else if (r && r.brightness < 45) text = camera.torchSupported ? "It's dark. Try the flashlight." : "It's dark. Find more light.";
  else switch (state.decision.state) {
    case 'searching': text = 'Point the camera at a page'; break;
    case 'moving': text = 'Hold steady'; break;
    case 'holding': text = state.autoMode ? 'Hold still…' : 'Tap the button to scan'; break;
    case 'same-page': text = 'Got it. Turn to the next page'; break;
    case 'cooldown': text = 'Got it'; break;
  }
  if (els.hint.textContent !== text) els.hint.textContent = text;
}

/* ---------- overlay ---------- */

function draw() {
  const c = els.overlay;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr);
  const h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  const progress = state.autoMode && state.decision.state === 'holding' ? state.decision.progress : 0;
  els.ring.style.strokeDashoffset = String(RING_LENGTH * (1 - progress));

  const target = camera.active ? state.decision.quad : null;
  if (target) {
    state.shown = state.shown ? state.shown.map((p, i) => [lerp(p[0], target[i][0], 0.45), lerp(p[1], target[i][1], 0.45)]) : target;
    state.shownAlpha = Math.min(1, state.shownAlpha + 0.2);
  } else {
    state.shownAlpha = Math.max(0, state.shownAlpha - 0.1);
  }
  if (!state.shown || state.shownAlpha <= 0 || !camera.width) return;

  const vw = camera.width;
  const vh = camera.height;
  const s = Math.min(w / vw, h / vh);
  const ox = (w - vw * s) / 2;
  const oy = (h - vh * s) / 2;
  const pts = state.shown.map(([x, y]) => [ox + x * vw * s, oy + y * vh * s]);

  const d = state.decision.state;
  const color = d === 'same-page' || d === 'cooldown' ? '60, 207, 142' : d === 'holding' ? '79, 157, 255' : '255, 255, 255';
  ctx.globalAlpha = state.shownAlpha;
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = `rgba(${color}, 0.18)`;
  ctx.fill();
  ctx.lineWidth = 3 * dpr;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = `rgb(${color})`;
  ctx.stroke();
  ctx.globalAlpha = 1;
}

const lerp = (a, b, t) => a + (b - a) * t;

/* ---------- capture & processing ---------- */

async function capture(source) {
  if (state.capturing || !camera.active) return;
  state.capturing = true;
  const live = { quad: state.decision.quad, sig: state.last?.sig };
  const liveAspect = camera.width / camera.height;
  flash();
  try {
    const shot = await camera.capture();
    auto.markCaptured(live?.sig);
    enqueue(() => processImage(shot.blob, source, live, liveAspect));
  } catch (err) {
    toast('Could not take the photo: ' + err.message);
  } finally {
    state.capturing = false;
  }
}

function flash() {
  els.flash.classList.remove('on');
  void els.flash.offsetWidth;
  els.flash.classList.add('on');
  if (navigator.vibrate) navigator.vibrate(30);
}

let queue = Promise.resolve();
function enqueue(job, showPlaceholder = true) {
  const n = showPlaceholder ? 1 : 0;
  state.pendingCount += n;
  renderTray();
  queue = queue.then(job).catch((err) => toast(err.message)).finally(() => {
    state.pendingCount -= n;
    renderTray();
  });
  return queue;
}

async function processImage(blob, source, live, liveAspect) {
  const img = await loadImage(blob);
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const sameFraming = live?.quad && Math.abs(width / height - liveAspect) < 0.02;
  const hint = sameFraming ? live.quad : undefined;
  const r = await detector.detect(imageDataFrom(img, width, height, STILL_SIZE), { hint });
  const order = state.retakeOrder ?? Date.now() + Math.random();
  state.retakeOrder = null;
  const page = {
    id: newId(),
    order,
    createdAt: Date.now(),
    source,
    original: blob,
    width,
    height,
    quad: r.quad || hint || null,
  };
  await cleanPage(page, img);
  await pages.add(page);
  state.pages.push(page);
  state.pages.sort((a, b) => a.order - b.order);
  if (page.blurry) askAboutBlur(page);
}

/* Crop, flatten lighting and shadows, and sharpen at full resolution (capped at what
   a canvas can hold on iOS). Stores the result as a PNG plus a small thumbnail. */
async function cleanPage(page, img) {
  img = img || await loadImage(page.original);
  const s = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (page.width * page.height)));
  const full = imageDataFrom(img, page.width, page.height, Math.round(Math.max(page.width, page.height) * s));
  const r = await detector.clean(full, page.quad);
  const { png, thumb } = await encodePage(r.image, THUMB_SIZE);
  Object.assign(page, {
    cleaned: png,
    cleanWidth: r.image.width,
    cleanHeight: r.image.height,
    thumb,
    blur: r.blur,
    blurry: r.blurry && !page.keptBlurry,
  });
}

/* Pages saved before cleanup existed get cleaned once, in the background. */
function cleanOldPages() {
  for (const page of state.pages) {
    if (page.cleaned) continue;
    enqueue(async () => {
      await cleanPage(page);
      await pages.put(page);
      dropThumbUrl(page.id);
    }, false);
  }
}

/* ---------- blurry shots ---------- */

const blurQueue = [];

function askAboutBlur(page) {
  blurQueue.push(page.id);
  showBlurPrompt();
}

function showBlurPrompt() {
  const id = blurQueue[0];
  const page = state.pages.find((p) => p.id === id);
  if (!id || !page) {
    if (id) { blurQueue.shift(); showBlurPrompt(); return; }
    els.blurPrompt.hidden = true;
    return;
  }
  const n = state.pages.indexOf(page) + 1;
  els.blurText.textContent = `Page ${n} is too blurry to fix.`;
  els.blurThumb.src = thumbUrl(page);
  els.blurPrompt.hidden = false;
}

async function resolveBlur(keep) {
  const id = blurQueue.shift();
  const page = state.pages.find((p) => p.id === id);
  if (page) {
    if (keep) {
      page.blurry = false;
      page.keptBlurry = true;
      await pages.put(page);
    } else {
      await deletePage(page.id);
      if (camera.active) toast('Deleted. Hold the page steady and it will scan again.');
    }
  }
  renderTray();
  showBlurPrompt();
}

async function importFiles(files) {
  const images = [...files].filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
  if (!images.length) return;
  if (!els.start.hidden) els.tray.classList.add('open');
  for (const file of images) {
    enqueue(() => processImage(file, 'import', null, 0).catch((err) => {
      throw new Error(`Couldn't read ${file.name || 'that image'}. ${/hei[cf]/i.test(file.type + file.name) ? 'HEIC photos only open in Safari.' : ''}`.trim());
    }));
  }
}

/* ---------- tray ---------- */

function dropThumbUrl(id) {
  const url = state.thumbUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  state.thumbUrls.delete(id);
}

function thumbUrl(page) {
  let url = state.thumbUrls.get(page.id);
  if (!url) {
    url = URL.createObjectURL(page.thumb);
    state.thumbUrls.set(page.id, url);
  }
  return url;
}

function renderTray() {
  const n = state.pages.length;
  els.count.textContent = String(n + state.pendingCount);
  els.trayCount.textContent = String(n);
  els.trayEmpty.hidden = n + state.pendingCount > 0;
  els.clearBtn.hidden = n === 0;
  els.exportBar.hidden = n === 0;
  els.trayTip.hidden = n === 0;
  els.startPagesBtn.hidden = n === 0;
  els.startPagesBtn.textContent = n === 1 ? 'View 1 scanned page' : `View ${n} scanned pages`;

  const last = state.pages[n - 1];
  els.lastThumb.hidden = !last;
  if (last) els.lastThumb.src = thumbUrl(last);

  const frag = document.createDocumentFragment();
  state.pages.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'page';
    li.dataset.id = p.id;
    const img = document.createElement('img');
    img.src = thumbUrl(p);
    img.alt = `Page ${i + 1}`;
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = String(i + 1);
    const del = document.createElement('button');
    del.className = 'del';
    del.type = 'button';
    del.setAttribute('aria-label', `Delete page ${i + 1}`);
    del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    li.append(img, num, del);
    if (p.blurry) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'Blurry';
      li.append(badge);
    }
    frag.append(li);
  });
  for (let i = 0; i < state.pendingCount; i++) {
    const li = document.createElement('li');
    li.className = 'page processing';
    frag.append(li);
  }
  els.pageList.replaceChildren(frag);
}

async function deletePage(id) {
  await pages.remove(id);
  state.pages = state.pages.filter((p) => p.id !== id);
  dropThumbUrl(id);
  auto.forgetLastPage();
  renderTray();
}

let clearTimer = 0;
async function clearAll() {
  if (!els.clearBtn.classList.contains('confirm')) {
    els.clearBtn.classList.add('confirm');
    els.clearBtn.textContent = 'Tap again to clear';
    clearTimer = setTimeout(resetClearBtn, 3000);
    return;
  }
  resetClearBtn();
  await pages.clear();
  for (const url of state.thumbUrls.values()) URL.revokeObjectURL(url);
  state.thumbUrls.clear();
  state.pages = [];
  auto.forgetLastPage();
  renderTray();
}

function resetClearBtn() {
  clearTimeout(clearTimer);
  els.clearBtn.classList.remove('confirm');
  els.clearBtn.textContent = 'Clear all';
}

/* ---------- page actions ---------- */

async function rotatePage(page, dir) {
  const r = await rotateQuarter(page.cleaned, dir, THUMB_SIZE);
  Object.assign(page, { cleaned: r.png, thumb: r.thumb, cleanWidth: r.width, cleanHeight: r.height, rotation: ((page.rotation || 0) + dir + 4) % 4 });
  await pages.put(page);
  dropThumbUrl(page.id);
  renderTray();
}

/* Removes the page and puts the next shot in its place. */
async function retakePage(page) {
  const n = state.pages.indexOf(page) + 1;
  state.retakeOrder = page.order;
  await deletePage(page.id);
  els.tray.classList.remove('open');
  if (!camera.active) await startCamera(camera.deviceId || undefined);
  toast(`Retaking page ${n}. Point the camera at it.`);
}

async function applyOrder(ids) {
  const byId = new Map(state.pages.map((p) => [p.id, p]));
  state.pages = ids.map((id) => byId.get(id)).filter(Boolean);
  for (const [i, p] of state.pages.entries()) {
    if (p.order !== i) { p.order = i; await pages.put(p); }
  }
  renderTray();
}

/* ---------- export ---------- */

function exportFiles() {
  const pending = state.pages.filter((p) => !p.cleaned).length + state.pendingCount;
  if (pending) {
    toast(`Still cleaning ${pending} page${pending === 1 ? '' : 's'}. Try again in a moment.`);
    return null;
  }
  const width = String(state.pages.length).length < 2 ? 2 : String(state.pages.length).length;
  return state.pages.map((p, i) => new File([p.cleaned], `page-${String(i + 1).padStart(width, '0')}.png`, { type: 'image/png' }));
}

function canShareFiles() {
  try {
    return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.png', { type: 'image/png' })] }));
  } catch (_) {
    return false;
  }
}

/* The share sheet is how iOS saves images to Photos or Files. It has to be opened
   straight from the tap, so the files are built synchronously from what's in memory. */
async function sharePages() {
  const files = exportFiles();
  if (!files) return;
  try {
    await navigator.share({ files, title: 'Scanned pages' });
  } catch (err) {
    if (err.name !== 'AbortError') toast('Sharing failed: ' + err.message + '. Try Download ZIP.');
  }
}

async function downloadZip() {
  const files = exportFiles();
  if (!files) return;
  els.zipBtn.disabled = true;
  els.zipBtn.textContent = 'Preparing…';
  try {
    const zip = await makeZip(files.map((f) => ({ name: f.name, blob: f })));
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const url = URL.createObjectURL(zip);
    const a = document.createElement('a');
    a.href = url;
    a.download = `scanatron-${stamp}.zip`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    toast('Could not make the ZIP: ' + err.message);
  } finally {
    els.zipBtn.disabled = false;
    els.zipBtn.textContent = 'Download ZIP';
  }
}

/* ---------- misc UI ---------- */

let toastTimer = 0;
function toast(text, ms = 4000) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

function setAuto(on) {
  state.autoMode = on;
  localStorage.setItem('scanatron.auto', on ? 'on' : 'off');
  els.autoBtn.setAttribute('aria-pressed', String(on));
  els.autoBtn.textContent = on ? 'Auto' : 'Manual';
  updateHint();
}

function openFilePicker() {
  els.fileInput.value = '';
  els.fileInput.click();
}

function bindEvents() {
  els.startBtn.addEventListener('click', () => startCamera(camera.deviceId || undefined));
  els.startImportBtn.addEventListener('click', openFilePicker);
  els.importBtn.addEventListener('click', openFilePicker);
  els.fileInput.addEventListener('change', () => importFiles(els.fileInput.files));
  els.shutter.addEventListener('click', () => capture('manual'));
  els.autoBtn.addEventListener('click', () => setAuto(!state.autoMode));
  els.switchBtn.addEventListener('click', switchCamera);
  els.torchBtn.addEventListener('click', async () => {
    try {
      const on = await camera.setTorch(!camera.torchOn);
      els.torchBtn.setAttribute('aria-pressed', String(on));
    } catch (_) {
      toast('The flashlight is not available right now.');
    }
  });
  els.trayBtn.addEventListener('click', () => els.tray.classList.add('open'));
  els.startPagesBtn.addEventListener('click', () => els.tray.classList.add('open'));
  els.trayClose.addEventListener('click', () => els.tray.classList.remove('open'));
  els.clearBtn.addEventListener('click', clearAll);
  const viewer = new PageViewer(els.pageView, {
    getPages: () => state.pages,
    onRotate: rotatePage,
    onDelete: (p) => deletePage(p.id),
    onRetake: retakePage,
  });
  enableReorder(els.pageList, { onTap: (id) => viewer.open(id), onReorder: applyOrder });
  els.shareBtn.hidden = !canShareFiles();
  els.shareBtn.addEventListener('click', sharePages);
  els.zipBtn.addEventListener('click', downloadZip);
  els.blurRetake.addEventListener('click', () => resolveBlur(false));
  els.blurKeep.addEventListener('click', () => resolveBlur(true));
  els.pageList.addEventListener('click', (e) => {
    const del = e.target.closest('.del');
    if (del) deletePage(del.closest('.page').dataset.id);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.code === 'Space' || e.code === 'Enter') && e.target === document.body && camera.active) {
      e.preventDefault();
      capture('manual');
    }
  });

  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) importFiles(files);
  });

  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    els.dropzone.hidden = false;
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) els.dropzone.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.dropzone.hidden = true;
    importFiles(e.dataTransfer.files);
  });
}

function setUpInstall() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Offline support unavailable', err));
  }
  if (standalone) return;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  els.iosInstall.hidden = !ios;
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    els.installBtn.hidden = false;
  });
  els.installBtn.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => {});
    deferred = null;
    els.installBtn.hidden = true;
  });
}

async function init() {
  bindEvents();
  setAuto(state.autoMode);
  requestPersistence();
  try {
    state.pages = await pages.all();
  } catch (err) {
    toast('Saved pages could not be loaded: ' + err.message);
  }
  renderTray();
  for (const p of state.pages) if (p.blurry) askAboutBlur(p);
  cleanOldPages();
  if (!Camera.supported()) {
    els.startBtn.hidden = true;
    els.startError.textContent = window.isSecureContext
      ? 'This browser has no camera access. You can still import photos.'
      : 'The camera only works over HTTPS. You can still import photos.';
    els.startError.hidden = false;
  }
  setUpInstall();
  if (DEBUG) window.scanatron = { camera, detector, auto, state, pages };
  requestAnimationFrame(frame);
}

init();
