import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docs, project, write } from './helpers.mjs';

const GUIDE = `---
title: not a heading
---
# Order book

Orders are kept per day.

## Baking

The oven takes several trays. A sourdough loaf needs a cool proof.

\`\`\`
# not a heading either
sourdough sourdough sourdough
\`\`\`

<!--
## hidden heading
-->

### Sourdough

Feed the starter in the morning.

Delivery
--------

We deliver on Friday.

## Baking

A second section of the same name.
`;

const fixture = (t) =>
  project(t, {
    'docs/guide.md': GUIDE,
    'docs/notes.rst': 'Kitchen\n=======\n\nText.\n\nCleaning\n--------\n\nScrub the hearth stone.\n\nOvens\n^^^^^\n\nLast.\n\nExample::\n\n    Fake\n    ----\n',
    'docs/plain.txt': 'just a line about flour\n',
    'private/secret.md': '# Ignored\n\nzeppelin\n',
    '.gitignore': 'private/\n',
  });

test('outline lists headings with line and size, and leaves out code, comments and front matter', (t) => {
  const out = docs(fixture(t), 'outline', 'docs/guide.md').out;
  assert.equal(
    out,
    [
      'docs/guide.md:4  # Order book  (29 lines)',
      'docs/guide.md:8  ## Baking  (17 lines)',
      'docs/guide.md:21  ### Sourdough  (4 lines)',
      'docs/guide.md:25  ## Delivery  (5 lines)',
      'docs/guide.md:30  ## Baking  (3 lines)',
      '',
    ].join('\n'),
  );
});

test('an outline of a folder that is too long leaves out the deepest headings first, and says so', (t) => {
  const page = (name) => `# ${name}\n\n## ${name} part\n\n### ${name} detail\n\ntext\n`;
  const root = project(t, { 'a.md': page('Alpha'), 'b.md': page('Beta') });
  const fitted = docs(root, 'outline', '--limit', '4').out;
  assert.match(fitted, /a\.md:1 {2}# Alpha/);
  assert.match(fitted, /b\.md:3 {2}## Beta part/);
  assert.doesNotMatch(fitted, /detail/);
  assert.match(fitted, /\[cut: 2 of 6 headings, those below level 2; name a file or folder, or --limit 6 shows all\]/);
  const one = docs(root, 'outline', '--limit', '1').out;
  assert.match(one, /a\.md:1 {2}# Alpha/);
  assert.match(one, /\[cut: 5 of 6 headings, those below level 1 or past the first 1; name a file or folder, or --limit 6 shows all\]/);
  assert.match(docs(root, 'outline', 'a.md', '--limit', '2').out, /\[cut: 1 more headings; --limit 3 shows all\]/);
});

test('the usage text shows that outline takes a file or folder only if wanted', (t) => {
  assert.match(docs(fixture(t), '--help').out, /outline \[<file\|folder>\]/);
});

test('outline reads reStructuredText headings and skips literal blocks', (t) => {
  const out = docs(fixture(t), 'outline', 'docs/notes.rst').out;
  assert.equal(out, 'docs/notes.rst:1  # Kitchen  (19 lines)\ndocs/notes.rst:6  ## Cleaning  (14 lines)\ndocs/notes.rst:11  ### Ovens  (9 lines)\n');
});

test('outline of a folder reads every document that no ignore file excludes', (t) => {
  const out = docs(fixture(t), 'outline').out;
  assert.match(out, /docs\/plain\.txt:1  \(text before the first heading\)  \(1 line\)/);
  assert.match(out, /docs\/notes\.rst:1/);
  assert.doesNotMatch(out, /private/);
});

test('search gives sections with their heading trail and one matching line, a heading before a mention', (t) => {
  const out = docs(fixture(t), 'search', 'sourdough').out.split('\n');
  assert.equal(out[0], 'docs/guide.md:21  Order book > Baking > Sourdough  (4 lines)');
  assert.equal(out[1], '    Feed the starter in the morning.');
  assert.equal(out[2], 'docs/guide.md:8  Order book > Baking  (13 lines)');
  assert.equal(out[3], '    The oven takes several trays. A sourdough loaf needs a cool proof.');
});

test('search counts a rare word for more than a common one', (t) => {
  const root = project(t, {
    'a.md': '# Oven\n\noven oven oven oven\n',
    'b.md': '# B\n\nlevain\n',
    'c.md': '# C\n\noven\n',
    'd.md': '# D\n\noven\n',
  });
  assert.match(docs(root, 'search', 'oven', 'levain').out, /^b\.md:1 /);
});

test('search matches word forms and parts of identifiers, and ignores filler words', (t) => {
  const root = project(t, { 'a.md': '# Settings\n\nSet proofHours before tagging.\n', 'b.md': '# Other\n\nhow do the to\n' });
  for (const query of [['proof'], ['tagged'], ['how', 'do', 'the', 'proofHours']]) {
    const out = docs(root, 'search', ...query).out;
    assert.match(out, /^a\.md:1 /, query.join(' '));
    assert.doesNotMatch(out, /b\.md/, query.join(' '));
  }
});

test('search announces a cut and says what it searched when nothing matches', (t) => {
  const root = project(t, Object.fromEntries([1, 2, 3].map((n) => [`p${n}.md`, '# Page\n\nflour\n'])));
  const cut = docs(root, 'search', 'flour', '--limit', '2').out;
  assert.equal(cut.split('\n').filter((line) => /^p\d/.test(line)).length, 2);
  assert.match(cut, /\[cut: 1 more sections match; add a word, or --limit 3\]/);
  const empty = docs(root, 'search', 'yeast');
  assert.equal(empty.code, 0);
  assert.equal(empty.out, 'no section matches "yeast": searched 3 documents (3 sections) under .; ignored files skipped\n');
});

test('show prints one section with its subsections, by anchor, title or line', (t) => {
  const root = fixture(t);
  const byAnchor = docs(root, 'show', 'docs/guide.md#baking');
  assert.match(byAnchor.out, /^docs\/guide\.md:8-23\n## Baking\n/);
  assert.match(byAnchor.out, /Feed the starter/);
  assert.doesNotMatch(byAnchor.out, /Friday/);
  assert.match(docs(root, 'show', 'docs/guide.md#baking-1').out, /A second section/);
  assert.equal(docs(root, 'show', 'docs/guide.md#Delivery').out, docs(root, 'show', 'docs/guide.md:27').out);
});

test('show answers an unknown heading with the headings there are', (t) => {
  const result = docs(fixture(t), 'show', 'docs/guide.md#brioche');
  assert.equal(result.code, 1);
  assert.match(result.err, /no such section[^]*docs\/guide\.md#sourdough/);
});

test('nothing outside the root is read', (t) => {
  const outer = project(t, { 'inner/a.md': '# Inside\n', 'outside.md': '# Outside\n\nzeppelin\n' });
  for (const args of [['outline', '../outside.md'], ['show', '../outside.md#outside'], ['search', 'zeppelin', '--in', '..']]) {
    const result = docs(outer, ...args, '--root', 'inner');
    assert.equal(result.code, 2, args.join(' '));
    assert.doesNotMatch(result.out, /zeppelin|Outside/);
  }
});

test('control characters from a document do not reach the terminal', (t) => {
  const root = project(t, { 'a.md': '# Title\u001b[2J\n\nflour\u0007\n' });
  assert.doesNotMatch(docs(root, 'search', 'flour').out, /[\u001b\u0007]/);
});

test('a folder without Git is read too, without node_modules', (t) => {
  const root = project(t, {}, { isGit: false });
  write(root, { 'a.md': '# Flour\n', 'node_modules/x/README.md': '# Flour\n' });
  assert.equal(docs(root, 'search', 'flour').out, 'a.md:1  Flour  (1 line)\n');
});

test('wrong use exits 2 with the usage', (t) => {
  const root = project(t);
  for (const args of [[], ['constructor'], ['search'], ['show', 'a.md'], ['outline', '--limit', '0'], ['check', '--nonsense']]) {
    assert.equal(docs(root, ...args).code, 2, args.join(' '));
  }
});

test('search says which words are in no section', (t) => {
  const root = project(t, { 'a.md': '# Page\n\nflour\n' });
  assert.match(docs(root, 'search', 'flour', 'Brioche', 'the').out, /^no section holds: Brioche\na\.md:1 /);
  assert.doesNotMatch(docs(root, 'search', 'flour').out, /no section holds/);
});
