import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { tick } from './helpers.mjs';

registerHooks({
  resolve: (specifier, context, next) => next(/^\.\.?\/[\w/-]+$/.test(specifier) ? specifier + '.ts' : specifier, context),
});
const { createEditorBridge } = await import('../src/editor-bridge.ts');

function page(t) {
  let cursor = 'a';
  const acks = [];
  const sources = [];
  const editor = {
    document: [{ id: 'a', text: 'typing' }],
    blocksToMarkdownLossy: (blocks) => blocks.map((block) => block.text).join('\n\n'),
    tryParseMarkdownToBlocks: (text) => [{ id: 'n' + text, text }],
    insertBlocks(parsed, ref, where) {
      const index = this.document.findIndex((block) => block.id === ref);
      this.document.splice(where === 'after' ? index + 1 : index, 0, ...parsed);
    },
    getTextCursorPosition: () => ({ block: editor.document.find((block) => block.id === cursor) }),
  };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === '/api/doc/patch-ack') acks.push(body);
    return { ok: true, json: async () => ({}) };
  };
  globalThis.EventSource = class {
    constructor() { sources.push(this); }
    addEventListener(type, listener) { this[type] = listener; }
    close() {}
  };
  const bridge = createEditorBridge(editor, {});
  t.after(() => bridge.dispose());
  const send = async (patch) => {
    sources[0].patch({ data: JSON.stringify({ patch: { docId: 'd1', kind: 'insert', position: 'after', ...patch } }) });
    await tick();
  };
  const type = (text) => { editor.document[0] = { id: 'a', text }; };
  return { bridge, editor, acks, send, type, moveCursor: (id) => { cursor = id; } };
}
const texts = (editor) => editor.document.map((block) => block.text);

test('an insert parked while the user types applies when the user chooses it', async (t) => {
  const { bridge, editor, acks, send, type } = page(t);
  await bridge.start({ docId: 'd1', docPath: 'draft.md' });
  await send({ patchId: 'p1', bnId: 'a', expectInsert: [{ bnId: 'a', markdown: 'typing' }], markdown: 'agent' });
  assert.deepEqual(acks.map((ack) => ack.status), ['APPLIED_DEFERRED']);
  type('typing more');
  await bridge.applyPending('p1');
  assert.deepEqual(texts(editor), ['typing more', 'agent']);
  assert.equal(acks.at(-1).status, 'APPLIED');
});

test('an insert applied at once still refuses an anchor the user changed', async (t) => {
  const { bridge, editor, acks, send, type, moveCursor } = page(t);
  await bridge.start({ docId: 'd1', docPath: 'draft.md' });
  moveCursor(null);
  type('typing more');
  await send({ patchId: 'p1', bnId: 'a', expectInsert: [{ bnId: 'a', markdown: 'typing' }], markdown: 'agent' });
  assert.deepEqual(texts(editor), ['typing more']);
  assert.deepEqual(acks.map((ack) => ack.status), ['BLOCK_MODIFIED_BY_USER']);
});
