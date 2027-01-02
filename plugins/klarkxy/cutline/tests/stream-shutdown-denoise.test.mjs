// @ts-check
// Regression tests for media Range responses, read-stream error/disconnect
// handling, proxy.js idempotent shutdown, denoise.js concurrency & error
// handling, and server.mjs concurrent dispose().
// Run under: node --unhandled-rejections=strict --test

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const FFMPEG_SKIP = FFMPEG_AVAILABLE ? false : 'FFmpeg is required for this media test';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cutline-stream-shutdown-'));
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

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

function makeVideoClip(file, seconds = 2) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=320x240:rate=30`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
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

function makeAudioClip(file, seconds = 1) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:a', 'pcm_s16le',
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

const { createProxies } = require('../miniapp/node/vendor/fablecut/proxy.js');
const { denoiseFile } = require('../miniapp/node/vendor/fablecut/denoise.js');

test('serveFile handles empty files, RFC byte ranges, invalid/multi ranges, and preserves managed security headers', async () => {
  const mediaDir = path.join(DATA_DIR, 'media');
  fs.writeFileSync(path.join(mediaDir, 'empty.mp4'), Buffer.alloc(0));
  fs.writeFileSync(path.join(mediaDir, 'ten.mp4'), '0123456789');
  fs.writeFileSync(path.join(mediaDir, 'sandboxed.html'), '<script>1</script>');

  // Empty file without Range -> 200 Content-Length: 0
  const empty200 = await fetch(`${BASE}/media/empty.mp4`);
  assert.equal(empty200.status, 200);
  assert.equal(empty200.headers.get('content-length'), '0');
  assert.equal(empty200.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await empty200.arrayBuffer()).byteLength, 0);

  // Empty file with Range -> 416 Content-Range: bytes */0
  const empty416 = await fetch(`${BASE}/media/empty.mp4`, { headers: { range: 'bytes=0-' } });
  assert.equal(empty416.status, 416);
  assert.equal(empty416.headers.get('content-range'), 'bytes */0');
  assert.equal(empty416.headers.get('x-content-type-options'), 'nosniff');
  await empty416.text();

  // Valid single range
  const single = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: 'bytes=2-5' } });
  assert.equal(single.status, 206);
  assert.equal(single.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(single.headers.get('content-length'), '4');
  assert.equal(await single.text(), '2345');

  // Open-ended range
  const openEnded = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: 'bytes=7-' } });
  assert.equal(openEnded.status, 206);
  assert.equal(openEnded.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(openEnded.headers.get('content-length'), '3');
  assert.equal(await openEnded.text(), '789');

  // Suffix range
  const suffix = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: 'bytes=-3' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(suffix.headers.get('content-length'), '3');
  assert.equal(await suffix.text(), '789');

  // Suffix > non-empty file size -> full file 206
  const bigSuffix = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: 'bytes=-500' } });
  assert.equal(bigSuffix.status, 206);
  assert.equal(bigSuffix.headers.get('content-range'), 'bytes 0-9/10');
  assert.equal(bigSuffix.headers.get('content-length'), '10');
  assert.equal(await bigSuffix.text(), '0123456789');

  // End clamped to EOF
  const clamped = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: 'bytes=8-999' } });
  assert.equal(clamped.status, 206);
  assert.equal(clamped.headers.get('content-range'), 'bytes 8-9/10');
  assert.equal(await clamped.text(), '89');

  // Reversed, out-of-bounds, invalid numbers, suffix 0, and multi-range -> 416
  for (const badRange of [
    'bytes=8-3',
    'bytes=10-12',
    'bytes=100-',
    'bytes=abc-def',
    'bytes=-0',
    'bytes=-',
    'bytes=',
    'items=0-3',
    'bytes=0-1, 3-4',
  ]) {
    const res = await fetch(`${BASE}/media/ten.mp4`, { headers: { range: badRange } });
    assert.equal(res.status, 416, `expected 416 for Range: ${badRange}`);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    await res.text();
  }

  // Managed document headers preserved across 200, 206, and 416
  for (const [hdrs, expectedStatus] of [
    [{}, 200],
    [{ range: 'bytes=0-5' }, 206],
    [{ range: 'bytes=999-1000' }, 416],
  ]) {
    const res = await fetch(`${BASE}/media/sandboxed.html`, { headers: hdrs });
    assert.equal(res.status, expectedStatus);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /sandbox/);
    await res.text();
  }
});

test('read stream errors and client disconnects do not crash the server', async () => {
  const mediaDir = path.join(DATA_DIR, 'media');
  const errTarget = path.join(mediaDir, 'stream-err.mp4');
  fs.writeFileSync(errTarget, 'stream-error-test');

  // Create a project thumbnail so we can also test /api/projects/thumb stream errors.
  const projectsRes = await fetch(`${BASE}/api/projects`);
  const { active } = await projectsRes.json();
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const putThumb = await fetch(`${BASE}/api/projects/thumb?id=${encodeURIComponent(active)}`, {
    method: 'PUT',
    body: fakeJpeg,
  });
  assert.equal(putThumb.status, 200);

  const origCreateReadStream = fs.createReadStream;
  let injectedErrors = 0;
  fs.createReadStream = function patchedCreateReadStream(filePath, options) {
    if (String(filePath).endsWith('stream-err.mp4') || String(filePath).endsWith('thumb.jpg')) {
      injectedErrors++;
      const s = new Readable({ read() {} });
      process.nextTick(() => s.destroy(Object.assign(new Error('simulated EIO'), { code: 'EIO' })));
      return /** @type {any} */ (s);
    }
    return origCreateReadStream.call(this, filePath, options);
  };

  try {
    await fetch(`${BASE}/media/stream-err.mp4`).then((r) => r.text()).catch(() => {});
    await fetch(`${BASE}/api/projects/thumb?id=${encodeURIComponent(active)}`).then((r) => r.text()).catch(() => {});
  } finally {
    fs.createReadStream = origCreateReadStream;
  }

  assert.equal(injectedErrors, 2, 'both stream error paths were exercised');

  // Client disconnect mid-response destroys the read stream cleanly.
  let streamDestroyed = false;
  fs.createReadStream = function patchedDisconnectStream(filePath, options) {
    if (String(filePath).endsWith('stream-err.mp4')) {
      const s = new Readable({
        read() {
          this.push(Buffer.alloc(1024, 0x41));
        },
        destroy(err, cb) {
          streamDestroyed = true;
          cb(err);
        },
      });
      return /** @type {any} */ (s);
    }
    return origCreateReadStream.call(this, filePath, options);
  };
  try {
    await new Promise((resolve) => {
      const req = http.get(`${BASE}/media/stream-err.mp4`, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve(undefined);
        });
      });
      req.on('error', () => resolve(undefined));
    });
    const deadline = Date.now() + 2000;
    while (!streamDestroyed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(streamDestroyed, true, 'read stream must be destroyed when client disconnects');
  } finally {
    fs.createReadStream = origCreateReadStream;
  }

  // Server remains completely healthy afterwards.
  const health = await fetch(`${BASE}/api/project`);
  assert.equal(health.status, 200);
});

test('proxy.js shutdown() clears queue, re-checks state after async probe, rejects new tasks, and is idempotent', async () => {
  const proxyDir = path.join(TEST_ROOT, 'proxies-probe');
  const srcA = path.join(TEST_ROOT, 'src-a.mp4');
  const srcB = path.join(TEST_ROOT, 'src-b.mp4');
  fs.writeFileSync(srcA, 'video-a');
  fs.writeFileSync(srcB, 'video-b');

  let releaseProbe;
  const probeEntered = new Promise((resolve) => {
    // will be resolved when probe starts
    releaseProbe = resolve;
  });
  let finishProbe;
  const probeGate = new Promise((resolve) => { finishProbe = resolve; });
  let probeCalls = 0;

  const proxies = createProxies({
    dir: proxyDir,
    resolveSrc: (s) => (s === '/media/a.mp4' ? srcA : s === '/media/b.mp4' ? srcB : null),
    probe: async () => {
      probeCalls++;
      releaseProbe();
      await probeGate;
      return { duration: 10, width: 1920, height: 1080 };
    },
    ffmpeg: 'nonexistent-should-never-spawn',
  });

  const stA = await proxies.start('/media/a.mp4', 540);
  const stB = await proxies.start('/media/b.mp4', 540);
  assert.equal(stA.state, 'running');
  assert.equal(stB.state, 'queued');

  await probeEntered;

  // Concurrent shutdown calls return the exact same Promise.
  const p1 = proxies.shutdown();
  const p2 = proxies.shutdown();
  assert.equal(p1, p2, 'shutdown() must be single-completion idempotent');

  // New tasks after shutdown are rejected.
  await assert.rejects(() => proxies.start('/media/a.mp4', 540), /shutting down/);

  // Let the in-flight probe finish — shutdown must prevent spawning or dequeuing B.
  finishProbe();
  await p1;
  assert.equal(probeCalls, 1, 'second queued task must never start probing after shutdown');
  assert.deepEqual(fs.readdirSync(proxyDir), [], 'no proxy output or .part files created');
});

test('proxy.js shutdown() terminates running child without rescheduling queued task and handles ENOENT cleanly', async () => {
  const proxyDir = path.join(TEST_ROOT, 'proxies-child');
  const srcA = path.join(TEST_ROOT, 'child-a.mp4');
  const srcB = path.join(TEST_ROOT, 'child-b.mp4');
  fs.writeFileSync(srcA, 'video-child-a');
  fs.writeFileSync(srcB, 'video-child-b');

  // Case 1: missing binary ENOENT fails cleanly and does not hang shutdown.
  const missingProxy = createProxies({
    dir: path.join(TEST_ROOT, 'proxies-missing'),
    resolveSrc: (s) => (s === '/media/a.mp4' ? srcA : null),
    probe: async () => ({ duration: 5 }),
    ffmpeg: 'definitely-nonexistent-ffmpeg-binary-cutline-test',
  });
  await missingProxy.start('/media/a.mp4', 540);
  await new Promise((r) => setTimeout(r, 150));
  const missingStatus = await missingProxy.status('/media/a.mp4');
  assert.equal(missingStatus.state, 'failed');
  await missingProxy.shutdown();

  // Case 2: active ffmpeg child killed on shutdown does not reschedule queued task 2.
  if (FFMPEG_AVAILABLE) {
    const vidA = path.join(TEST_ROOT, 'real-a.mp4');
    const vidB = path.join(TEST_ROOT, 'real-b.mp4');
    await makeVideoClip(vidA, 6);
    fs.copyFileSync(vidA, vidB);

    const events = [];
    const proxies = createProxies({
      dir: proxyDir,
      resolveSrc: (s) => (s === '/media/a.mp4' ? vidA : s === '/media/b.mp4' ? vidB : null),
      probe: async () => ({ duration: 6 }),
      broadcast: (_ev, data) => events.push(JSON.parse(data)),
    });
    await proxies.start('/media/a.mp4', 540);
    await proxies.start('/media/b.mp4', 540);

    // Wait briefly so task 1 enters running and spawns ffmpeg.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const st = await proxies.status('/media/a.mp4');
      if (st?.state === 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));

    await proxies.shutdown();

    // Task 2 must never have transitioned to running, and no .part file remains.
    assert.equal(
      events.some((e) => e.src === '/media/b.mp4' && e.status?.state === 'running'),
      false,
      'queued task 2 must NOT be rescheduled when task 1 exits during shutdown',
    );
    const leftoverParts = fs.readdirSync(proxyDir).filter((f) => f.endsWith('.part'));
    assert.deepEqual(leftoverParts, [], 'partial proxy file must be removed on shutdown');
  }
});

test('denoise.js deduplicates concurrent calls to same normalized output and handles rename failure without touching existing files', { skip: FFMPEG_SKIP }, async () => {
  const denoiseDir = path.join(TEST_ROOT, 'denoise');
  fs.mkdirSync(denoiseDir, { recursive: true });
  const wav = path.join(denoiseDir, 'voice.wav');
  await makeAudioClip(wav, 1);

  // 1. Concurrent calls with differently-formatted paths normalizing to the same output share ONE promise.
  const p1 = denoiseFile(wav, denoiseDir, 'medium');
  const p2 = denoiseFile(wav, path.join(denoiseDir, '.'), 'medium');
  assert.equal(p1, p2, 'concurrent denoiseFile calls for the same normalized output must share in-flight promise');

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.name, 'voice.denoise-medium.flac');
  assert.equal(r2.name, 'voice.denoise-medium.flac');
  assert.ok(fs.existsSync(r1.file) && fs.statSync(r1.file).size > 0);

  // Ensure no stray .part.flac files remain.
  const parts = fs.readdirSync(denoiseDir).filter((f) => f.includes('.part.flac'));
  assert.deepEqual(parts, []);

  // 2. Rename failure rejects cleanly (no uncaughtException), removes ONLY its own temp file, and never deletes other outputs.
  const origRename = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error('simulated denoise rename failure'), { code: 'EPERM' });
  };
  try {
    await assert.rejects(
      () => denoiseFile(wav, denoiseDir, 'light'),
      /simulated denoise rename failure/,
    );
  } finally {
    fs.renameSync = origRename;
  }

  // Previous successful output is untouched and failed temp file was removed.
  assert.equal(fs.existsSync(r1.file), true, 'previous output must remain intact');
  assert.deepEqual(
    fs.readdirSync(denoiseDir).filter((f) => f.includes('.part.flac')),
    [],
    'failed run must remove its own unique temp file',
  );

  // 3. Concurrent HTTP POST /api/denoise requests succeed without crashing.
  const mediaWav = path.join(DATA_DIR, 'media', 'http-voice.wav');
  fs.copyFileSync(wav, mediaWav);
  const [h1, h2] = await Promise.all([
    fetch(`${BASE}/api/denoise`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/http-voice.wav', amount: 'strong' }),
    }),
    fetch(`${BASE}/api/denoise`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/http-voice.wav', amount: 'strong' }),
    }),
  ]);
  assert.equal(h1.status, 200);
  assert.equal(h2.status, 200);
  const j1 = await h1.json();
  const j2 = await h2.json();
  assert.equal(j1.name, 'http-voice.denoise-strong.flac');
  assert.equal(j2.name, 'http-voice.denoise-strong.flac');
});

test('server.mjs dispose() reuses one in-flight shutdown Promise across concurrent calls and abort signal', async () => {
  assert.equal(await isPortOpen(port), true);

  // Trigger concurrent dispose() calls and AbortSignal together.
  const d1 = lifecycle.dispose();
  const d2 = lifecycle.dispose();
  controller.abort();
  const d3 = lifecycle.dispose();

  assert.equal(d1, d2, 'concurrent dispose() calls must return the exact same Promise');
  assert.equal(d1, d3, 'dispose() after abort must share the same Promise');

  await Promise.all([d1, d2, d3]);
  assert.equal(await isPortOpen(port), false, 'port must be closed once dispose() resolves');
});

test.after(async () => {
  await lifecycle.dispose();
  cleanup();
});
