import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkImageFile, checkLayout, checkNameMatchesDirectory } from '../scripts/lib/rules/layout.mjs';
import { createReport } from '../scripts/lib/report.mjs';
import { codes, copyExample, makeTmpRoot, symlinkDir } from './helpers.mjs';

test('layout: baseline copy passes', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  const report = createReport();
  await checkLayout(report, { packageDir: dir, requireLowercaseAuthor: true });
  await checkNameMatchesDirectory(report, { packageDir: dir, name: 'hello-miniapp' });
  await checkImageFile(report, { packageDir: dir, relativePath: 'icon.png', label: 'icon' });
  assert.deepEqual(report.diagnostics, []);
});

test('layout: missing LICENSE and uppercase author are errors', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root, { author: 'Tester' });
  await rm(path.join(dir, 'LICENSE'));
  const report = createReport();
  await checkLayout(report, { packageDir: dir, requireLowercaseAuthor: true });
  assert.deepEqual(codes(report.diagnostics), ['LAYOUT_AUTHOR_NOT_LOWERCASE', 'LAYOUT_FILE_MISSING']);
});

test('layout: author case is not checked for examples', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root, { author: 'Tester' });
  const report = createReport();
  await checkLayout(report, { packageDir: dir, requireLowercaseAuthor: false });
  assert.deepEqual(report.diagnostics, []);
});

test('layout: directory name must equal manifest name', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root, { dirName: 'other-name' });
  const report = createReport();
  await checkNameMatchesDirectory(report, { packageDir: dir, name: 'hello-miniapp' });
  assert.deepEqual(codes(report.diagnostics), ['LAYOUT_NAME_MISMATCH']);
});

test('layout: icon must be a real PNG, JPEG, or WebP', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  await writeFile(path.join(dir, 'icon.png'), 'not an image');
  const report = createReport();
  await checkImageFile(report, { packageDir: dir, relativePath: 'icon.png', label: 'icon' });
  assert.deepEqual(codes(report.diagnostics), ['LAYOUT_IMAGE_INVALID']);
});

test('layout: checkImageFile rejects traversal, reserved names, whitespace, directories, and intermediate symlinks without reading targets', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  await writeFile(path.join(root, 'plugins', 'secret.png'), 'not an image');

  for (const [relativePath, expectedMessage] of [
    ['../../secret.png', /empty or dot segment/u],
    ['con.png', /reserved on Windows/u],
    [' icon.png ', /whitespace/u],
  ]) {
    const report = createReport();
    await checkImageFile(report, { packageDir: dir, relativePath, label: 'icon' });
    assert.deepEqual(codes(report.diagnostics), ['LAYOUT_IMAGE_INVALID'], relativePath);
    assert.match(report.diagnostics[0].message, expectedMessage, relativePath);
    assert.doesNotMatch(report.diagnostics[0].message, /PNG, JPEG, or WebP/u, relativePath);
  }

  const outsideAssets = path.join(root, 'outside-assets');
  await mkdir(outsideAssets, { recursive: true });
  await writeFile(path.join(outsideAssets, 'bad.png'), 'not an image');
  await symlinkDir(outsideAssets, path.join(dir, 'assets'));
  const linkedReport = createReport();
  await checkImageFile(linkedReport, { packageDir: dir, relativePath: 'assets/bad.png', label: 'icon' });
  assert.deepEqual(codes(linkedReport.diagnostics), ['LAYOUT_IMAGE_INVALID']);
  assert.match(linkedReport.diagnostics[0].message, /symbolic link/u);
  assert.doesNotMatch(linkedReport.diagnostics[0].message, /PNG, JPEG, or WebP/u);

  await rm(path.join(dir, 'icon.png'));
  await mkdir(path.join(dir, 'icon.png'));
  const dirReport = createReport();
  await checkImageFile(dirReport, { packageDir: dir, relativePath: 'icon.png', label: 'icon' });
  assert.deepEqual(codes(dirReport.diagnostics), ['LAYOUT_IMAGE_INVALID']);
  assert.match(dirReport.diagnostics[0].message, /does not exist/u);
});
