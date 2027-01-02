// @ts-check
// Regression test for offline AI background removal (bgRemove):
// - Zero remote MediaPipe CDN <script> injection or external requests
// - Historical projects preserve raw props.bgRemove: true (no silent rewrite, no chromaKey substitution)
// - Preview shows a single unavailable notice without per-frame errors or repeated popups
// - Disabled entry for new/inactive clips; historical bgRemove: true clips can be manually unchecked
// - Unified export refusal in BOTH editor export (app.js) and standalone prepare.mjs when bgRemove is
//   active in the effective render range, and export succeeds once disabled or outside render range.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cutline-bgremove-test-'));
process.env.FABLECUT_TEST_ROOT = TMP_ROOT;
process.once('exit', () => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { }
});

const { startApp } = await import('./helpers.mjs');
const { createExportJobs } = await import('../miniapp/node/export/prepare.mjs');

/** Valid 1x1 red PNG so Chromium decodes a real image with naturalWidth > 0. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Locate a Chromium-based browser, or null when unavailable.
 * @returns {string|null}
 */
function findBrowser() {
  const vendored = path.join(PACKAGE_ROOT, 'miniapp', 'node', 'vendor', 'fablecut', 'export-jobs.js');
  if (fs.existsSync(vendored)) {
    try {
      const { findBrowser: find } = require(vendored);
      const found = find();
      if (found) return found;
    } catch { /* fall through */ }
  }
  const candidates = [];
  for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
    if (!root) continue;
    candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) ?? null;
}

const executablePath = findBrowser();
const puppeteerPath = path.join(PACKAGE_ROOT, 'miniapp', 'node', 'vendor', 'puppeteer', 'puppeteer-core.cjs');
const hasPuppeteer = fs.existsSync(puppeteerPath);

/**
 * Seed a standalone export data directory in TMP_ROOT.
 * @param {Record<string, any>} overrides
 */
function seedPrepareDir(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'prep-'));
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'media', 'portrait.png'), TINY_PNG);
  const doc = {
    name: 'BgRemove Fixture',
    width: 320,
    height: 240,
    fps: 15,
    revision: 1,
    media: [{ id: 'm_1', name: 'portrait.png', kind: 'image', src: '/media/portrait.png', width: 1, height: 1 }],
    clips: [
      { id: 'c_bg', kind: 'image', track: 'V1', mediaId: 'm_1', start: 0, duration: 2, in: 0, props: { bgRemove: true } },
      { id: 'c_ok', kind: 'image', track: 'V1', mediaId: 'm_1', start: 2, duration: 2, in: 0, props: { bgRemove: false } },
    ],
    ...overrides,
  };
  fs.writeFileSync(path.join(dataDir, 'project.json'), JSON.stringify(doc, null, 2));
  return dataDir;
}

test('client payload contains no MediaPipe CDN script loader', () => {
  const appJs = fs.readFileSync(path.join(PACKAGE_ROOT, 'miniapp', 'client', 'app.js'), 'utf8');
  assert.doesNotMatch(appJs, /cdn\.jsdelivr\.net/i);
  assert.doesNotMatch(appJs, /selfie_segmentation/i);
  assert.doesNotMatch(appJs, /function loadScript\s*\(/);
});

test('prepare.mjs rejects active bgRemove in effective render range without obsolete editor-export advice, and allows outside range or disabled', () => {
  // 1. Active in entire timeline -> rejected, wording updated.
  const dir1 = seedPrepareDir();
  const jobs1 = createExportJobs({ dataDir: dir1, pluginRoot: PACKAGE_ROOT });
  assert.throws(
    () => jobs1.prepare({ range: 'entire' }),
    (err) => {
      assert.match(String(err.message), /background removal/i);
      assert.match(String(err.message), /offline/i);
      assert.doesNotMatch(String(err.message), /fablecut_export/i, 'must not point to editor export');
      assert.doesNotMatch(String(err.message), /in the editor/i, 'must not point to editor export');
      return true;
    },
  );

  // 2. Active inside a composition overlapping render range -> rejected.
  const dirComp = seedPrepareDir({
    comps: [
      {
        id: 'comp_bg',
        name: 'Bg Comp',
        width: 320,
        height: 240,
        duration: 2,
        clips: [
          { id: 'inner_bg', kind: 'image', track: 'V1', mediaId: 'm_1', start: 0, duration: 2, props: { bgRemove: true } },
        ],
      },
    ],
    clips: [
      { id: 'c_comp', kind: 'comp', compId: 'comp_bg', track: 'V1', start: 0, duration: 2, in: 0, props: {} },
    ],
  });
  const jobsComp = createExportJobs({ dataDir: dirComp, pluginRoot: PACKAGE_ROOT });
  assert.throws(() => jobsComp.prepare({ range: 'entire' }), /inner_bg.*background removal/i);

  // 3. Outside effective IN-OUT render range -> succeeds!
  const dirRange = seedPrepareDir({ inPoint: 2, outPoint: 4 });
  const jobsRange = createExportJobs({ dataDir: dirRange, pluginRoot: PACKAGE_ROOT });
  const rangeJob = jobsRange.prepare({ range: 'in-out' });
  assert.equal(rangeJob.status, 'prepared');
  const defaultRangeJob = jobsRange.prepare({});
  assert.equal(defaultRangeJob.status, 'prepared');
  // Entire range still includes [0, 2] -> rejected.
  assert.throws(() => jobsRange.prepare({ range: 'entire' }), /background removal/i);

  // 4. Disabled clip or disabled track -> succeeds!
  const dirDisabledTrack = seedPrepareDir({ disabledTracks: ['V1'] });
  const jobsDisabledTrack = createExportJobs({ dataDir: dirDisabledTrack, pluginRoot: PACKAGE_ROOT });
  assert.equal(jobsDisabledTrack.prepare({ range: 'entire' }).status, 'prepared');

  // 5. After user disables bgRemove -> succeeds!
  const dirOff = seedPrepareDir({
    clips: [
      { id: 'c_bg', kind: 'image', track: 'V1', mediaId: 'm_1', start: 0, duration: 2, in: 0, props: { bgRemove: false } },
    ],
  });
  const jobsOff = createExportJobs({ dataDir: dirOff, pluginRoot: PACKAGE_ROOT });
  assert.equal(jobsOff.prepare({ range: 'entire' }).status, 'prepared');
});

test(
  'editor injects zero remote scripts for bgRemove, preserves historical data, refuses export until disabled, and succeeds once disabled',
  { skip: !executablePath || !hasPuppeteer ? 'no Chromium-based browser on this machine' : false },
  async (t) => {
    const app = await startApp();
    t.after(async () => {
      await app.dispose();
      try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { }
    });

    fs.mkdirSync(path.join(app.dataDir, 'media'), { recursive: true });
    fs.writeFileSync(path.join(app.dataDir, 'media', 'portrait.png'), TINY_PNG);

    const seeded = {
      name: 'Legacy BgRemove Project',
      width: 640,
      height: 360,
      fps: 15,
      revision: 1,
      media: [{ id: 'm_1', name: 'portrait.png', kind: 'image', src: '/media/portrait.png', width: 1, height: 1 }],
      clips: [
        {
          id: 'c_bg',
          kind: 'image',
          track: 'V1',
          mediaId: 'm_1',
          start: 0,
          duration: 2,
          in: 0,
          name: 'Portrait',
          props: { bgRemove: true, chromaKey: '' },
        },
        {
          id: 'c_plain',
          kind: 'image',
          track: 'V1',
          mediaId: 'm_1',
          start: 2,
          duration: 2,
          in: 0,
          name: 'Plain',
          props: { bgRemove: false, chromaKey: '' },
        },
      ],
    };
    fs.writeFileSync(path.join(app.dataDir, 'project.json'), JSON.stringify(seeded, null, 2));

    const puppeteer = require(puppeteerPath);
    const api = puppeteer.default && typeof puppeteer.default.launch === 'function' ? puppeteer.default : puppeteer;
    const browser = await api.launch({ executablePath, headless: true, pipe: true, args: ['--no-sandbox'] });
    t.after(async () => { await browser.close(); });

    const page = await browser.newPage();
    /** @type {string[]} */
    const pageErrors = [];
    /** @type {string[]} */
    const externalRequests = [];
    /** @type {number} */
    let exportBeginCount = 0;

    page.on('pageerror', (err) => { pageErrors.push(String(err)); });
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(app.base) && !url.startsWith('data:') && !url.startsWith('blob:')) {
        externalRequests.push(url);
        req.abort('blockedbyclient');
        return;
      }
      if (url.includes('/api/export/begin')) exportBeginCount += 1;
      req.continue();
    });

    await page.goto(`${app.base}${app.surfacePath}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('.clip').length >= 2, { timeout: 15000 });
    // Let several animation frames draw the bgRemove clip at t = 0.
    await new Promise((r) => setTimeout(r, 700));

    // 1. Zero external <script> tags and zero external requests (no MediaPipe CDN).
    const scriptCheck = await page.evaluate(() => {
      const scripts = [...document.querySelectorAll('script')].map((s) => s.src || '');
      return {
        externalScripts: scripts.filter((src) => /^https?:\/\//i.test(src) && !src.startsWith(location.origin)),
        toastText: document.getElementById('toast')?.textContent?.trim() ?? '',
      };
    });
    assert.deepEqual(scriptCheck.externalScripts, [], 'No external <script> should be injected');
    assert.deepEqual(
      externalRequests.filter((u) => /jsdelivr|mediapipe|selfie_segmentation/i.test(u)),
      [],
      'No MediaPipe CDN network requests should occur',
    );
    assert.ok(scriptCheck.toastText.length > 0, 'Preview should show capability-unavailable notice');

    // 2. Historical project data must be preserved (bgRemove stays true, chromaKey NOT auto-filled).
    const loadedProject = await page.evaluate(async () => (await fetch('/api/project')).json());
    const loadedBgClip = loadedProject.clips.find((/** @type {any} */ c) => c.id === 'c_bg');
    assert.equal(loadedBgClip.props.bgRemove, true, 'Historical bgRemove: true must be preserved on load');
    assert.equal(loadedBgClip.props.chromaKey || '', '', 'chromaKey must not be auto-enabled to replace bgRemove');

    // Helper to select a clip.
    const selectClip = async (id) => {
      await page.evaluate((clipId) => {
        const el = [...document.querySelectorAll('.clip')].find((n) => /** @type {HTMLElement} */ (n).dataset.id === clipId);
        if (!el) throw new Error('clip not found: ' + clipId);
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      }, id);
      await page.waitForSelector('input[data-k="bgRemove"]', { timeout: 10000 });
    };

    // 3. New / inactive clip has disabled bgRemove checkbox while chromaKey remains enabled.
    await selectClip('c_plain');
    const plainControls = await page.evaluate(() => {
      const bg = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="bgRemove"]'));
      const ck = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="chromaKey"]'));
      return { bgChecked: bg?.checked, bgDisabled: bg?.disabled, ckDisabled: ck?.disabled };
    });
    assert.equal(plainControls.bgChecked, false);
    assert.equal(plainControls.bgDisabled, true, 'bgRemove must be disabled for new/inactive clips');
    assert.equal(plainControls.ckDisabled, false, 'Offline chroma key must stay enabled');

    // 4. Editor export explicitly refuses active bgRemove in render range.
    await page.click('#btnExport');
    await page.waitForFunction(
      () => !document.getElementById('exportSetup')?.classList.contains('hidden'),
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 400));
    const exportWarn = await page.evaluate(() => ({
      warnHidden: document.getElementById('exportTrackWarn')?.classList.contains('hidden'),
      warnText: document.getElementById('exportTrackWarn')?.textContent?.trim() ?? '',
    }));
    assert.equal(exportWarn.warnHidden, false, 'Export dialog should warn about active bgRemove');
    assert.match(exportWarn.warnText, /c_bg/, 'Warning should identify the affected clip');

    await page.click('#btnStartExport');
    await new Promise((r) => setTimeout(r, 300));
    const afterRefused = await page.evaluate(() => ({
      setupHidden: document.getElementById('exportSetup')?.classList.contains('hidden'),
      overlayHidden: document.getElementById('exportOverlay')?.classList.contains('hidden'),
      toast: document.getElementById('toast')?.textContent?.trim() ?? '',
    }));
    assert.equal(afterRefused.setupHidden, false, 'Export setup should remain open on refusal');
    assert.equal(afterRefused.overlayHidden, true, 'Export overlay must not start when refused');
    assert.match(afterRefused.toast, /c_bg/, 'Refusal toast should name the affected clip');
    assert.equal(exportBeginCount, 0, 'Editor must not call /api/export/begin when bgRemove is active');

    // Close dialog, select historical bgRemove clip, and verify it can be manually unchecked.
    await page.click('#btnCancelSetup');
    await selectClip('c_bg');
    const bgControlsBefore = await page.evaluate(() => {
      const bg = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="bgRemove"]'));
      return { checked: bg?.checked, disabled: bg?.disabled };
    });
    assert.equal(bgControlsBefore.checked, true, 'Historical bgRemove clip shows checked');
    assert.equal(bgControlsBefore.disabled, false, 'Historical bgRemove clip allows manual unchecking');

    // 5. User manually disables bgRemove -> checkbox turns unchecked+disabled, chromaKey untouched, project saves, export passes!
    await page.evaluate(() => {
      const bg = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="bgRemove"]'));
      if (!bg) throw new Error('bgRemove checkbox missing');
      bg.checked = false;
      bg.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => {
      const bg = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="bgRemove"]'));
      return !!bg && !bg.checked && bg.disabled;
    }, { timeout: 10000 });

    // Wait for debounced save to persist bgRemove: false.
    let savedAfter = null;
    for (let i = 0; i < 30; i += 1) {
      savedAfter = await page.evaluate(async () => (await fetch('/api/project')).json());
      const clip = savedAfter.clips.find((/** @type {any} */ c) => c.id === 'c_bg');
      if (clip && clip.props.bgRemove === false) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const disabledClip = savedAfter.clips.find((/** @type {any} */ c) => c.id === 'c_bg');
    assert.equal(disabledClip.props.bgRemove, false, 'Manual uncheck persists bgRemove: false');
    assert.equal(disabledClip.props.chromaKey || '', '', 'Disabling bgRemove must not auto-enable chromaKey');

    // Standalone prepare.mjs now succeeds on the saved project!
    const jobs = createExportJobs({ dataDir: app.dataDir, pluginRoot: PACKAGE_ROOT });
    const prepared = jobs.prepare({ range: 'entire' });
    assert.equal(prepared.status, 'prepared', 'prepare.mjs succeeds after user disables bgRemove');

    // Editor export dialog now shows no bgRemove warning and allows starting export.
    await page.click('#btnExport');
    await page.waitForFunction(
      () => !document.getElementById('exportSetup')?.classList.contains('hidden'),
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 300));
    const warnAfter = await page.evaluate(() => ({
      warnHidden: document.getElementById('exportTrackWarn')?.classList.contains('hidden'),
      warnText: document.getElementById('exportTrackWarn')?.textContent?.trim() ?? '',
    }));
    assert.equal(warnAfter.warnHidden, true, `Unexpected export warning after disabling bgRemove: ${warnAfter.warnText}`);

    // If Fast/WebCodecs/Realtime engine is available, clicking Export closes setup and starts export (no refusal).
    await page.click('#btnStartExport');
    await page.waitForFunction(
      () => document.getElementById('exportSetup')?.classList.contains('hidden'),
      { timeout: 10000 },
    );
    // Cancel the in-progress export cleanly so dispose is instant.
    await page.evaluate(() => { document.getElementById('btnCancelExport')?.click(); });

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);
