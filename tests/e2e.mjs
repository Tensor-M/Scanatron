/* End-to-end check in headless Chromium with a fake camera.
   Usage:
     python3 tests/scenes.py stills /tmp/scenes
     python3 tests/scenes.py video /tmp/cam.y4m
     node tests/e2e.mjs /tmp/scenes /tmp/cam.y4m [screenshotDir]
*/
import { createServer } from 'node:http';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [scenesDir, videoPath, shotDir] = process.argv.slice(2);
const root = resolve(new URL('..', import.meta.url).pathname);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const body = await readFile(join(root, p));
    res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/?debug`;

const shift = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures++; };

async function launch(extraArgs = []) {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...extraArgs] });
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 }, permissions: ['camera'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url);
  await page.waitForFunction(() => window.scanatron);
  await page.evaluate(() => window.scanatron.pages.clear());
  await page.reload();
  await page.waitForFunction(() => window.scanatron);
  return { browser, page, errors };
}

const storedQuads = (page) => page.evaluate(async () => (await window.scanatron.pages.all()).map((p) => ({ quad: p.quad, w: p.width, h: p.height, source: p.source })));

/* 1. Import photos and compare detected corners with the truth. */
if (scenesDir) {
  const truth = JSON.parse(await readFile(join(scenesDir, 'truth.json'), 'utf8'));
  const names = (await readdir(scenesDir)).filter((n) => n.endsWith('.png')).sort();
  const { browser, page, errors } = await launch();
  const t0 = Date.now();
  await page.setInputFiles('#fileInput', names.map((n) => join(scenesDir, n)));
  await page.waitForFunction((n) => window.scanatron.state.pages.length === n, names.length, { timeout: 120000 });
  console.log(`imported ${names.length} photos in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const stored = await storedQuads(page);
  let good = 0;
  stored.forEach((s, i) => {
    const t = truth[names[i]];
    const err = s.quad ? shift(s.quad, t.quad) : Infinity;
    if (err < 0.02) good++;
    console.log(`  ${names[i]} (${t.background}) corner error ${err === Infinity ? 'not found' : (err * 100).toFixed(2) + '%'}`);
  });
  check(good >= Math.ceil(names.length * 0.9), `import: ${good}/${names.length} pages located within 2%`);

  const cleaned = await page.evaluate(async () => (await window.scanatron.pages.all()).map((p) => ({
    ok: p.cleaned instanceof Blob && p.cleaned.type === 'image/png' && p.cleaned.size > 0,
    blurry: p.blurry, blur: p.blur, w: p.cleanWidth, h: p.cleanHeight,
  })));
  cleaned.forEach((c, i) => { if (!(c.ok && c.w > 400 && c.h > 400) || c.blurry) console.log('  ', names[i], JSON.stringify(c)); });
  check(cleaned.every((c) => c.ok && c.w > 400 && c.h > 400), 'cleanup: every page has a full-size cleaned PNG');
  const flagged = cleaned.filter((c) => c.blurry).length;
  console.log(`  estimated blur ${Math.min(...cleaned.map((c) => c.blur)).toFixed(2)} to ${Math.max(...cleaned.map((c) => c.blur)).toFixed(2)} px`);
  check(flagged === 0, `cleanup: no sharp page flagged as blurry (${flagged} flagged)`);

  await page.setInputFiles('#fileInput', join(scenesDir, 'extra', 'too-blurry.png'));
  await page.waitForFunction((n) => window.scanatron.state.pages.length === n, names.length + 1, { timeout: 60000 });
  const prompt = await page.evaluate(() => ({ shown: !document.getElementById('blurPrompt').hidden, text: document.getElementById('blurText').textContent }));
  check(prompt.shown, `cleanup: a very blurry shot asks to retake ("${prompt.text}")`);
  if (shotDir) await page.screenshot({ path: join(shotDir, 'blur-prompt.png') });
  await page.click('#blurRetake');
  await page.waitForFunction((n) => window.scanatron.state.pages.length === n, names.length, { timeout: 10000 });
  check(true, 'cleanup: retake removes the blurry page');

  /* Export: one full-size PNG per page, in order, inside a valid ZIP. */
  if (!(await page.isVisible('#zipBtn'))) await page.click('#trayBtn');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#zipBtn')]);
  const zipPath = join(shotDir || '/tmp', 'export.zip');
  await download.saveAs(zipPath);
  const { execFileSync } = await import('node:child_process');
  const listing = execFileSync('python3', ['-c', `
import sys, zipfile, struct
z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
for i in z.infolist():
    d = z.read(i)
    w, h = struct.unpack('>II', d[16:24])
    print(i.filename, w, h, d[:8] == bytes([137,80,78,71,13,10,26,10]))
`, zipPath]).toString().trim().split('\n');
  const okPngs = listing.filter((l) => l.endsWith('True')).length;
  check(listing.length === names.length && okPngs === names.length && listing[0].startsWith('page-01.png'),
    `export: ZIP holds ${okPngs}/${names.length} PNG pages (first: ${listing[0]})`);

  /* Tray: tap opens the page view; rotate; drag to reorder; retake. */
  const info = () => page.evaluate(() => window.scanatron.state.pages.map((p) => ({ id: p.id, w: p.cleanWidth, h: p.cleanHeight })));
  const before = await info();
  await page.click('.page[data-id] >> nth=0');
  await page.waitForSelector('#pageView:not([hidden])');
  const title = await page.textContent('#pageView .pv-title');
  check(title === `Page 1 of ${before.length}`, `tray: tapping a page opens it ("${title}")`);
  await page.click('#pageView [data-act="right"]');
  await page.waitForFunction((w) => window.scanatron.state.pages[0].cleanHeight === w, before[0].w, { timeout: 10000 });
  const rotated = (await info())[0];
  check(rotated.w === before[0].h && rotated.h === before[0].w, `tray: rotate turns the page (${before[0].w}x${before[0].h} -> ${rotated.w}x${rotated.h})`);
  if (shotDir) await page.screenshot({ path: join(shotDir, 'page-view.png') });
  await page.click('#pageView [data-act="close"]');

  const a = await page.locator('.page[data-id] >> nth=0').boundingBox();
  const c = await page.locator('.page[data-id] >> nth=2').boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 20, a.y + a.height / 2, { steps: 3 });
  await page.mouse.move(c.x + c.width * 0.75, c.y + c.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const reordered = await info();
  const savedIds = await page.evaluate(async () => (await window.scanatron.pages.all()).map((p) => p.id));
  check(reordered[2].id === before[0].id && reordered[0].id === before[1].id && savedIds.join() === reordered.map((p) => p.id).join(),
    'tray: dragging page 1 onto page 3 moves it there and saves the order');

  await page.click('.page[data-id] >> nth=1');
  await page.click('#pageView [data-act="retake"]');
  await page.waitForFunction((n) => window.scanatron.state.pages.length === n, before.length - 1, { timeout: 10000 });
  const retake = await page.evaluate(() => window.scanatron.state.retakeOrder);
  check(retake !== null, 'tray: retake removes the page and keeps its place for the next shot');
  await page.evaluate(() => { window.scanatron.state.retakeOrder = null; });

  const sw = await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()));
  check(sw, 'install: offline service worker is registered');

  /* Pages saved by the earlier version (no cleaned image yet) get cleaned after an update. */
  await page.evaluate(async () => {
    const all = await window.scanatron.pages.all();
    const old = { ...all[0], id: 'old-version-page', order: -1 };
    for (const k of ['cleaned', 'cleanWidth', 'cleanHeight', 'blur', 'blurry']) delete old[k];
    await window.scanatron.pages.put(old);
  });
  await page.reload();
  await page.waitForFunction(() => window.scanatron?.state.pages.some((p) => p.id === 'old-version-page' && p.cleaned), null, { timeout: 60000 });
  check(true, 'upgrade: a page saved before cleanup existed is kept and cleaned');
  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(shotDir, 'tray.png') });
  }
  check(errors.length === 0, `import: no page errors ${errors.join(' | ')}`);
  await browser.close();
}

/* 2. Live camera: the page should be captured once per page, not repeatedly. */
if (videoPath) {
  const truth = JSON.parse(await readFile(videoPath + '.json', 'utf8'));
  const { browser, page, errors } = await launch([`--use-file-for-fake-video-capture=${videoPath}`]);
  await page.click('#startBtn');
  await page.waitForFunction(() => window.scanatron.state.detectorReady && window.scanatron.camera.active, null, { timeout: 30000 });
  const startedAt = Date.now();
  const timeline = [];
  let shotTaken = false;
  while (Date.now() - startedAt < 11500) {
    const s = await page.evaluate(() => ({ d: window.scanatron.state.decision.state, n: window.scanatron.state.pages.length + window.scanatron.state.pendingCount, hint: document.getElementById('hint').textContent }));
    timeline.push(`${((Date.now() - startedAt) / 1000).toFixed(1)}s ${s.d} pages=${s.n} "${s.hint}"`);
    if (shotDir && !shotTaken && s.d === 'holding') {
      await page.screenshot({ path: join(shotDir, 'live.png') });
      shotTaken = true;
    }
    await page.waitForTimeout(250);
  }
  await page.waitForFunction(() => window.scanatron.state.pendingCount === 0, null, { timeout: 20000 });
  console.log(timeline.filter((l, i) => i === 0 || l.split(' ').slice(1).join(' ') !== timeline[i - 1].split(' ').slice(1).join(' ')).join('\n'));
  const stored = await storedQuads(page);
  stored.forEach((s, i) => console.log(`  page ${i + 1}: off A ${(shift(s.quad, truth.a) * 100).toFixed(1)}%, off B ${(shift(s.quad, truth.b) * 100).toFixed(1)}%`));
  if (shotDir) {
    await page.click('#trayBtn');
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(shotDir, 'camera-tray.png') });
  }
  check(stored.length === truth.expectedPages, `camera: captured ${stored.length} pages, expected ${truth.expectedPages}`);
  if (stored[0]?.quad) check(shift(stored[0].quad, truth.a) < 0.02, `camera: page A corners within 2% (${(shift(stored[0].quad, truth.a) * 100).toFixed(2)}%)`);
  if (stored[1]?.quad) check(shift(stored[1].quad, truth.b) < 0.02, `camera: page B corners within 2% (${(shift(stored[1].quad, truth.b) * 100).toFixed(2)}%)`);
  check(errors.length === 0, `camera: no page errors ${errors.join(' | ')}`);
  await browser.close();
}

server.close();
process.exit(failures ? 1 : 0);
