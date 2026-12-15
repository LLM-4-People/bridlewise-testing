import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markupWritingSpans } from '../../../scripts/verification/writing-markup.ts';
import { findingsForSpans, writingMatcher } from '../../../../shared/writing/policy.ts';

function findings(path: string, source: string) {
  return findingsForSpans(markupWritingSpans(path, source), writingMatcher());
}

test('router accepts components with neither script owner and skips dynamic user text', () => {
  assert.deepEqual(findings('Component.svelte', '<p>{user.message}</p>'), []);
  assert.deepEqual(findings('Component.svelte', '<button>Open the app</button>'), []);
  assert.deepEqual(findings('Component.svelte', '<button>Open The App</button>'), [{line: 1, rule: 'writing_sentence_case'}]);
});

test('router visits a lone instance script once and rebases its physical source line', () => {
  const source = [
    '<script lang="ts">',
    '// Report — the instance condition.',
    'const count: number = 0;',
    '</script>',
    '<p>{count}</p>'
  ].join('\n');
  assert.deepEqual(findings('Component.svelte', source), [{line: 2, rule: 'writing_em_dash'}]);
});

test('router visits a lone module script once and rebases its physical source line', () => {
  const source = [
    '<script context="module">',
    '// Report — the module condition.',
    'export const count = 0;',
    '</script>',
    '<p>Read the guide.</p>'
  ].join('\n');
  assert.deepEqual(findings('Component.svelte', source), [{line: 2, rule: 'writing_em_dash'}]);
});

test('router handles both script owners independently without duplicate script findings', () => {
  const source = [
    '<script context="module">',
    '// Report — the module condition.',
    'export const count = 0;',
    '</script>',
    '<script lang="ts">',
    '// Report — the instance condition.',
    'const local: number = 1;',
    '</script>',
    '<p>{local}</p>'
  ].join('\n');
  assert.deepEqual(findings('Component.svelte', source), [{line: 2, rule: 'writing_em_dash'}, {line: 6, rule: 'writing_em_dash'}]);
});

test('declared Markdown templates and plain text pages use the same Markdown owner', () => {
  for (const path of ['docs/guide.md.tmpl', 'docs/guide.markdown', 'humans.txt', 'docs/llms.txt']) {
    assert.deepEqual(findings(path, '## Open The App'), [{line: 1, rule: 'writing_sentence_case'}]);
    assert.deepEqual(findings(path, 'Read `literal — bytes` before proceeding.'), []);
  }
});
