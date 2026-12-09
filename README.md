# Scanatron

Scan paper pages with your phone or computer camera and export clean, high-quality PNGs. All processing happens on your device; nothing is uploaded.

## What works so far

- Live camera feed on iOS Safari, Android Chrome and desktop browsers, with camera switching and a flashlight button where the device supports it.
- Page-edge detection (OpenCV.js in a Web Worker) with an outline drawn over the preview. It handles stapled packets, where the sheets underneath stick out around the top page.
- Auto-capture: keep the page roughly in frame for about half a second and it takes the shot. Normal hand shake is fine. It will not take the same page twice, so you can just keep turning pages. A manual shutter (or Space/Enter on desktop) is always available.
- Import photos with the file picker, drag and drop, or paste.
- Pages are saved in the browser (IndexedDB), so a reload or an update does not lose them.
- Page tray: tap a page to view it full size, compare with the original photo, rotate, retake (the new shot takes its place) or delete. Hold and drag to reorder.
- Installable: Add to Home Screen on iOS, Install app on Android and desktop. Works offline after the first visit.

- Automatic cleanup of every page at full resolution: crop and straighten, remove shadows (including your own hand or phone shadow) and uneven lighting, white paper and dark ink, and sharpening matched to how blurry the shot is. A shot too blurry to fix asks whether to retake or keep it.
- Export: Download ZIP (one full-resolution PNG per page), or Save or share, which opens the share sheet on phones (Save to Photos or Files on iOS).

## Run locally

The camera needs HTTPS or `localhost`.

```sh
python3 -m http.server 8000
# open http://localhost:8000  (add ?debug for resolution, fps and detector stats)
```

To try it on a phone during development, use any HTTPS tunnel to that port.

## Tests

The end-to-end test runs the app in headless Chromium with a simulated camera, using generated scenes with known page corners. It needs Python with Pillow and numpy, plus Node with Playwright.

```sh
python3 tests/scenes.py stills /tmp/scenes
python3 tests/scenes.py video /tmp/cam.y4m
node tests/e2e.mjs /tmp/scenes /tmp/cam.y4m
```

## Icons

The icons in `icons/` are generated, not drawn. `tools/icons/gen_icon.py` computes the camera from the parameters at the top of the file and checks its geometry (symmetry, fillet tangency, fit). To change the icon, edit those parameters and rebuild everything:

```sh
node tools/icons/build.mjs
```

`icon.svg` is the full-detail icon. `favicon.svg` and `favicon.ico` use a simplified version that stays readable at 16 and 32 px.

## Deploy

`.github/workflows/pages.yml` publishes the site to GitHub Pages on every push to `main`. In the repo settings, set Pages to deploy from "GitHub Actions".

## Third-party

`vendor/opencv/opencv.js` is OpenCV 4.10 (Apache 2.0, see `vendor/opencv/LICENSE`).
