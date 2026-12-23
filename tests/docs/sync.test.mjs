import assert from 'node:assert/strict';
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

test('sync needs no Git history: a folder without Git is written with --allow-dirty', (t) => {
  const root = project(t, { ...files, 'b.md': 'See `src/gone.js`.\n' }, { isGit: false });
  assert.equal(docs(root, 'sync').code, 2);
  assert.equal(docs(root, 'sync', '--allow-dirty').code, 0);
  assert.equal(read(root, 'README.md'), SYNCED);
});
