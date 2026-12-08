// Builds the site icons: writes the SVGs with gen_icon.py, then renders the
// PNGs and favicon.ico in headless Chromium.
//
//   node tools/icons/build.mjs
//
// Needs python3 and Node with Playwright.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', '..', 'icons');
mkdirSync(out, { recursive: true });

const gen = (detail, file) =>
  execFileSync('python3', [join(here, 'gen_icon.py'), '--angle', '-12', '--detail', detail, '--out', join(out, file)], { stdio: 'inherit' });
gen('full', 'icon.svg');
gen('small', 'favicon.svg');

const full = readFileSync(join(out, 'icon.svg'));
const small = readFileSync(join(out, 'favicon.svg'));
const dataUrl = (svg) => `data:image/svg+xml;base64,${svg.toString('base64')}`;

// Android crops maskable icons to shapes inside a centred circle of 80% of
// the size, so that one gets the app background and a smaller camera.
const MASKABLE_BG = '#0d0f12';
const MASKABLE_SCALE = 0.68;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

async function render(svg, size, { bg = 'transparent', scale = 1 } = {}) {
  await page.setViewportSize({ width: size, height: size });
  const inner = Math.round(size * scale);
  await page.setContent(
    `<html><body style="margin:0;background:${bg};width:${size}px;height:${size}px;display:grid;place-items:center">` +
    `<img id="i" src="${dataUrl(svg)}" width="${inner}" height="${inner}"></body></html>`);
  await page.waitForFunction(() => document.getElementById('i').complete);
  return page.screenshot({ clip: { x: 0, y: 0, width: size, height: size }, omitBackground: bg === 'transparent' });
}

const pngs = {
  'apple-touch-icon.png': await render(full, 180),
  'icon-192.png': await render(full, 192),
  'icon-512.png': await render(full, 512),
  'icon-maskable-512.png': await render(full, 512, { bg: MASKABLE_BG, scale: MASKABLE_SCALE }),
};
for (const [name, buf] of Object.entries(pngs)) writeFileSync(join(out, name), buf);

// favicon.ico holding 16 and 32 px PNGs of the simplified icon.
const ico = [await render(small, 16), await render(small, 32)];
const header = Buffer.alloc(6 + 16 * ico.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(ico.length, 4);
let offset = header.length;
ico.forEach((png, n) => {
  const size = n === 0 ? 16 : 32;
  const e = 6 + 16 * n;
  header.writeUInt8(size, e);
  header.writeUInt8(size, e + 1);
  header.writeUInt8(0, e + 2);
  header.writeUInt8(0, e + 3);
  header.writeUInt16LE(1, e + 4);
  header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(png.length, e + 8);
  header.writeUInt32LE(offset, e + 12);
  offset += png.length;
});
writeFileSync(join(out, 'favicon.ico'), Buffer.concat([header, ...ico]));

await browser.close();
console.log('icons written to', out);
