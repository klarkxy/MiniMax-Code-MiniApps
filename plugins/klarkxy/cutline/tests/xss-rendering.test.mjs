// @ts-check
// Browser regression test for client-side HTML escaping in Inspector, Mixer,
// Timeline track headers, and Batch Export list.
//
// Verifies that malicious strings in clip text, font names, color values,
// clip/media IDs, historical/non-standard track IDs, and saved delivery preset
// labels never execute scripts or inject DOM elements, while preserving raw
// project data and non-/^[VA]\d+$/ historical tracks losslessly.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cutline-xss-test-'));
process.env.FABLECUT_TEST_ROOT = TMP_ROOT;
process.once('exit', () => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { }
});

const { startApp } = await import('./helpers.mjs');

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

const PAYLOADS = {
  text: '</textarea><img class="xss-probe" src=x onerror="window.__xss=\'text\'">',
  font: '</option></select><img class="xss-probe" src=x onerror="window.__xss=\'font\'">',
  gfont: '</option></select><img class="xss-probe" src=x onerror="window.__xss=\'gfont\'">',
  color: '"><img class="xss-probe" src=x onerror="window.__xss=\'color\'">',
  color2: '"><img class="xss-probe" src=x onerror="window.__xss=\'color2\'">',
  strokeColor: '"><img class="xss-probe" src=x onerror="window.__xss=\'stroke\'">',
  bgColor: '"><img class="xss-probe" src=x onerror="window.__xss=\'bg\'">',
  glowColor: '"><img class="xss-probe" src=x onerror="window.__xss=\'glow\'">',
  chromaKey: '"><img class="xss-probe" src=x onerror="window.__xss=\'chroma\'">',
  compBg: '"><img class="xss-probe" src=x onerror="window.__xss=\'compbg\'">',
  shapeFill: '"><img class="xss-probe" src=x onerror="window.__xss=\'shape\'">',
  mediaId: 'm_1"><img class="xss-probe" src=x onerror="window.__xss=\'mid\'">',
  clipId: 'c_vid"><img class="xss-probe" src=x onerror="window.__xss=\'cid\'">',
  vTrackMal: 'V_legacy"><img class="xss-probe" src=x onerror="window.__xss=\'vtrack\'">',
  vTrackHist: 'BG_custom',
  aTrackMal: 'A_vo"><img class="xss-probe" src=x onerror="window.__xss=\'atrack\'">',
  aTrackHist: 'DIALOG_legacy',
  presetLabel: '"><img class="xss-probe" src=x onerror="window.__xss=9">',
};

test(
  'inspector, mixer, timeline and batch export escape malicious payloads while preserving raw data and historical tracks',
  { skip: !executablePath || !hasPuppeteer ? 'no Chromium-based browser on this machine' : false },
  async (t) => {
    const app = await startApp();
    t.after(async () => {
      await app.dispose();
      try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { }
    });

    // Seed a saved delivery preset with a malicious label.
    const deliveryDir = path.join(app.dataDir, 'library', 'delivery');
    fs.mkdirSync(deliveryDir, { recursive: true });
    fs.writeFileSync(
      path.join(deliveryDir, 'xss-preset.json'),
      JSON.stringify({
        id: 'xss-preset',
        label: PAYLOADS.presetLabel,
        width: 1280,
        height: 720,
      }, null, 2),
    );

    // Seed a project exercising every dynamic interpolation site + historical non-/^[VA]\d+$/ tracks.
    const seededProject = {
      name: 'XSS Regression Project',
      width: 1280,
      height: 720,
      fps: 30,
      revision: 1,
      tracks: [
        { id: PAYLOADS.vTrackMal, kind: 'video' },
        { id: PAYLOADS.vTrackHist, kind: 'video' },
        { id: 'V1', kind: 'video' },
        { id: PAYLOADS.aTrackMal, kind: 'audio' },
        { id: PAYLOADS.aTrackHist, kind: 'audio' },
      ],
      lockedTracks: [PAYLOADS.vTrackMal],
      media: [
        { id: PAYLOADS.mediaId, name: 'photo.png', kind: 'image', src: '/media/photo.png', width: 320, height: 240 },
      ],
      comps: [
        {
          id: 'comp_1',
          name: 'Tpl Comp',
          width: 640,
          height: 360,
          duration: 3,
          background: PAYLOADS.compBg,
          template: {
            id: 'custom-tpl',
            name: 'Custom Template',
            fields: [
              { key: 'accent', label: 'Accent', type: 'color', targets: ['tc_1.props.color'] },
              { key: 'logo', label: 'Logo', type: 'media', targets: ['tc_2.mediaId'] },
            ],
          },
          clips: [
            { id: 'tc_1', kind: 'text', track: 'V1', start: 0, duration: 3, props: { text: 'hi', color: PAYLOADS.color } },
            { id: 'tc_2', kind: 'image', track: 'V2', mediaId: PAYLOADS.mediaId, start: 0, duration: 3, props: {} },
          ],
        },
      ],
      clips: [
        {
          id: 'c_text',
          kind: 'text',
          track: PAYLOADS.vTrackMal,
          start: 0,
          duration: 3,
          name: 'Title',
          props: {
            text: PAYLOADS.text,
            font: PAYLOADS.font,
            color: PAYLOADS.color,
            color2: PAYLOADS.color2,
            strokeColor: PAYLOADS.strokeColor,
            bgColor: PAYLOADS.bgColor,
            glowColor: PAYLOADS.glowColor,
            matte: 'alpha',
          },
        },
        {
          id: PAYLOADS.clipId,
          kind: 'video',
          track: PAYLOADS.vTrackHist,
          mediaId: PAYLOADS.mediaId,
          start: 0,
          duration: 3,
          name: 'Video Clip',
          props: {
            chromaKey: PAYLOADS.chromaKey,
            tracks: [{ name: 'Track 1', kind: 'point', w: 0.1, h: 0.1, samples: [[0, 0.5, 0.5, 1, 0], [1, 0.5, 0.5, 1, 0]] }],
          },
        },
        {
          id: 'c_comp',
          kind: 'comp',
          compId: 'comp_1',
          track: 'V1',
          start: 0,
          duration: 3,
          in: 0,
          name: 'Comp Clip',
          props: {},
        },
        {
          id: 'c_shape',
          kind: 'shape',
          track: 'V1',
          start: 3,
          duration: 2,
          name: 'Shape Clip',
          props: {
            shapes: [{ type: 'rect', w: 120, h: 80, fill: PAYLOADS.shapeFill, stroke: PAYLOADS.color }],
          },
        },
        {
          id: 'c_aud',
          kind: 'audio',
          track: PAYLOADS.aTrackMal,
          mediaId: PAYLOADS.mediaId,
          start: 0,
          duration: 3,
          name: 'Audio Clip',
          props: {},
        },
      ],
      outputs: [
        { id: 'o_1', on: true, preset: 'xss-preset' },
      ],
    };
    fs.writeFileSync(path.join(app.dataDir, 'project.json'), JSON.stringify(seededProject, null, 2));

    const puppeteer = require(puppeteerPath);
    const api = puppeteer.default && typeof puppeteer.default.launch === 'function' ? puppeteer.default : puppeteer;
    const browser = await api.launch({ executablePath, headless: true, pipe: true, args: ['--no-sandbox'] });
    t.after(async () => { await browser.close(); });

    const page = await browser.newPage();
    /** @type {string[]} */
    const pageErrors = [];
    page.on('pageerror', (err) => { pageErrors.push(String(err)); });

    await page.goto(`${app.base}${app.surfacePath}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
      await page.waitForFunction(
        () => document.querySelectorAll('.track-head').length >= 5 && document.querySelectorAll('.clip').length >= 5,
        { timeout: 10000 },
      );
    } catch (err) {
      const diag = await page.evaluate(() => ({
        heads: document.querySelectorAll('.track-head').length,
        clips: document.querySelectorAll('.clip').length,
        projectName: document.getElementById('projectName')?.textContent,
      }));
      throw new Error(`Editor did not load seeded project: ${JSON.stringify(diag)} pageErrors=${JSON.stringify(pageErrors)} (${err.message})`);
    }

    const assertCleanDom = async (label) => {
      const state = await page.evaluate(() => ({
        xss: /** @type {any} */ (window).__xss,
        probes: document.querySelectorAll('.xss-probe').length,
      }));
      assert.equal(state.xss, undefined, `XSS executed during ${label}: ${state.xss}`);
      assert.equal(state.probes, 0, `Injected .xss-probe node found during ${label}`);
    };

    // 1. Historical non-/^[VA]\d+$/ tracks must be preserved intact (never filtered out or pre-escaped).
    const trackIds = await page.evaluate(() =>
      [...document.querySelectorAll('.track-head')].map((el) => /** @type {HTMLElement} */ (el).dataset.track),
    );
    for (const expectedId of [PAYLOADS.vTrackMal, PAYLOADS.vTrackHist, 'V1', PAYLOADS.aTrackMal, PAYLOADS.aTrackHist]) {
      assert.ok(trackIds.includes(expectedId), `Historical track ${expectedId} must be preserved`);
    }
    await assertCleanDom('initial load');

    // Helper to click a clip on the timeline by exact dataset.id (safe against quotes in id).
    const clickClip = async (clipId) => {
      await page.evaluate((id) => {
        const el = [...document.querySelectorAll('.clip')].find((n) => /** @type {HTMLElement} */ (n).dataset.id === id);
        if (!el) throw new Error('clip element not found: ' + id);
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      }, clipId);
      await new Promise((r) => setTimeout(r, 150));
    };

    // 2. Text clip inspector: text, font, colors, matteTrack, locked track status bar, parent options.
    await clickClip('c_text');
    await page.waitForSelector('textarea[data-k="text"]', { timeout: 10000 });
    await assertCleanDom('text clip inspector');

    const textInsp = await page.evaluate(() => {
      const ta = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('textarea[data-k="text"]'));
      const fontSel = /** @type {HTMLSelectElement|null} */ (document.querySelector('select[data-k="font"]'));
      const matteSel = /** @type {HTMLSelectElement|null} */ (document.querySelector('select[data-k="matteTrack"]'));
      const colorVals = {};
      for (const k of ['color', 'color2', 'strokeColor', 'bgColor', 'glowColor']) {
        const el = /** @type {HTMLInputElement|null} */ (document.querySelector(`input[data-k="${k}"]`));
        colorVals[k] = el?.value ?? null;
      }
      return {
        text: ta?.value ?? null,
        font: fontSel?.value ?? null,
        matteOptions: matteSel ? [...matteSel.options].map((o) => o.value) : [],
        colorVals,
      };
    });
    assert.equal(textInsp.text, PAYLOADS.text, 'Raw clip text must be preserved losslessly');
    assert.equal(textInsp.font, PAYLOADS.font, 'Raw clip font must be preserved losslessly');
    assert.ok(textInsp.matteOptions.includes(PAYLOADS.vTrackHist), 'Matte track dropdown preserves historical tracks');
    assert.equal(textInsp.colorVals.color, '#ffffff');
    assert.equal(textInsp.colorVals.color2, '#ffffff');
    assert.equal(textInsp.colorVals.strokeColor, '#000000');
    assert.equal(textInsp.colorVals.bgColor, '#000000');
    assert.equal(textInsp.colorVals.glowColor, '#ffffff');

    // Also test Google font input with malicious payload (unlocking isn't needed for data-action="gfont-load").
    await page.evaluate((gfont) => {
      const inp = /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-gfont]'));
      if (inp) inp.value = gfont;
      const btn = /** @type {HTMLButtonElement|null} */ (document.querySelector('button[data-action="gfont-load"]'));
      btn?.click();
    }, PAYLOADS.gfont);
    await new Promise((r) => setTimeout(r, 150));
    await assertCleanDom('google font load');

    // Verify invalid color values were NOT mutated in stored project data (and raw text/tracks stay unescaped).
    const savedOnServer = await page.evaluate(async () => {
      const r = await fetch('/api/project');
      return r.json();
    });
    const savedTextClip = savedOnServer.clips.find((/** @type {any} */ c) => c.id === 'c_text');
    assert.equal(savedTextClip.props.text, PAYLOADS.text, 'Stored text must not be pre-escaped');
    assert.equal(savedTextClip.props.color, PAYLOADS.color, 'Invalid color must not be mutated in project data');
    assert.equal(savedTextClip.track, PAYLOADS.vTrackMal, 'Stored track id must remain intact');

    // 3. Video clip inspector: chromaKey, trackSectionHtml (select[data-tattach] with x.id), parentRowHtml.
    await clickClip(PAYLOADS.clipId);
    await page.waitForSelector('input[data-k="chromaKey"]', { timeout: 10000 });
    await page.evaluate(() => {
      const chip = /** @type {HTMLButtonElement|null} */ (document.querySelector('[data-tsel="0"]'));
      chip?.click();
    });
    await new Promise((r) => setTimeout(r, 100));
    await assertCleanDom('video clip + tracker inspector');
    const chromaVal = await page.evaluate(
      () => /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-k="chromaKey"]'))?.value,
    );
    assert.equal(chromaVal, '#00ff00');

    // 4. Comp + template clip inspector: comp.background + template color & media select (m.id).
    await clickClip('c_comp');
    await page.waitForSelector('input[data-comp-bg]', { timeout: 10000 });
    await assertCleanDom('comp + template inspector');
    const compBgVal = await page.evaluate(
      () => /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-comp-bg]'))?.value,
    );
    assert.equal(compBgVal, '#000000');

    // 5. Shape clip inspector: shapeSectionHtml color inputs.
    await clickClip('c_shape');
    await page.waitForSelector('[data-ssel="0"]', { timeout: 10000 });
    await page.evaluate(() => {
      /** @type {HTMLButtonElement|null} */ (document.querySelector('[data-ssel="0"]'))?.click();
    });
    await page.waitForSelector('input[data-scolor="fill"]', { timeout: 10000 });
    await assertCleanDom('shape inspector');
    const shapeColorVal = await page.evaluate(
      () => /** @type {HTMLInputElement|null} */ (document.querySelector('input[data-scolor="fill"]'))?.value,
    );
    assert.equal(shapeColorVal, '#ffffff');

    // 6. Audio clip inspector (auto-duck track IDs) + Mixer + Mixer FX view.
    await clickClip('c_aud');
    await page.waitForSelector('select[data-duck-under]', { timeout: 10000 });
    await assertCleanDom('audio clip inspector');
    await page.evaluate(() => {
      /** @type {HTMLButtonElement|null} */ (document.querySelector('button[data-side="mixer"]'))?.click();
    });
    await page.waitForSelector('.mix-strip', { timeout: 10000 });
    await assertCleanDom('mixer strips');
    await page.evaluate((trackId) => {
      const strip = [...document.querySelectorAll('.mix-strip')].find(
        (el) => /** @type {HTMLElement} */ (el).dataset.strip === trackId,
      );
      /** @type {HTMLButtonElement|null} */ (strip?.querySelector('.mix-fx'))?.click();
    }, PAYLOADS.aTrackMal);
    await page.waitForSelector('.mixer-fx-head', { timeout: 10000 });
    await assertCleanDom('mixer fx view');

    // 7. Batch export list (renderBatchList aria-label with malicious saved delivery preset label).
    await page.click('#btnExport');
    await page.waitForFunction(
      () => !document.getElementById('exportSetup')?.classList.contains('hidden') &&
        document.querySelectorAll('#dlvBatchList li input[data-o-on]').length > 0,
      { timeout: 15000 },
    );
    await assertCleanDom('batch export list');
    const batchAria = await page.evaluate(
      () => document.querySelector('#dlvBatchList li input[data-o-on]')?.getAttribute('aria-label') ?? '',
    );
    assert.ok(batchAria.includes(PAYLOADS.presetLabel), `Batch aria-label should preserve preset name safely: ${batchAria}`);

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);
