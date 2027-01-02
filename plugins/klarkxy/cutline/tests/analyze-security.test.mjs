// @ts-check
// Regression tests for scene-cut threshold validation and managed path containment
// across analyze.js, MCP fablecut_analyze_reference, POST /api/analyze,
// GET /exports/*, GET /proxies/*, and proxy.js:file().

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { start } from '../miniapp/node/server.mjs';

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const FFMPEG_SKIP = FFMPEG_AVAILABLE ? false : 'FFmpeg is required for this media test';

const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'cutline-analyze-sec-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const OUTSIDE_DIR = path.join(TEST_ROOT, 'outside');
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(OUTSIDE_DIR, { recursive: true });

const createdLinks = [];

function cleanup() {
  for (const link of createdLinks.splice(0)) {
    try { unlinkSync(link); } catch { /* already gone */ }
  }
  try { rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.once('exit', cleanup);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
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
    mkdirSync(path.dirname(file), { recursive: true });
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=160x120:rate=15`,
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
      if (code === 0 && existsSync(file)) resolve(file);
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-300)}`));
    });
  });
}

function tryLink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    createdLinks.push(linkPath);
    return true;
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err?.code)) return false;
    throw err;
  }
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

const { validateSceneThreshold, analyze, detectCuts } = require('../miniapp/node/vendor/fablecut/analyze.js');
const { createProxies } = require('../miniapp/node/vendor/fablecut/proxy.js');

async function mcpRaw(body, headers = {}) {
  const res = await fetch(`${BASE}/mcp/cutline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
}

const initReply = await mcpRaw({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
});
const sessionId = initReply.headers.get('mcp-session-id');
assert.ok(sessionId, 'MCP initialize must return a session id');

async function mcpTool(name, args = {}) {
  const reply = await mcpRaw(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    { 'mcp-session-id': sessionId },
  );
  const content = reply.json?.result?.content ?? [];
  return { reply, text: content.map((b) => b.text ?? '').join('\n') };
}

function listFiles(dir) {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

const INVALID_THRESHOLDS = [
  null,
  0,
  -0,
  -0.25,
  1.01,
  2,
  NaN,
  Infinity,
  -Infinity,
  '0.3',
  "0)',metadata=print:file=injected.txt,select='gt(scene,0",
  true,
  false,
  [0.3],
  { value: 0.3 },
];

test('validateSceneThreshold accepts omitted or finite numbers in (0, 1] and rejects everything else', async () => {
  assert.equal(validateSceneThreshold(undefined), undefined);
  assert.equal(validateSceneThreshold(0.001), 0.001);
  assert.equal(validateSceneThreshold(0.25), 0.25);
  assert.equal(validateSceneThreshold(1), 1);

  assert.throws(() => validateSceneThreshold(undefined, { required: true }), /threshold/);

  for (const bad of INVALID_THRESHOLDS) {
    assert.throws(
      () => validateSceneThreshold(bad),
      /threshold must be a finite number in \(0, 1\]/,
      `validateSceneThreshold should reject ${String(bad)}`,
    );
    await assert.rejects(
      () => analyze(path.join(OUTSIDE_DIR, 'does-not-exist.mp4'), { threshold: bad }),
      /threshold must be a finite number in \(0, 1\]/,
      `analyze() should pre-validate threshold ${String(bad)} before touching files`,
    );
    await assert.rejects(
      () => detectCuts(path.join(OUTSIDE_DIR, 'does-not-exist.mp4'), bad),
      /threshold must be a finite number in \(0, 1\]/,
      `detectCuts() should reject threshold ${String(bad)}`,
    );
  }
});

test('MCP tools/list exposes (0, 1] schema for fablecut_analyze_reference and keeps negative dBFS thresholds intact', async () => {
  const reply = await mcpRaw(
    { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    { 'mcp-session-id': sessionId },
  );
  const tools = reply.json?.result?.tools || [];
  const byName = new Map(tools.map((t) => [t.name, t]));

  const refThreshold = byName.get('fablecut_analyze_reference')?.inputSchema?.properties?.threshold;
  assert.equal(refThreshold?.type, 'number');
  assert.equal(refThreshold?.exclusiveMinimum, 0);
  assert.equal(refThreshold?.maximum, 1);
  assert.match(refThreshold?.description || '', /\(0,\s*1\]/);

  // Negative dBFS thresholds on audio tools remain untouched.
  assert.match(byName.get('fablecut_auto_duck')?.inputSchema?.properties?.threshold?.description || '', /-40/);
  assert.match(byName.get('fablecut_silence')?.inputSchema?.properties?.threshold?.description || '', /-80/);
});

test('MCP fablecut_analyze_reference rejects invalid thresholds before copyToMedia or ffmpeg with zero side effects', async () => {
  const externalFile = path.join(OUTSIDE_DIR, 'external-ref.mp4');
  writeFileSync(externalFile, 'fake-mp4-bytes');
  const pwnTarget = path.join(OUTSIDE_DIR, 'mcp-injected.txt');
  const injection = `0)',metadata=print:file=${pwnTarget.replace(/\\/g, '/')},select='gt(scene,0`;

  const mediaBefore = listFiles(path.join(DATA_DIR, 'media'));
  const analysisBefore = listFiles(path.join(DATA_DIR, 'analysis'));

  for (const bad of [injection, null, 0, -0.5, 1.5, '0.25', true, [0.2], {}]) {
    const { reply, text } = await mcpTool('fablecut_analyze_reference', {
      path: externalFile,
      threshold: bad,
      registerMusic: false,
    });
    assert.equal(reply.json?.result?.isError, true, `MCP must reject threshold=${JSON.stringify(bad)}`);
    assert.match(text, /threshold must be a finite number in \(0, 1\]/, text);
  }

  assert.equal(existsSync(pwnTarget), false, 'no file created by filtergraph injection');
  assert.deepEqual(listFiles(path.join(DATA_DIR, 'media')), mediaBefore, 'external file was NOT copied to media/');
  assert.deepEqual(listFiles(path.join(DATA_DIR, 'analysis')), analysisBefore, 'no analysis file was written');
});

test('HTTP POST /api/analyze rejects invalid thresholds with HTTP 400 and zero side effects', async () => {
  const clipPath = path.join(DATA_DIR, 'media', 'http-ref.mp4');
  writeFileSync(clipPath, 'not-even-decoded');
  const pwnTarget = path.join(OUTSIDE_DIR, 'http-injected.txt');
  const injection = `0)',metadata=print:file=${pwnTarget.replace(/\\/g, '/')},select='gt(scene,0`;

  const mediaBefore = listFiles(path.join(DATA_DIR, 'media'));
  const analysisBefore = listFiles(path.join(DATA_DIR, 'analysis'));

  for (const bad of [injection, null, 0, -0.1, 1.5, '0.3', true, false, [0.2], {}]) {
    const res = await fetch(`${BASE}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/http-ref.mp4', threshold: bad, music: false }),
    });
    assert.equal(res.status, 400, `POST /api/analyze must return 400 for threshold=${JSON.stringify(bad)}`);
    const body = await res.json();
    assert.match(body.error || '', /threshold must be a finite number in \(0, 1\]/);
    assert.ok(!String(body.error).includes(DATA_DIR), 'error must not leak host path');
  }

  assert.equal(existsSync(pwnTarget), false, 'no injected output file created');
  assert.deepEqual(listFiles(path.join(DATA_DIR, 'media')), mediaBefore, 'no extra media files created');
  assert.deepEqual(listFiles(path.join(DATA_DIR, 'analysis')), analysisBefore, 'no analysis file created');
});

test('HTTP POST /api/analyze enforces /media/-only realpath containment (rejects /library/, bad encoding, dir, junction, symlink)', async () => {
  const libFile = path.join(DATA_DIR, 'library', 'sfx', 'lib-clip.mp4');
  mkdirSync(path.dirname(libFile), { recursive: true });
  writeFileSync(libFile, 'library-bytes');

  const mediaSubdir = path.join(DATA_DIR, 'media', 'adir');
  mkdirSync(mediaSubdir, { recursive: true });

  const outsideClip = path.join(OUTSIDE_DIR, 'secret.mp4');
  writeFileSync(outsideClip, 'outside-bytes');

  // Bad URL encoding -> 400
  const badEnc = await fetch(`${BASE}/api/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ src: '/media/%ZZ.mp4', music: false }),
  });
  assert.equal(badEnc.status, 400);
  const badEncText = await badEnc.text();
  assert.ok(!badEncText.includes(DATA_DIR) && !badEncText.includes(OUTSIDE_DIR));

  // Empty, /library/, traversal, directory -> 404
  for (const src of ['', '/media/', '/library/sfx/lib-clip.mp4', '/media/../project.json', '/media/adir']) {
    const res = await fetch(`${BASE}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src, music: false }),
    });
    assert.equal(res.status, 404, `POST /api/analyze must reject ${JSON.stringify(src)} with 404`);
    const bodyText = await res.text();
    assert.ok(!bodyText.includes(DATA_DIR) && !bodyText.includes(OUTSIDE_DIR), 'must not leak host paths');
  }

  // Escaping directory junction (works on Windows without elevation and POSIX as dir symlink)
  const juncPath = path.join(DATA_DIR, 'media', 'escaped-junc');
  if (tryLink(OUTSIDE_DIR, juncPath, process.platform === 'win32' ? 'junction' : 'dir')) {
    const res = await fetch(`${BASE}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/escaped-junc/secret.mp4', music: false }),
    });
    assert.equal(res.status, 404, 'escaping junction must be rejected');
    const txt = await res.text();
    assert.ok(!txt.includes(OUTSIDE_DIR), 'must not leak target host path');
  }

  // Escaping file symlink + dangling symlink (where platform allows)
  const fileLink = path.join(DATA_DIR, 'media', 'escaped-file.mp4');
  if (tryLink(outsideClip, fileLink, 'file')) {
    const res = await fetch(`${BASE}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/escaped-file.mp4', music: false }),
    });
    assert.equal(res.status, 404, 'escaping file symlink must be rejected');
  }

  const danglingLink = path.join(DATA_DIR, 'media', 'dangling.mp4');
  if (tryLink(path.join(OUTSIDE_DIR, 'nonexistent.mp4'), danglingLink, 'file')) {
    const res = await fetch(`${BASE}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: '/media/dangling.mp4', music: false }),
    });
    assert.equal(res.status, 404, 'dangling symlink must be rejected');
  }
});

test('HTTP POST /api/analyze accepts omitted (adaptive) and valid explicit threshold on real media', { skip: FFMPEG_SKIP }, async () => {
  const realClip = path.join(DATA_DIR, 'media', 'valid-ref.mp4');
  await makeClip(realClip, 1);

  const adaptiveRes = await fetch(`${BASE}/api/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ src: '/media/valid-ref.mp4', music: false }),
  });
  assert.equal(adaptiveRes.status, 200);
  const adaptive = await adaptiveRes.json();
  assert.ok([0.3, 0.2, 0.12].includes(adaptive.sceneThreshold), `expected adaptive threshold, got ${adaptive.sceneThreshold}`);

  const explicitRes = await fetch(`${BASE}/api/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ src: '/media/valid-ref.mp4', threshold: 0.25, music: false }),
  });
  assert.equal(explicitRes.status, 200);
  const explicit = await explicitRes.json();
  assert.equal(explicit.sceneThreshold, 0.25);
});

test('GET /exports/* enforces realpath containment and rejects bad encoding, dirs, traversal, and escaping links', async () => {
  const exportsDir = path.join(DATA_DIR, 'exports');
  writeFileSync(path.join(exportsDir, 'good.mp4'), 'export-ok');
  mkdirSync(path.join(exportsDir, 'subdir'), { recursive: true });
  writeFileSync(path.join(exportsDir, 'subdir', 'nested.mp4'), 'nested-secret');
  const outsideFile = path.join(OUTSIDE_DIR, 'export-escape.mp4');
  writeFileSync(outsideFile, 'outside-secret');

  const ok = await fetch(`${BASE}/exports/good.mp4`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'export-ok');

  const badEnc = await fetch(`${BASE}/exports/%ZZ`);
  assert.equal(badEnc.status, 400);
  const badEncText = await badEnc.text();
  assert.ok(!badEncText.includes(DATA_DIR));

  for (const reqPath of ['/exports/', '/exports/subdir', '/exports/subdir/nested.mp4', '/exports/..%2Fproject.json']) {
    const res = await fetch(`${BASE}${reqPath}`);
    assert.ok(res.status === 404 || res.status === 403, `expected 403/404 for ${reqPath}, got ${res.status}`);
    const body = await res.text();
    assert.notEqual(body, 'nested-secret');
    assert.ok(!body.includes(DATA_DIR) && !body.includes(OUTSIDE_DIR));
  }

  const junc = path.join(exportsDir, 'escape-junc');
  if (tryLink(OUTSIDE_DIR, junc, process.platform === 'win32' ? 'junction' : 'dir')) {
    for (const reqPath of ['/exports/escape-junc', '/exports/escape-junc/export-escape.mp4']) {
      const res = await fetch(`${BASE}${reqPath}`);
      assert.equal(res.status, 404, `escaping junction ${reqPath} must return 404`);
      assert.notEqual(await res.text(), 'outside-secret');
    }
  }

  const fileLink = path.join(exportsDir, 'escape-file.mp4');
  if (tryLink(outsideFile, fileLink, 'file')) {
    const res = await fetch(`${BASE}/exports/escape-file.mp4`);
    assert.equal(res.status, 404, 'escaping file symlink in exports must return 404');
    assert.notEqual(await res.text(), 'outside-secret');
  }

  const dangling = path.join(exportsDir, 'dangling.mp4');
  if (tryLink(path.join(OUTSIDE_DIR, 'missing.mp4'), dangling, 'file')) {
    const res = await fetch(`${BASE}/exports/dangling.mp4`);
    assert.equal(res.status, 404, 'dangling symlink in exports must return 404');
  }
});

test('GET /proxies/* and proxy.js:file() enforce realpath containment and reject bad encoding, dirs, and escaping links', async () => {
  const proxiesDir = path.join(DATA_DIR, 'analysis', 'proxies');
  mkdirSync(proxiesDir, { recursive: true });
  writeFileSync(path.join(proxiesDir, 'good-540p.mp4'), 'proxy-ok');
  mkdirSync(path.join(proxiesDir, 'dir.mp4'), { recursive: true });
  const outsideProxy = path.join(OUTSIDE_DIR, 'proxy-escape.mp4');
  writeFileSync(outsideProxy, 'outside-proxy-secret');

  const proxySvc = createProxies({ dir: proxiesDir, resolveSrc: () => null });
  assert.ok(proxySvc.file('good-540p.mp4'), 'valid proxy file is returned');
  assert.equal(proxySvc.file(''), null);
  assert.equal(proxySvc.file('dir.mp4'), null, 'directory named .mp4 is rejected');
  assert.equal(proxySvc.file('../good-540p.mp4'), null);
  assert.equal(proxySvc.file('.hidden.mp4'), null);

  const ok = await fetch(`${BASE}/proxies/good-540p.mp4`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'proxy-ok');

  const badEnc = await fetch(`${BASE}/proxies/%ZZ`);
  assert.equal(badEnc.status, 400);
  const badEncText = await badEnc.text();
  assert.ok(!badEncText.includes(DATA_DIR));

  for (const reqPath of ['/proxies/', '/proxies/dir.mp4', '/proxies/..%2Fproject.json']) {
    const res = await fetch(`${BASE}${reqPath}`);
    assert.ok(res.status === 404 || res.status === 403, `expected 403/404 for ${reqPath}, got ${res.status}`);
    const txt = await res.text();
    assert.ok(!txt.includes(DATA_DIR) && !txt.includes(OUTSIDE_DIR));
  }

  // Junction named with .mp4 extension AND junction subdir
  const juncMp4 = path.join(proxiesDir, 'junc.mp4');
  if (tryLink(OUTSIDE_DIR, juncMp4, process.platform === 'win32' ? 'junction' : 'dir')) {
    assert.equal(proxySvc.file('junc.mp4'), null, 'junction named .mp4 is rejected by proxy.file()');
    const res = await fetch(`${BASE}/proxies/junc.mp4`);
    assert.equal(res.status, 404);
    const nestedRes = await fetch(`${BASE}/proxies/junc.mp4/proxy-escape.mp4`);
    assert.equal(nestedRes.status, 404);
    assert.notEqual(await nestedRes.text(), 'outside-proxy-secret');
  }

  const fileLink = path.join(proxiesDir, 'escape-file.mp4');
  if (tryLink(outsideProxy, fileLink, 'file')) {
    assert.equal(proxySvc.file('escape-file.mp4'), null, 'escaping file symlink is rejected by proxy.file()');
    const res = await fetch(`${BASE}/proxies/escape-file.mp4`);
    assert.equal(res.status, 404);
    assert.notEqual(await res.text(), 'outside-proxy-secret');
  }

  const dangling = path.join(proxiesDir, 'dangling.mp4');
  if (tryLink(path.join(OUTSIDE_DIR, 'missing.mp4'), dangling, 'file')) {
    assert.equal(proxySvc.file('dangling.mp4'), null, 'dangling symlink is rejected by proxy.file()');
    const res = await fetch(`${BASE}/proxies/dangling.mp4`);
    assert.equal(res.status, 404);
  }
});

test.after(async () => {
  await lifecycle.dispose();
  cleanup();
});
