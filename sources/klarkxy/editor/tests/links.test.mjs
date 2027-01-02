import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyLink } from '../src/links.ts';

test('classifyLink preserves literal # and ? in Markdown filenames', () => {
  const doc = 'H:\\docs\\README.md';
  const ws = 'H:\\docs';

  const csharp = classifyLink('C#-notes.md', doc, ws);
  assert.deepEqual(csharp, {
    kind: 'markdown',
    path: 'H:\\docs\\C#-notes.md',
    hash: '',
    displayName: 'C#-notes.md',
  });

  const csharpWithHash = classifyLink('C#-notes.md#intro', doc, ws);
  assert.deepEqual(csharpWithHash, {
    kind: 'markdown',
    path: 'H:\\docs\\C#-notes.md',
    hash: 'intro',
    displayName: 'C#-notes.md',
  });

  const issue = classifyLink('issue#42.md', doc, ws);
  assert.deepEqual(issue, {
    kind: 'markdown',
    path: 'H:\\docs\\issue#42.md',
    hash: '',
    displayName: 'issue#42.md',
  });

  const question = classifyLink('faq?.md?v=1#top', doc, ws);
  assert.deepEqual(question, {
    kind: 'markdown',
    path: 'H:\\docs\\faq?.md',
    hash: 'top',
    displayName: 'faq?.md',
  });

  const percentEncoded = classifyLink('C%23-notes.md#sec', doc, ws);
  assert.deepEqual(percentEncoded, {
    kind: 'markdown',
    path: 'H:\\docs\\C#-notes.md',
    hash: 'sec',
    displayName: 'C#-notes.md',
  });
});

test('classifyLink preserves literal # in non-Markdown filenames while keeping fragment splitting on normal extensions', () => {
  const doc = 'H:\\docs\\README.md';
  const ws = 'H:\\docs';

  const img = classifyLink('assets/step #1.png', doc, ws);
  assert.deepEqual(img, {
    kind: 'local-file',
    path: 'H:\\docs\\assets\\step #1.png',
    displayName: 'step #1.png',
  });

  const pdf = classifyLink('manual.pdf#page=2', doc, ws);
  assert.deepEqual(pdf, {
    kind: 'local-file',
    path: 'H:\\docs\\manual.pdf',
    displayName: 'manual.pdf',
  });

  const guide = classifyLink('guide.md#sec#2', doc, ws);
  assert.deepEqual(guide, {
    kind: 'markdown',
    path: 'H:\\docs\\guide.md',
    hash: 'sec#2',
    displayName: 'guide.md',
  });
});
