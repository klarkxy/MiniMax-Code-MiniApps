import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { inspectPackageRoot, readText } from './fs.mjs';
import { readPackageName } from './package.mjs';
import { createReport } from './report.mjs';

const ROOT_READMES = ['README.md', 'README.zh-CN.md'];

export async function discoverPackages(rootDir) {
  const packages = [];
  for (const author of await listDirEntries(path.join(rootDir, 'plugins'))) {
    if (author.isSymbolicLink()) continue;
    for (const entry of await listDirEntries(path.join(rootDir, 'plugins', author.name))) {
      packages.push({
        dir: path.join(rootDir, 'plugins', author.name, entry.name),
        kind: 'plugin',
        label: `plugins/${author.name}/${entry.name}`,
      });
    }
  }
  for (const entry of await listDirEntries(path.join(rootDir, 'examples'))) {
    packages.push({
      dir: path.join(rootDir, 'examples', entry.name),
      kind: 'example',
      label: `examples/${entry.name}`,
    });
  }
  return packages;
}

export async function validateRepository(rootDir, packages) {
  const report = createReport();
  for (const author of await listDirEntries(path.join(rootDir, 'plugins'))) {
    if (author.isSymbolicLink()) {
      report.error(
        'REPO_AUTHOR_SYMLINK',
        `author directory "plugins/${author.name}" must not be a symbolic link`,
        `plugins/${author.name}`,
      );
    }
  }

  const owners = new Map();
  const validPackages = [];
  for (const pkg of packages) {
    if (!(await isSafePackageRoot(pkg))) continue;
    validPackages.push(pkg);
    const name = await readPackageName(pkg.dir);
    if (name === undefined) continue;
    const owner = owners.get(name);
    if (owner !== undefined && owner !== pkg.label) {
      report.error('REPO_DUPLICATE_NAME', `plugin name "${name}" is used by both ${owner} and ${pkg.label}; plugin IDs must be unique across the repository`);
    } else {
      owners.set(name, pkg.label);
    }
  }
  const texts = await Promise.all(ROOT_READMES.map((file) => readText(path.join(rootDir, file))));
  for (const pkg of validPackages) {
    if (pkg.kind !== 'plugin') continue;
    ROOT_READMES.forEach((file, index) => {
      const text = texts[index];
      if (text !== undefined && !text.includes(`${pkg.label}/`)) {
        report.error('REPO_README_LINK_MISSING', `${file} has no link to ${pkg.label}/; add a row to its MiniApps table`, file);
      }
    });
  }
  return report.diagnostics;
}

async function isSafePackageRoot(pkg) {
  if (pkg.kind === 'plugin') {
    const authorRoot = await inspectPackageRoot(path.dirname(pkg.dir));
    if (!authorRoot.ok) return false;
  }
  const root = await inspectPackageRoot(pkg.dir);
  return root.ok;
}

async function listDirEntries(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}
