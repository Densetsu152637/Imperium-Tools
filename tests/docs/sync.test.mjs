import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CODE, TRAYS, commit, config, docs, project, read, write } from './helpers.mjs';

const mark = (value) => `<!-- fact:trays -->${value}<!-- /fact -->`;
const files = {
  'src/oven.js': CODE,
  'src/help.js': 'export const help = "up to 4 trays";\n',
  'README.md': `\uFEFF# Trays\r\n\r\nAt most ${mark(4)} and ${mark(12)}; prose keeps its 4.\r\n`,
  'docs/a.md': 'Holds 4 trays per oven.\n',
  'docs.config.json': config({
    facts: {
      trays: {
        ...TRAYS,
        copies: [
          { file: 'docs/a.md', pattern: 'Holds (\\d+) trays' },
          { file: 'src/help.js', pattern: 'up to (\\d+) trays' },
        ],
      },
    },
  }),
};
const SYNCED = `\uFEFF# Trays\r\n\r\nAt most ${mark(8)} and ${mark(8)}; prose keeps its 4.\r\n`;

test('--dry-run shows each change and writes nothing', (t) => {
  const root = project(t, files);
  const result = docs(root, 'sync', '--dry-run');
  assert.equal(result.code, 0);
  assert.match(result.out, /README\.md:3  trays: "4" -> "8"\nREADME\.md:3  trays: "12" -> "8"\ndocs\/a\.md:1  trays: "4" -> "8"\nwould change 3 values/);
  assert.equal(read(root, 'README.md'), files['README.md']);
});

test('sync writes only the copies in documents, keeps the other bytes and is done the second time', (t) => {
  const root = project(t, files);
  const result = docs(root, 'sync');
  assert.match(result.out, /changed 3 values\n1 finding that sync does not change/);
  assert.equal(read(root, 'README.md'), SYNCED);
  assert.equal(read(root, 'docs/a.md'), 'Holds 8 trays per oven.\n');
  assert.equal(read(root, 'src/help.js'), files['src/help.js']);
  commit(root, 'synced');
  assert.match(docs(root, 'sync').out, /^no copy to change\n/);
});

test('sync writes nothing when a target has uncommitted changes, unless told to', (t) => {
  const root = project(t, files);
  write(root, { 'docs/a.md': 'Holds 4 trays per oven. Draft.\n' });
  const refused = docs(root, 'sync');
  assert.equal(refused.code, 2);
  assert.match(refused.err, /nothing written: .*docs\/a\.md/);
  assert.equal(read(root, 'README.md'), files['README.md']);
  assert.equal(docs(root, 'sync', '--allow-dirty').code, 0);
  assert.equal(read(root, 'docs/a.md'), 'Holds 8 trays per oven. Draft.\n');
});

test('sync leaves an ignored line as it is', (t) => {
  const page = `<!-- docs-ignore: the value in release 1 -->\nIt was ${mark(4)}.\n`;
  const root = project(t, { 'src/oven.js': CODE, 'a.md': page, 'docs.config.json': config({ facts: { trays: TRAYS } }) });
  docs(root, 'sync');
  assert.equal(read(root, 'a.md'), page);
});

const trays = (copies) => config({ facts: { trays: { ...TRAYS, copies: copies.map((file) => ({ file, pattern: 'x: (\\d+)' })) } } });
const untouched = (root, paths) => paths.map((path) => read(root, path));
const refused = (root, message, ...args) => {
  const result = docs(root, 'sync', ...args);
  assert.equal(result.code, 2);
  assert.match(result.err, message);
};

test('sync refuses a value it could only half replace', (t) => {
  const root = project(t, { 's.js': 'N = 8.0\nBIG = 1000\n', 'a.md': 'trays: 8 ok\n' });
  const source = (name) => ({ file: 's.js', pattern: `\\b${name} = ([\\d.]+)` });
  write(root, { 'docs.config.json': config({ facts: { n: { source: source('N'), copies: [{ file: 'a.md', pattern: 'trays: (\\d+)' }] } } }) });
  refused(root, /nothing written: after writing, a\.md:1 n would still differ/, '--allow-dirty');
  assert.equal(read(root, 'a.md'), 'trays: 8 ok\n');
  write(root, { 'a.md': 'max 1,000 items\n', 'docs.config.json': config({ facts: { big: { source: source('BIG'), copies: [{ file: 'a.md', pattern: 'max (\\d+)' }] } } }) });
  refused(root, /only part of a value/, '--allow-dirty');
  assert.equal(read(root, 'a.md'), 'max 1,000 items\n');
  for (const text of ['max 1 000 items\n', 'max 8-10 items\n']) {
    write(root, { 'a.md': text });
    refused(root, /only part of a value/, '--allow-dirty');
    assert.equal(read(root, 'a.md'), text);
  }
});

test('sync does not rewrite text that is not UTF-8', (t) => {
  const bytes = Buffer.from('caf\xe9 x: 4\n', 'latin1');
  const root = project(t, { 'src/oven.js': CODE, 'docs.config.json': trays(['a.md']) });
  writeFileSync(join(root, 'a.md'), bytes);
  commit(root, 'latin1');
  refused(root, /a\.md is not valid UTF-8/);
  assert.deepEqual(readFileSync(join(root, 'a.md')), bytes);
});

test('sync writes only tracked files at their real path', (t) => {
  const root = project(t, { 'src/oven.js': CODE, '.gitignore': 'local.md\nlinked\n', 'real/a.md': 'x: 4\n', 'docs.config.json': trays(['local.md']) });
  write(root, { 'local.md': 'x: 4\n' });
  refused(root, /local\.md is not tracked by Git/, '--allow-dirty');
  symlinkSync(join(root, 'real'), join(root, 'linked'), 'junction');
  write(root, { 'docs.config.json': trays(['linked/a.md']), 'real/a.md': 'x: 4\ndirty\n' });
  refused(root, /linked\/a\.md is reached through a link/, '--allow-dirty');
  assert.deepEqual(untouched(root, ['local.md', 'real/a.md']), ['x: 4\n', 'x: 4\ndirty\n']);
  const bare = project(t, { 'src/oven.js': CODE, 'a.md': 'x: 4\n', 'docs.config.json': trays(['a.md']) }, { isGit: false });
  refused(bare, /not tracked by Git/, '--allow-dirty');
});

test('one target that cannot be written means that none is', (t) => {
  const root = project(t, { 'src/oven.js': CODE, 'a.md': 'x: 4\n', 'b.md': 'x: 4\n', 'docs.config.json': trays(['a.md', 'b.md']) });
  chmodSync(join(root, 'b.md'), 0o444);
  t.after(() => existsSync(join(root, 'b.md')) && chmodSync(join(root, 'b.md'), 0o644));
  refused(root, /nothing written: b\.md cannot be written/);
  assert.deepEqual(untouched(root, ['a.md', 'b.md']), ['x: 4\n', 'x: 4\n']);
});
