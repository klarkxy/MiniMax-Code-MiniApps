import { rmSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXAMPLE_DIR = path.join(REPO_ROOT, 'examples', 'hello-miniapp');
export const DIR_SYMLINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const createdRoots = new Set();
let exitCleanupRegistered = false;

function ensureExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const root of [...createdRoots]) {
      createdRoots.delete(root);
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Best-effort fallback cleanup on process exit.
      }
    }
  });
}

export async function cleanupTmpRoot(root) {
  createdRoots.delete(root);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

export async function makeTmpRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'miniapps-check-'));
  createdRoots.add(root);
  ensureExitCleanup();
  if (typeof t?.after === 'function') {
    t.after(() => cleanupTmpRoot(root));
  }
  return root;
}

export async function symlinkDir(target, linkPath) {
  await symlink(path.resolve(target), linkPath, DIR_SYMLINK_TYPE);
}

export async function copyExample(root, { author = 'tester', dirName = 'hello-miniapp' } = {}) {
  const dir = path.join(root, 'plugins', author, dirName);
  await cp(EXAMPLE_DIR, dir, { recursive: true });
  return { dir };
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function editJson(file, mutate) {
  const value = await readJson(file);
  const next = mutate(value) ?? value;
  await writeJson(file, next);
}

export function codes(diagnostics, level) {
  return diagnostics.filter((d) => !level || d.level === level).map((d) => d.code);
}
