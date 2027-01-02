import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { discoverPackages, validateRepository } from '../scripts/lib/repo.mjs';
import { codes, copyExample, editJson, makeTmpRoot, symlinkDir } from './helpers.mjs';

async function readmes(root, names) {
  const rows = names.map((n) => `| [${n.id}](plugins/${n.author}/${n.id}/) | x | [${n.author}](https://github.com/${n.author}) |`).join('\n');
  await writeFile(path.join(root, 'README.md'), `# Repo\n\n| MiniApp | What | Author |\n| --- | --- | --- |\n${rows}\n`);
  const zh = names.map((n) => `| [${n.id}](plugins/${n.author}/${n.id}/README.zh-CN.md) | x | [${n.author}](https://github.com/${n.author}) |`).join('\n');
  await writeFile(path.join(root, 'README.zh-CN.md'), `# 仓库\n\n| MiniApp | 功能 | 作者 |\n| --- | --- | --- |\n${zh}\n`);
}

test('repo: discoverPackages lists plugins by author and examples, sorted', async (t) => {
  const root = await makeTmpRoot(t);
  await copyExample(root, { author: 'bob', dirName: 'hello-miniapp' });
  await copyExample(root, { author: 'alice', dirName: 'hello-miniapp' });
  await cp(path.join(root, 'plugins', 'bob', 'hello-miniapp'), path.join(root, 'examples', 'hello-miniapp'), { recursive: true });
  const packages = await discoverPackages(root);
  assert.deepEqual(packages.map((p) => [p.kind, p.label]), [
    ['plugin', 'plugins/alice/hello-miniapp'],
    ['plugin', 'plugins/bob/hello-miniapp'],
    ['example', 'examples/hello-miniapp'],
  ]);
});

test('repo: duplicate plugin names across packages are an error', async (t) => {
  const root = await makeTmpRoot(t);
  await copyExample(root, { author: 'alice' });
  await copyExample(root, { author: 'bob' });
  await readmes(root, [{ author: 'alice', id: 'hello-miniapp' }, { author: 'bob', id: 'hello-miniapp' }]);
  const diagnostics = await validateRepository(root, await discoverPackages(root));
  assert.deepEqual(codes(diagnostics), ['REPO_DUPLICATE_NAME']);
});

test('repo: every plugin needs a link in both root READMEs; examples do not', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root, { author: 'alice', dirName: 'alpha' });
  await editJson(path.join(dir, '.minimax-plugin', 'plugin.json'), (m) => ({ ...m, name: 'alpha' }));
  await cp(dir, path.join(root, 'examples', 'hello-miniapp'), { recursive: true });
  await editJson(path.join(root, 'examples', 'hello-miniapp', '.minimax-plugin', 'plugin.json'), (m) => ({ ...m, name: 'hello-miniapp' }));
  await readmes(root, []);
  const missing = await validateRepository(root, await discoverPackages(root));
  assert.deepEqual(codes(missing), ['REPO_README_LINK_MISSING', 'REPO_README_LINK_MISSING']);
  await readmes(root, [{ author: 'alice', id: 'alpha' }]);
  assert.deepEqual(await validateRepository(root, await discoverPackages(root)), []);
});

test('repo: symlinked author directories are rejected without descending or reading targets', async (t) => {
  const root = await makeTmpRoot(t);
  await copyExample(root, { author: 'alice', dirName: 'hello-miniapp' });
  const outsideAuthor = path.join(root, 'outside-author');
  const outsidePkg = path.join(outsideAuthor, 'hello-miniapp');
  await cp(path.join(root, 'plugins', 'alice', 'hello-miniapp'), outsidePkg, { recursive: true });
  await symlinkDir(outsideAuthor, path.join(root, 'plugins', 'bob'));
  await readmes(root, [{ author: 'alice', id: 'hello-miniapp' }]);

  const packages = await discoverPackages(root);
  assert.deepEqual(packages.map((p) => p.label), ['plugins/alice/hello-miniapp']);

  const diagnostics = await validateRepository(root, packages);
  assert.deepEqual(codes(diagnostics), ['REPO_AUTHOR_SYMLINK']);
  assert.equal(diagnostics[0].path, 'plugins/bob');

  // Even if a caller passes a package under a symlinked author dir, target plugin.json is never read.
  const injected = [
    ...packages,
    { dir: path.join(root, 'plugins', 'bob', 'hello-miniapp'), kind: 'plugin', label: 'plugins/bob/hello-miniapp' },
  ];
  const withInjected = await validateRepository(root, injected);
  assert.deepEqual(codes(withInjected), ['REPO_AUTHOR_SYMLINK']);
});

test('repo: symlinked and dangling package roots are discovered for rejection without reading targets in validateRepository', async (t) => {
  const root = await makeTmpRoot(t);
  const { dir } = await copyExample(root, { author: 'alice', dirName: 'hello-miniapp' });
  const outsidePkg = path.join(root, 'outside-pkg');
  await cp(dir, outsidePkg, { recursive: true });

  await mkdir(path.join(root, 'plugins', 'bob'), { recursive: true });
  await symlinkDir(outsidePkg, path.join(root, 'plugins', 'bob', 'linked-pkg'));
  await symlinkDir(path.join(root, 'does-not-exist'), path.join(root, 'plugins', 'bob', 'dangling-pkg'));
  await mkdir(path.join(root, 'examples'), { recursive: true });
  await symlinkDir(outsidePkg, path.join(root, 'examples', 'linked-example'));
  await readmes(root, [{ author: 'alice', id: 'hello-miniapp' }]);

  const packages = await discoverPackages(root);
  assert.deepEqual(packages.map((p) => [p.kind, p.label]), [
    ['plugin', 'plugins/alice/hello-miniapp'],
    ['plugin', 'plugins/bob/dangling-pkg'],
    ['plugin', 'plugins/bob/linked-pkg'],
    ['example', 'examples/linked-example'],
  ]);

  // Target has duplicate name "hello-miniapp" and no README rows for bob/*, yet neither triggers
  // because validateRepository skips unsafe package roots before reading target files.
  assert.deepEqual(await validateRepository(root, packages), []);
});
