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
