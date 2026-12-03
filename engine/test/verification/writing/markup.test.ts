import samples from "./markup-samples.json" with { type: "json" };
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writingFindings } from '../../../scripts/verification/writing-sources.ts';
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


test('standalone SVG titles, descriptions and text runs keep their physical source lines', async () => {
  const path = 'docs/_includes/figures/architecture.svg';
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" aria-labelledby="system-title system-desc">',
    '<title id="system-title">System Overview</title>',
    samples.svg.descriptionElement,
    '<g aria-label="Start Here">',
    '<text>Open <tspan>',
    'The App</tspan></text>',
    '<text>Read the guide.</text>',
    '</g></svg>',
  ];
  const source = lines.join('\r\n');
  const spans = markupWritingSpans(path, source);
  const words = spans.filter(span => /\p{L}/u.test(span.text));
  assert.deepEqual(words.map(({line, kind, text}) => [line, kind, text.trim()]), [
    [3, 'label', 'System Overview'], [4, 'prose', 'Use the cockpit — locally.'],
    [5, 'label', 'Start Here'], [6, 'label', 'Open'], [7, 'label', 'The App'], [8, 'label', 'Read the guide.'],
  ]);
  assert.equal(words[3]!.unit, words[4]!.unit);
  assert.notEqual(words[4]!.unit, words[5]!.unit);
  const file = {path, bytes: Buffer.from(source), addedLines: [{line: 4, text: lines[3]!}]};
  assert.deepEqual(await writingFindings([file]), [{path, line: 4, rule: 'writing_em_dash'}]);
});

test('standalone SVG geometry, references, runtime content and metadata stay out of writing', () => {
  const path = 'docs/_includes/figures/architecture.svg';
  const source = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" aria-labelledby="MACHINE_ID">',
    '<metadata><title>Metadata — Data</title></metadata>',
    '<script>process("Runtime — Data")</script>',
    '<style>.private { content: "Style — Data" }</style>',
    '<foreignObject><p>External — Data</p></foreignObject>',
    '<path id="MACHINE_ID" d="M 0 0 L 7 7" data-label="Geometry — Data"/>',
    '<use href="#MACHINE_ID"/><text>{{ external.value }}</text>',
    '<text>Read <tspan>this <tspan>guide</tspan></tspan></text>',
    '</svg>',
  ].join('\n');
  const spans = markupWritingSpans(path, source).filter(span => /\p{L}/u.test(span.text));
  assert.deepEqual(spans.map(span => [span.line, span.text]), [[8, 'Read this guide']]);
});

test('a Jekyll SVG asset can delegate all of its writing to one included figure', () => {
  const path = 'docs/assets/architecture.svg';
  const source = '---\nlayout: null\n---\n{% include figures/architecture.svg -%}\n';
  assert.deepEqual(markupWritingSpans(path, source), []);
});

test('unsupported XML namespaces in standalone SVG report an unreadable source', async () => {
  const path = 'docs/assets/diagram.svg';
  const namespace = 'http://www.w3.org/2000/svg';
  for (const source of [
    `<s:svg xmlns:s="${namespace}"><s:text>Getting Started</s:text></s:svg>`,
    `<svg xmlns="${namespace}" xmlns:s="${namespace}"><s:text>Getting Started</s:text></svg>`,
    '<svg xmlns="urn:another-namespace"><text>Getting Started</text></svg>',
    '---\nlayout: null\n---\n{% include figures/architecture.svg %} {{ other.image }}',
  ]) {
    assert.deepEqual(await writingFindings([{path, bytes: Buffer.from(source), addedLines: [{line: 1, text: source}]}]),
      [{path, line: 1, rule: 'writing_source_unreadable'}]);
  }
});

test('standalone SVG accepts only XML whitespace and comments beside its document element', async () => {
  const path = 'docs/assets/diagram.svg';
  const root = '<svg xmlns="http://www.w3.org/2000/svg"><title>Getting Started</title></svg>';
  for (const source of ['Outside the drawing' + root, root + 'Outside the drawing', '\u00a0' + root]) {
    assert.deepEqual(await writingFindings([{path, bytes: Buffer.from(source), addedLines: [{line: 1, text: source}]}]),
      [{path, line: 1, rule: 'writing_source_unreadable'}]);
  }
  const allowed = '<?xml version="1.0"?>\r\n<!-- before -->\t' + root + ' \r\n<!-- after -->';
  assert.deepEqual(findings(path, allowed), [{line: 2, rule: 'writing_sentence_case'}]);
});
