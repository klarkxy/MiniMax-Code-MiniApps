import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkFiles } from '../scripts/lib/rules/files.mjs';
import { createReport } from '../scripts/lib/report.mjs';
import { cleanupTmpRoot, codes, copyExample, makeTmpRoot, symlinkDir } from './helpers.mjs';

async function run(prepare) {
  const root = await makeTmpRoot();
  try {
    const { dir } = await copyExample(root);
    const target = (await prepare?.(dir, root)) ?? dir;
    const report = createReport();
    await checkFiles(report, { packageDir: target });
    return report.diagnostics;
  } finally {
    await cleanupTmpRoot(root);
  }
}

test('files: baseline passes', async () => {
  assert.deepEqual(await run(), []);
});

test('files: node_modules anywhere is one error per directory, not per file', async () => {
  const diagnostics = await run(async (dir) => {
    await mkdir(path.join(dir, 'miniapp', 'node', 'node_modules', 'dep'), { recursive: true });
    await writeFile(path.join(dir, 'miniapp', 'node', 'node_modules', 'dep', 'index.js'), '');
    await writeFile(path.join(dir, 'miniapp', 'node', 'node_modules', 'dep', 'package.json'), '{}');
  });
  assert.deepEqual(codes(diagnostics), ['PACKAGE_EXCLUDED_DIRECTORY']);
  assert.equal(diagnostics[0].path, 'miniapp/node/node_modules');
});

test('files: non-ASCII and Windows-reserved names are errors', async () => {
  const diagnostics = await run(async (dir) => {
    await writeFile(path.join(dir, '预览.png'), '');
    await writeFile(path.join(dir, 'con.txt'), '');
  });
  assert.deepEqual(codes(diagnostics).sort(), ['PATH_NOT_PORTABLE', 'PATH_NOT_PORTABLE']);
});

test('files: a file symlink inside the package is an error', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root);
  try {
    await symlink(path.join(dir, 'README.md'), path.join(dir, 'README-link.md'));
  } catch (error) {
    if (process.platform === 'win32' && error?.code === 'EPERM') {
      t.skip('file symlinks require elevated privileges or Developer Mode on Windows');
      return;
    }
    throw error;
  }
  const report = createReport();
  await checkFiles(report, { packageDir: dir });
  assert.deepEqual(codes(report.diagnostics), ['PACKAGE_SPECIAL_FILE']);
  assert.equal(report.diagnostics[0].path, 'README-link.md');
});

test('files: a directory symlink inside the package is an error without walking its target', async () => {
  const diagnostics = await run(async (dir, root) => {
    const outside = path.join(root, 'outside-dir');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, '预览.png'), 'not walked');
    await symlinkDir(outside, path.join(dir, 'linked-dir'));
  });
  assert.deepEqual(codes(diagnostics), ['PACKAGE_SPECIAL_FILE']);
  assert.equal(diagnostics[0].path, 'linked-dir');
});

test('files: a package root that is itself a symlink is rejected before walking', async () => {
  const diagnostics = await run(async (dir, root) => {
    const link = path.join(root, 'plugins', 'tester', 'linked');
    await symlinkDir(dir, link);
    return link;
  });
  assert.deepEqual(codes(diagnostics), ['PACKAGE_ROOT_SYMLINK']);

  const trailingSlashDiagnostics = await run(async (dir, root) => {
    const link = path.join(root, 'plugins', 'tester', 'linked-slash');
    await symlinkDir(dir, link);
    return `${link}/`;
  });
  assert.deepEqual(codes(trailingSlashDiagnostics), ['PACKAGE_ROOT_SYMLINK']);

  const trailingSepDiagnostics = await run(async (dir, root) => {
    const link = path.join(root, 'plugins', 'tester', 'linked-sep');
    await symlinkDir(dir, link);
    return `${link}${path.sep}`;
  });
  assert.deepEqual(codes(trailingSepDiagnostics), ['PACKAGE_ROOT_SYMLINK']);
});

test('files: a dangling symlink package root is rejected cleanly', async () => {
  const diagnostics = await run(async (_dir, root) => {
    const link = path.join(root, 'plugins', 'tester', 'dangling');
    await symlinkDir(path.join(root, 'does-not-exist'), link);
    return link;
  });
  assert.deepEqual(codes(diagnostics), ['PACKAGE_ROOT_SYMLINK']);
});

test('files: a non-directory or missing package root is rejected cleanly', async () => {
  const fileDiagnostics = await run(async (_dir, root) => {
    const fileRoot = path.join(root, 'plugins', 'tester', 'not-a-dir');
    await writeFile(fileRoot, 'plain file');
    return fileRoot;
  });
  assert.deepEqual(codes(fileDiagnostics), ['PACKAGE_ROOT_INVALID']);

  const missingDiagnostics = await run(async (_dir, root) => path.join(root, 'plugins', 'tester', 'missing'));
  assert.deepEqual(codes(missingDiagnostics), ['PACKAGE_ROOT_INVALID']);
});

test('files: a single file over 16 MiB is an error', async () => {
  const diagnostics = await run(async (dir) => {
    await writeFile(path.join(dir, 'big.bin'), Buffer.alloc(16 * 1024 * 1024 + 1));
  });
  assert.deepEqual(codes(diagnostics), ['PACKAGE_FILE_TOO_LARGE']);
});
