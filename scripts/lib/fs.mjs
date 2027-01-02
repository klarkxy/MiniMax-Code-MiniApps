import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const BOM = '\uFEFF';

export async function inspectPackageRoot(packageDir) {
  if (typeof packageDir !== 'string' || !packageDir) {
    return { ok: false, reason: 'missing', detail: 'does not exist' };
  }
  const target = path.resolve(packageDir);
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: false, reason: 'missing', detail: 'does not exist' };
    }
    if (error && (error.code === 'ENOTDIR' || error.code === 'ELOOP')) {
      return { ok: false, reason: 'not-directory', detail: 'must be a directory' };
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    return { ok: false, reason: 'symlink', detail: 'must not be a symbolic link' };
  }
  if (!info.isDirectory()) {
    return { ok: false, reason: 'not-directory', detail: 'must be a directory' };
  }
  return { ok: true, info };
}

export async function inspectPackagePath(packageDir, relativePath) {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.startsWith('/') ||
    relativePath.endsWith('/') ||
    relativePath.includes('\\') ||
    /^[A-Za-z]:/u.test(relativePath)
  ) {
    return { ok: false, reason: 'invalid-path', detail: 'must be a relative path inside the package' };
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return { ok: false, reason: 'invalid-path', detail: 'must be a relative path inside the package' };
  }
  let current = packageDir;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return { ok: false, reason: 'missing', path: current };
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'symlink',
        path: current,
        segment: segments.slice(0, index + 1).join('/'),
      };
    }
    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        return {
          ok: false,
          reason: 'not-directory',
          path: current,
          segment: segments.slice(0, index + 1).join('/'),
        };
      }
      continue;
    }
    const kind = info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other';
    return { ok: true, kind, path: current, info };
  }
  return { ok: false, reason: 'invalid-path', detail: 'must be a relative path inside the package' };
}

export async function packagePathExists(packageDir, relativePath, kind) {
  const inspected = await inspectPackagePath(packageDir, relativePath);
  if (!inspected.ok) return false;
  if (kind === 'file') return inspected.kind === 'file';
  if (kind === 'directory') return inspected.kind === 'directory';
  return true;
}

export async function readJsonFile(absolutePath) {
  let text;
  try {
    text = await readFile(absolutePath, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { ok: false, reason: 'missing', detail: 'file not found' };
    }
    if (error && error.code === 'EISDIR') {
      return { ok: false, reason: 'directory', detail: 'is a directory' };
    }
    throw error;
  }
  if (text.startsWith(BOM)) {
    return { ok: false, reason: 'bom', detail: 'starts with a UTF-8 BOM; save the file without a BOM' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, reason: 'parse', detail: `invalid JSON: ${error.message}` };
  }
}

export async function readPackageJsonFile(packageDir, relativePath) {
  const inspected = await inspectPackagePath(packageDir, relativePath);
  if (!inspected.ok) {
    if (inspected.reason === 'symlink') {
      return { ok: false, reason: 'symlink', detail: 'must not be or traverse a symbolic link' };
    }
    return { ok: false, reason: 'missing', detail: 'file not found' };
  }
  if (inspected.kind === 'directory') {
    return { ok: false, reason: 'directory', detail: 'is a directory' };
  }
  if (inspected.kind !== 'file') {
    return { ok: false, reason: 'not-file', detail: 'is not a regular file' };
  }
  return readJsonFile(inspected.path);
}

export async function pathExists(absolutePath, kind) {
  try {
    const info = await stat(absolutePath);
    if (kind === 'file') return info.isFile();
    if (kind === 'directory') return info.isDirectory();
    return true;
  } catch {
    return false;
  }
}

export async function readText(absolutePath) {
  try {
    return await readFile(absolutePath, 'utf8');
  } catch {
    return undefined;
  }
}

export async function readPackageText(packageDir, relativePath) {
  const inspected = await inspectPackagePath(packageDir, relativePath);
  if (!inspected.ok || inspected.kind !== 'file') return undefined;
  return readText(inspected.path);
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Package-relative paths of the files under `roots` (directories or single files) whose
// extension is in `extensions`, skipping node_modules and symbolic links. Sorted and unique.
export async function collectPayloadFiles(packageDir, roots, extensions) {
  const files = new Set();
  for (const root of roots) {
    const inspected = await inspectPackagePath(packageDir, root);
    if (!inspected.ok) continue;
    if (inspected.kind === 'directory') {
      for (const file of await walk(inspected.path, root, extensions)) files.add(file);
    } else if (inspected.kind === 'file' && extensions.has(path.extname(root))) {
      files.add(root);
    }
  }
  return [...files].sort();
}

async function walk(absoluteDir, relativeDir, extensions) {
  const files = [];
  for (const dirent of await readdir(absoluteDir, { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${dirent.name}`;
    if (dirent.isDirectory()) {
      if (dirent.name.toLowerCase() === 'node_modules') continue;
      files.push(...(await walk(path.join(absoluteDir, dirent.name), relativePath, extensions)));
    } else if (dirent.isFile() && extensions.has(path.extname(dirent.name))) {
      files.push(relativePath);
    }
  }
  return files;
}
