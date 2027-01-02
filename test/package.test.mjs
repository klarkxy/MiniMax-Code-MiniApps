import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readJsonFile } from '../scripts/lib/fs.mjs';
import { readPackageName, validatePackage } from '../scripts/lib/package.mjs';
import { hasErrors } from '../scripts/lib/report.mjs';
import { codes, copyExample, editJson, makeTmpRoot, symlinkDir } from './helpers.mjs';

test('package: the example is a clean baseline', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  assert.deepEqual(await validatePackage(dir), []);
  assert.equal(await readPackageName(dir), 'hello-miniapp');
});

test('package: a UTF-8 BOM in plugin.json is reported by name', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  const file = path.join(dir, '.minimax-plugin', 'plugin.json');
  await writeFile(file, `\uFEFF${await readFile(file, 'utf8')}`);
  const diagnostics = await validatePackage(dir);
  assert.deepEqual(codes(diagnostics), ['MANIFEST_UNREADABLE']);
  assert.match(diagnostics[0].message, /UTF-8 BOM/u);
});

test('package: directory renamed away from the manifest name', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root, { dirName: 'renamed' });
  assert.deepEqual(codes(await validatePackage(dir)), ['LAYOUT_NAME_MISMATCH']);
});

test('package: a missing miniapp.json is reported once by layout, not twice', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  await rm(path.join(dir, 'miniapp', 'miniapp.json'));
  assert.deepEqual(codes(await validatePackage(dir)), ['LAYOUT_FILE_MISSING']);
});

test('package: warnings alone do not make hasErrors true', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  await mkdir(path.join(dir, 'miniapp', 'node', 'vendor'));
  await writeFile(path.join(dir, 'miniapp', 'node', 'vendor', 'lib.mjs'), "console.log('vendored');\n");
  const diagnostics = await validatePackage(dir);
  assert.deepEqual(codes(diagnostics), ['ENTRY_STDOUT']);
  assert.equal(hasErrors(diagnostics), false);
});

test('package: an example is not subject to the lowercase-author rule', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root, { author: 'Examples' });
  assert.deepEqual(await validatePackage(dir, { requireLowercaseAuthor: false }), []);
});

test('package: features from plugin.json and miniapp.json reach the README minimum-version check', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  await editJson(path.join(dir, 'miniapp', 'miniapp.json'), (m) => ({ ...m, agentAccess: ['session.run'] }));
  await editJson(path.join(dir, '.minimax-plugin', 'plugin.json'), (m) => ({ ...m, agents: ['agents/helper.md'] }));
  await mkdir(path.join(dir, 'agents'));
  await writeFile(path.join(dir, 'agents', 'helper.md'), '# helper\n');
  const diagnostics = await validatePackage(dir);
  assert.deepEqual(codes(diagnostics), ['README_MIN_VERSION_MISSING']);
  assert.match(diagnostics[0].message, /agents, agentAccess/u);
  const readme = path.join(dir, 'README.md');
  await writeFile(readme, (await readFile(readme, 'utf8')).replace('MiniMax Code 3.0.73', 'MiniMax Code 3.1.2'));
  assert.deepEqual(await validatePackage(dir), []);
});

test('package: getUserMedia without the microphone turns from warning to error once the package needs 3.1.5', async () => {
  const root = await makeTmpRoot();
  const { dir } = await copyExample(root);
  await writeFile(path.join(dir, 'miniapp', 'client', 'record.js'), 'export const open = () => navigator.mediaDevices.getUserMedia({ audio: true });\n');
  const anyVersion = await validatePackage(dir);
  assert.deepEqual(codes(anyVersion), ['ACCESS_UNDECLARED']);
  assert.equal(anyVersion[0].level, 'warning');

  await editJson(path.join(dir, 'miniapp', 'miniapp.json'), (m) => ({ ...m, agentAccess: ['session.run', 'session.read'] }));
  const gated = await validatePackage(dir);
  assert.deepEqual(codes(gated, 'error'), ['ACCESS_UNDECLARED']);
  assert.deepEqual(codes(gated, 'warning'), ['README_MIN_VERSION_MISSING']);

  await editJson(path.join(dir, 'miniapp', 'miniapp.json'), (m) => ({ ...m, deviceAccess: ['microphone'] }));
  const readme = path.join(dir, 'README.md');
  await writeFile(readme, (await readFile(readme, 'utf8')).replace('MiniMax Code 3.0.73', 'MiniMax Code 3.1.5'));
  assert.deepEqual(await validatePackage(dir), []);
});

test('package: an engines bound decides the minimum version for both the README and getUserMedia', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  await editJson(path.join(dir, 'miniapp', 'miniapp.json'), (m) => ({ ...m, engines: { mcode: '>=3.2.0' } }));
  await writeFile(path.join(dir, 'miniapp', 'client', 'record.js'), 'navigator.mediaDevices.getUserMedia({ audio: true });\n');
  const diagnostics = await validatePackage(dir);
  assert.deepEqual(codes(diagnostics, 'error'), ['ACCESS_UNDECLARED']);
  const [readme] = diagnostics.filter((d) => d.code === 'README_MIN_VERSION_MISSING');
  assert.match(readme.message, /MiniMax Code 3\.2\.0/u);
});

test('package: symlinked, dangling, non-directory, and missing roots fail immediately without reading target files', async (t) => {
  const root = await makeTmpRoot(t);
  const outside = path.join(root, 'outside-bad-pkg');
  await mkdir(path.join(outside, '.minimax-plugin'), { recursive: true });
  await writeFile(path.join(outside, '.minimax-plugin', 'plugin.json'), '{invalid-json');
  await writeFile(path.join(outside, 'icon.png'), 'not an image');

  await mkdir(path.join(root, 'plugins', 'tester'), { recursive: true });
  const linked = path.join(root, 'plugins', 'tester', 'linked');
  await symlinkDir(outside, linked);
  assert.deepEqual(codes(await validatePackage(linked)), ['PACKAGE_ROOT_SYMLINK']);
  assert.equal(await readPackageName(linked), undefined);

  const dangling = path.join(root, 'plugins', 'tester', 'dangling');
  await symlinkDir(path.join(root, 'does-not-exist'), dangling);
  assert.deepEqual(codes(await validatePackage(dangling)), ['PACKAGE_ROOT_SYMLINK']);
  assert.equal(await readPackageName(dangling), undefined);

  const fileRoot = path.join(root, 'plugins', 'tester', 'plain-file');
  await writeFile(fileRoot, 'not a dir');
  assert.deepEqual(codes(await validatePackage(fileRoot)), ['PACKAGE_ROOT_INVALID']);
  assert.equal(await readPackageName(fileRoot), undefined);

  const missingRoot = path.join(root, 'plugins', 'tester', 'missing');
  assert.deepEqual(codes(await validatePackage(missingRoot)), ['PACKAGE_ROOT_INVALID']);
  assert.equal(await readPackageName(missingRoot), undefined);
});

test('package: illegal icon paths and whitespace are rejected before checkImageFile reads outside files', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  await writeFile(path.join(root, 'plugins', 'secret.png'), 'not an image');
  await editJson(path.join(dir, '.minimax-plugin', 'plugin.json'), (m) => ({
    ...m,
    icon: '../../secret.png',
    darkIcon: ' icon.png ',
  }));
  const diagnostics = await validatePackage(dir);
  assert.deepEqual(codes(diagnostics), ['MANIFEST_FIELD_INVALID', 'MANIFEST_FIELD_INVALID']);
});

test('package: in-package intermediate directory symlinks are blocked without reading target JSON, images, or scripts', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);

  const outsideManifest = path.join(root, 'outside-manifest');
  await mkdir(outsideManifest, { recursive: true });
  await writeFile(path.join(outsideManifest, 'plugin.json'), '{not-json');
  await rm(path.join(dir, '.minimax-plugin'), { recursive: true, force: true });
  await symlinkDir(outsideManifest, path.join(dir, '.minimax-plugin'));

  const manifestDiags = await validatePackage(dir);
  const manifestUnreadable = manifestDiags.filter((d) => d.code === 'MANIFEST_UNREADABLE');
  assert.equal(manifestUnreadable.length, 1);
  assert.match(manifestUnreadable[0].message, /symbolic link/u);
  assert.doesNotMatch(manifestUnreadable[0].message, /invalid JSON/u);
  assert.equal(await readPackageName(dir), undefined);

  const { dir: dir2 } = await copyExample(root, { dirName: 'hello-miniapp-2' });
  await editJson(path.join(dir2, '.minimax-plugin', 'plugin.json'), (m) => ({ ...m, name: 'hello-miniapp-2', icon: 'assets/bad.png' }));
  const outsideAssets = path.join(root, 'outside-assets');
  await mkdir(outsideAssets, { recursive: true });
  await writeFile(path.join(outsideAssets, 'bad.png'), 'not an image');
  await symlinkDir(outsideAssets, path.join(dir2, 'assets'));

  const outsideNode = path.join(root, 'outside-node');
  await mkdir(outsideNode, { recursive: true });
  await writeFile(path.join(outsideNode, 'server.mjs'), 'console.log("outside"); syntax error {{{');
  await rm(path.join(dir2, 'miniapp', 'node'), { recursive: true, force: true });
  await symlinkDir(outsideNode, path.join(dir2, 'miniapp', 'node'));

  const diags2 = await validatePackage(dir2);
  const imgDiag = diags2.find((d) => d.code === 'LAYOUT_IMAGE_INVALID');
  assert.ok(imgDiag);
  assert.match(imgDiag.message, /symbolic link/u);
  assert.doesNotMatch(imgDiag.message, /PNG, JPEG, or WebP/u);
  assert.ok(diags2.some((d) => d.code === 'MINIAPP_ARTIFACTS_INVALID' && /symbolic link/u.test(d.message)));
  assert.ok(diags2.some((d) => d.code === 'MINIAPP_RUNTIME_INVALID' && /symbolic link/u.test(d.message)));
  assert.equal(diags2.some((d) => d.code === 'ENTRY_SYNTAX' || d.code === 'ENTRY_STDOUT'), false);
});

test('package: EISDIR when a directory replaces a JSON file produces clean diagnostics without throwing', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  const manifestFile = path.join(dir, '.minimax-plugin', 'plugin.json');
  await rm(manifestFile);
  await mkdir(manifestFile);

  const direct = await readJsonFile(manifestFile);
  assert.deepEqual(direct, { ok: false, reason: 'directory', detail: 'is a directory' });

  const diagnostics = await validatePackage(dir);
  assert.ok(diagnostics.some((d) => d.code === 'LAYOUT_FILE_MISSING' && d.path === '.minimax-plugin/plugin.json'));
  const unreadable = diagnostics.find((d) => d.code === 'MANIFEST_UNREADABLE');
  assert.ok(unreadable);
  assert.match(unreadable.message, /is a directory/u);
  assert.equal(await readPackageName(dir), undefined);
});
