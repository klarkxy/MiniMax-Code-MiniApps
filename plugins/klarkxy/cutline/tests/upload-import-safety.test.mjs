// @ts-check
// Regression tests for concurrent upload atomic reservation, dotfile normalization,
// and import-url faststart preservation & post-close cleanup.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const FFMPEG_SKIP = FFMPEG_AVAILABLE ? false : 'FFmpeg is required for this media test';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cutline-upload-safety-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function cleanup() {
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.once('exit', cleanup);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeClip(file, seconds = 1) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=160x120:rate=15`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        file,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && fs.existsSync(file)) resolve(file);
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-300)}`));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const port = await freePort();
const controller = new AbortController();
const lifecycle = await start({
  pluginId: 'cutline',
  pluginRoot: PACKAGE_ROOT,
  dataDir: DATA_DIR,
  listen: { host: '127.0.0.1', port },
  signal: controller.signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
});
const BASE = `http://127.0.0.1:${port}`;

const { downloadImportUrl, filenameFrom, maybeFaststart } = require('../miniapp/node/vendor/fablecut/import-url.js');

/**
 * Send a slow streaming POST /api/upload so multiple requests overlap in-flight
 * during readBody(), exercising the atomic reservation window.
 */
function slowUpload(name, payload, delayMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${BASE}/api/upload?name=${encodeURIComponent(name)}`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream' } },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        });
      },
    );
    req.on('error', reject);
    const half = Math.max(1, Math.floor(payload.length / 2));
    req.write(payload.slice(0, half));
    setTimeout(() => {
      req.end(payload.slice(half));
    }, delayMs);
  });
}

test('concurrent same-name POST /api/upload requests reserve distinct files with zero overwrites', async () => {
  const payloads = ['payload-alpha-111', 'payload-beta-222', 'payload-gamma-333', 'payload-delta-444'];
  const results = await Promise.all(
    payloads.map((body, idx) => slowUpload('race-clip.png', body, 40 + idx * 15)),
  );

  const srcs = results.map((r) => {
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    return r.body.src;
  });

  // All 4 must receive distinct filenames.
  assert.equal(new Set(srcs).size, payloads.length, `expected distinct srcs, got ${JSON.stringify(srcs)}`);

  // Every uploaded file must retain its exact own payload.
  for (let i = 0; i < payloads.length; i++) {
    const res = await fetch(`${BASE}${srcs[i]}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), payloads[i]);
  }
});

test('aborted POST /api/upload removes its reserved placeholder', async () => {
  const mediaDir = path.join(DATA_DIR, 'media');
  await new Promise((resolve) => {
    const req = http.request(
      `${BASE}/api/upload?name=aborted-upload.png`,
      { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': '10000' } },
    );
    req.on('error', () => resolve(undefined));
    req.write('partial-bytes');
    setTimeout(() => {
      req.destroy();
      resolve(undefined);
    }, 60);
  });

  // Give the server a brief moment to observe socket close and unlink the placeholder.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && fs.existsSync(path.join(mediaDir, 'aborted-upload.png'))) {
    await sleep(25);
  }
  assert.equal(
    fs.existsSync(path.join(mediaDir, 'aborted-upload.png')),
    false,
    'aborted upload placeholder must be cleaned up',
  );
});

test('dotfile uploads are normalized and readable via GET /media/ without 403 self-lock', async () => {
  for (const [rawName, expectedName, content] of [
    ['.hidden.png', 'hidden.png', 'png-dot-content'],
    ['...multi-dot.png', 'multi-dot.png', 'multi-dot-content'],
    [' .spaced-dot.png', 'spaced-dot.png', 'spaced-dot-content'],
  ]) {
    const uploadRes = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(rawName)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: content,
    });
    assert.equal(uploadRes.status, 200, `${rawName} upload should succeed`);
    const data = await uploadRes.json();
    assert.equal(data.src, `/media/${expectedName}`);
    assert.ok(!path.basename(data.src).startsWith('.'), 'stored filename must not start with a dot');

    const readRes = await fetch(`${BASE}${data.src}`);
    assert.equal(readRes.status, 200, `GET ${data.src} must return 200, not 403`);
    assert.equal(await readRes.text(), content);
  }

  // import-url filenameFrom also strips leading dots.
  assert.equal(
    filenameFrom(new URL('https://example.com/.hidden-remote.mp4'), {}),
    'hidden-remote.mp4',
  );
});

test('import-url maybeFaststart preserves the original file when ffmpeg or rename fails', async () => {
  const dir = path.join(TEST_ROOT, 'faststart');
  fs.mkdirSync(dir, { recursive: true });

  // Case 1: invalid MP4 causes ffmpeg to fail — original file stays intact, no temp left behind.
  const corrupt = path.join(dir, 'corrupt.mp4');
  fs.writeFileSync(corrupt, 'original-corrupt-bytes');
  await maybeFaststart(corrupt);
  assert.equal(fs.readFileSync(corrupt, 'utf8'), 'original-corrupt-bytes');
  assert.deepEqual(fs.readdirSync(dir), ['corrupt.mp4']);

  // Case 2: valid MP4 where fs.renameSync throws — original file must NEVER be deleted first.
  if (FFMPEG_AVAILABLE) {
    const valid = path.join(dir, 'valid.mp4');
    await makeClip(valid, 1);
    const originalBytes = fs.readFileSync(valid);
    const origRename = fs.renameSync;
    fs.renameSync = () => {
      throw Object.assign(new Error('simulated rename failure'), { code: 'EPERM' });
    };
    try {
      await maybeFaststart(valid);
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(fs.existsSync(valid), true, 'original file must survive renameSync failure');
    assert.deepEqual(fs.readFileSync(valid), originalBytes, 'original bytes must be untouched');
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      ['corrupt.mp4', 'valid.mp4'],
      'temporary faststart output must be cleaned up',
    );
  }
});

test('import-url waits for write stream close before unlinking on size limit or abort (no Windows EBUSY leak)', async () => {
  const destDir = path.join(TEST_ROOT, 'import-cleanup');
  fs.mkdirSync(destDir, { recursive: true });

  const server = http.createServer((req, res) => {
    if (req.url === '/oversize.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      let sent = 0;
      const chunk = Buffer.alloc(16 * 1024, 0x41);
      const timer = setInterval(() => {
        if (res.destroyed || sent > 10) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        sent++;
        res.write(chunk);
      }, 10);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/slow-abort.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(4096, 0x42));
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(Buffer.alloc(4096, 0x42));
      }, 30);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const srvPort = /** @type {any} */ (server.address()).port;

  try {
    // 1. Exceeds maxBytes mid-stream -> must reject AND leave zero partial files behind.
    await assert.rejects(
      () => downloadImportUrl(`http://127.0.0.1:${srvPort}/oversize.mp4`, destDir, {
        allowLoopback: true,
        maxBytes: 20 * 1024,
      }),
      /file too large/,
    );
    assert.deepEqual(fs.readdirSync(destDir), [], 'partial file must be removed after stream closes (oversize)');

    // 2. Aborted mid-stream -> must reject AND leave zero partial files behind.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      () => downloadImportUrl(`http://127.0.0.1:${srvPort}/slow-abort.mp4`, destDir, {
        allowLoopback: true,
        signal: ac.signal,
      }),
      /aborted/,
    );
    assert.deepEqual(fs.readdirSync(destDir), [], 'partial file must be removed after stream closes (abort)');
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});

test.after(async () => {
  await lifecycle.dispose();
  cleanup();
});
