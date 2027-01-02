import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkManifest } from '../scripts/lib/rules/manifest.mjs';
import { createReport } from '../scripts/lib/report.mjs';
import { cleanupTmpRoot, codes, copyExample, makeTmpRoot, readJson, symlinkDir } from './helpers.mjs';

async function run(mutate, prepare) {
  const root = await makeTmpRoot();
  try {
    const { dir } = await copyExample(root);
    const manifest = await readJson(path.join(dir, '.minimax-plugin', 'plugin.json'));
    const result = mutate(manifest);
    const next = result === undefined ? manifest : result;
    if (prepare) await prepare(dir, root);
    const report = createReport();
    const identity = await checkManifest(report, { packageDir: dir, manifest: next });
    return { report, identity };
  } finally {
    await cleanupTmpRoot(root);
  }
}

test('manifest: baseline passes and returns identity', async () => {
  const { report, identity } = await run((m) => m);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(identity, { name: 'hello-miniapp', icon: 'icon.png', features: [] });
});

test('manifest: $schema is an accepted optional string', async () => {
  const { report } = await run((m) => ({ $schema: 'https://example.com/plugin.schema.json', ...m }));
  assert.deepEqual(report.diagnostics, []);
});

test('manifest: unknown field, wrong schemaVersion, bad name, bad version', async () => {
  const { report } = await run((m) => ({ ...m, schemaVersion: 2, name: 'Bad Name', version: '1.0', extra: true }));
  assert.deepEqual(codes(report.diagnostics), [
    'MANIFEST_UNKNOWN_FIELD',
    'MANIFEST_SCHEMA_VERSION',
    'MANIFEST_FIELD_INVALID',
    'MANIFEST_FIELD_INVALID',
  ]);
});

test('manifest: category outside the list is an error', async () => {
  const { report } = await run((m) => ({ ...m, category: 'Utilities' }));
  assert.deepEqual(codes(report.diagnostics), ['MANIFEST_FIELD_INVALID']);
});

test('manifest: empty exampleQueries is a warning; blank entry is an error', async () => {
  const empty = await run((m) => ({ ...m, exampleQueries: [] }));
  assert.deepEqual(codes(empty.report.diagnostics), ['MANIFEST_EXAMPLE_QUERIES_EMPTY']);
  assert.equal(empty.report.diagnostics[0].level, 'warning');
  const blank = await run((m) => ({ ...m, exampleQueries: ['ok', '  '] }));
  assert.deepEqual(codes(blank.report.diagnostics), ['MANIFEST_FIELD_INVALID']);
});

test('manifest: apps entries must match *.app.json; non-empty apps only warns', async () => {
  const bad = await run((m) => ({ ...m, apps: ['foo'] }));
  assert.deepEqual(codes(bad.report.diagnostics, 'error'), ['MANIFEST_REFERENCE_INVALID']);
  const ok = await run((m) => ({ ...m, apps: ['x.app.json'] }));
  assert.deepEqual(codes(ok.report.diagnostics), ['MANIFEST_APPS_IGNORED']);
  assert.equal(ok.report.diagnostics[0].level, 'warning');
});

test('manifest: skills, mcpServers, hooks, hostBindings need matching pattern and existing file', async () => {
  const missing = await run((m) => ({ ...m, skills: ['skills/demo/SKILL.md'], hostBindings: ['bindings/x.binding.json'] }));
  assert.deepEqual(codes(missing.report.diagnostics), ['MANIFEST_REFERENCE_MISSING', 'MANIFEST_REFERENCE_MISSING']);
  const present = await run(
    (m) => ({ ...m, skills: ['skills/demo/SKILL.md'], mcpServers: ['tools.mcp.json'], hooks: ['hooks/a.json'], hostBindings: ['bindings/x.binding.json'] }),
    async (dir) => {
      await mkdir(path.join(dir, 'skills', 'demo'), { recursive: true });
      await writeFile(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# demo\n');
      await writeFile(path.join(dir, 'tools.mcp.json'), '{}\n');
      await mkdir(path.join(dir, 'hooks'), { recursive: true });
      await writeFile(path.join(dir, 'hooks', 'a.json'), '{}\n');
      await mkdir(path.join(dir, 'bindings'), { recursive: true });
      await writeFile(path.join(dir, 'bindings', 'x.binding.json'), '{}\n');
    },
  );
  assert.deepEqual(present.report.diagnostics, []);
  const badPattern = await run((m) => ({ ...m, skills: ['demo/SKILL.md'] }));
  assert.deepEqual(codes(badPattern.report.diagnostics), ['MANIFEST_REFERENCE_INVALID']);
  const duplicate = await run((m) => ({ ...m, hooks: ['hooks/a.json', 'hooks/a.json'] }));
  assert.deepEqual(codes(duplicate.report.diagnostics), ['MANIFEST_REFERENCE_INVALID']);
});

test('manifest: agents are agents/<name>.md files that exist, and report the feature', async () => {
  const present = await run(
    (m) => ({ ...m, agents: ['agents/route-planner.md'] }),
    async (dir) => {
      await mkdir(path.join(dir, 'agents'), { recursive: true });
      await writeFile(path.join(dir, 'agents', 'route-planner.md'), '# route planner\n');
    },
  );
  assert.deepEqual(present.report.diagnostics, []);
  assert.deepEqual(present.identity.features, ['agents']);
  const missing = await run((m) => ({ ...m, agents: ['agents/route-planner.md'] }));
  assert.deepEqual(codes(missing.report.diagnostics), ['MANIFEST_REFERENCE_MISSING']);
  for (const entry of ['agents/Planner.md', 'agents/nested/planner.md', 'planner.md', 'agents/planner.txt']) {
    const bad = await run((m) => ({ ...m, agents: [entry] }));
    assert.deepEqual(codes(bad.report.diagnostics), ['MANIFEST_REFERENCE_INVALID'], entry);
  }
});

test('manifest: hostCapabilities cannot be claimed by a manifest', async () => {
  const { report } = await run((m) => ({ ...m, hostCapabilities: [{ id: 'browser', version: 1 }] }));
  assert.deepEqual(codes(report.diagnostics), ['MANIFEST_UNKNOWN_FIELD']);
});

test('manifest: non-object is a single error', async () => {
  const { report } = await run(() => null);
  assert.deepEqual(codes(report.diagnostics), ['MANIFEST_NOT_OBJECT']);
});

test('manifest: portable path rules reject traversal and Windows reserved names across all path fields', async () => {
  const iconEscape = await run(
    (m) => ({ ...m, icon: '../../secret.png', darkIcon: 'con.png' }),
    async (_dir, root) => {
      await writeFile(path.join(root, 'plugins', 'secret.png'), 'not an image');
    },
  );
  assert.deepEqual(codes(iconEscape.report.diagnostics), ['MANIFEST_FIELD_INVALID', 'MANIFEST_FIELD_INVALID']);
  assert.equal(iconEscape.identity.icon, undefined);
  assert.equal(iconEscape.identity.darkIcon, undefined);
  assert.match(iconEscape.report.diagnostics[0].message, /empty or dot segment/u);
  assert.match(iconEscape.report.diagnostics[1].message, /reserved on Windows/u);

  const refsEscape = await run(
    (m) => ({
      ...m,
      apps: ['../../outside.app.json'],
      mcpServers: ['../../outside.mcp.json'],
      skills: ['skills/../SKILL.md'],
      hooks: ['../../outside.json'],
      hostBindings: ['bindings/../../outside.binding.json'],
      agents: ['agents/../../outside.md'],
    }),
    async (dir, root) => {
      await writeFile(path.join(root, 'plugins', 'outside.app.json'), '{}');
      await writeFile(path.join(root, 'plugins', 'outside.mcp.json'), '{}');
      await writeFile(path.join(root, 'plugins', 'outside.json'), '{}');
      await writeFile(path.join(dir, 'SKILL.md'), '# root');
    },
  );
  assert.deepEqual(codes(refsEscape.report.diagnostics, 'error'), [
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
  ]);

  const reserved = await run((m) => ({
    ...m,
    apps: ['con.app.json'],
    mcpServers: ['prn.mcp.json'],
    skills: ['skills/con/SKILL.md'],
    hooks: ['aux.json'],
    hostBindings: ['bindings/nul.binding.json'],
    agents: ['agents/con.md'],
  }));
  assert.deepEqual(codes(reserved.report.diagnostics, 'error'), [
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
  ]);
  for (const diag of reserved.report.diagnostics.filter((d) => d.level === 'error')) {
    assert.match(diag.message, /reserved on Windows/u);
  }
});

test('manifest: leading/trailing whitespace is rejected on name, version, and path fields while display text stays allowed', async () => {
  const displayOk = await run((m) => ({
    ...m,
    displayName: ' Hello MiniApp ',
    description: ' Demo description ',
    author: ' Tester ',
  }));
  assert.deepEqual(displayOk.report.diagnostics, []);

  const padded = await run(
    (m) => ({
      ...m,
      name: ' hello-miniapp ',
      version: ' 1.0.0 ',
      icon: ' icon.png',
      darkIcon: 'icon.png ',
      apps: [' x.app.json'],
      mcpServers: ['tools.mcp.json '],
      skills: [' skills/demo/SKILL.md'],
      hooks: ['hooks/a.json '],
      hostBindings: [' bindings/x.binding.json'],
      agents: ['agents/helper.md '],
    }),
    async (dir) => {
      await writeFile(path.join(dir, 'tools.mcp.json'), '{}\n');
      await mkdir(path.join(dir, 'skills', 'demo'), { recursive: true });
      await writeFile(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# demo\n');
      await mkdir(path.join(dir, 'hooks'), { recursive: true });
      await writeFile(path.join(dir, 'hooks', 'a.json'), '{}\n');
      await mkdir(path.join(dir, 'bindings'), { recursive: true });
      await writeFile(path.join(dir, 'bindings', 'x.binding.json'), '{}\n');
      await mkdir(path.join(dir, 'agents'), { recursive: true });
      await writeFile(path.join(dir, 'agents', 'helper.md'), '# helper\n');
    },
  );
  assert.deepEqual(codes(padded.report.diagnostics, 'error'), [
    'MANIFEST_FIELD_INVALID',
    'MANIFEST_FIELD_INVALID',
    'MANIFEST_FIELD_INVALID',
    'MANIFEST_FIELD_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
  ]);
  assert.equal(padded.identity.name, undefined);
  assert.equal(padded.identity.icon, undefined);
  assert.equal(padded.identity.darkIcon, undefined);
  for (const diag of padded.report.diagnostics.filter((d) => d.level === 'error')) {
    assert.match(diag.message, /whitespace/u);
  }
});

test('manifest: references traversing an in-package directory symlink are rejected and directories fail cleanly', async () => {
  const linked = await run(
    (m) => ({
      ...m,
      mcpServers: ['mcp/tools.mcp.json'],
      skills: ['skills/demo/SKILL.md'],
      hooks: ['hooks/a.json'],
      hostBindings: ['bindings/x.binding.json'],
      agents: ['agents/helper.md'],
    }),
    async (dir, root) => {
      const outside = path.join(root, 'outside-refs');
      await mkdir(path.join(outside, 'demo'), { recursive: true });
      await writeFile(path.join(outside, 'tools.mcp.json'), '{not-json');
      await writeFile(path.join(outside, 'demo', 'SKILL.md'), '# outside');
      await writeFile(path.join(outside, 'a.json'), '{not-json');
      await writeFile(path.join(outside, 'x.binding.json'), '{not-json');
      await writeFile(path.join(outside, 'helper.md'), '# outside');
      await symlinkDir(outside, path.join(dir, 'mcp'));
      await symlinkDir(outside, path.join(dir, 'skills'));
      await symlinkDir(outside, path.join(dir, 'hooks'));
      await symlinkDir(outside, path.join(dir, 'bindings'));
      await symlinkDir(outside, path.join(dir, 'agents'));
    },
  );
  assert.deepEqual(codes(linked.report.diagnostics), [
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
    'MANIFEST_REFERENCE_INVALID',
  ]);
  for (const diag of linked.report.diagnostics) {
    assert.match(diag.message, /symbolic link/u);
  }

  const dirTarget = await run(
    (m) => ({ ...m, hooks: ['hooks/a.json'] }),
    async (dir) => {
      await mkdir(path.join(dir, 'hooks', 'a.json'), { recursive: true });
    },
  );
  assert.deepEqual(codes(dirTarget.report.diagnostics), ['MANIFEST_REFERENCE_MISSING']);
});
