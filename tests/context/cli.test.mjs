import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../../plugins/imperium-tools/tools/context.mjs';
import { resolveScope } from '../../plugins/imperium-tools/tools/context/policy.mjs';
import { openStore } from '../../plugins/imperium-tools/tools/context/store.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const ID = 'a'.repeat(64);
const OTHER_ID = 'b'.repeat(64);
const ARGS = ['--host', 'codex', '--scope', 'c'.repeat(64)];

test('rejects unrelated, duplicate, and invalid flags before accessing storage', () => {
  const invalid = [
    ['search', ...ARGS, '--query', 'needle', '--id', ID],
    ['list', ...ARGS, '--host=codex'],
    ['list', ...ARGS, '--limit', '11'],
    ['list', ...ARGS, '--limit='],
    ['stats', '--host', 'arbitrary', '--scope', 'c'.repeat(64)],
    ['list', '--host', 'codex', '--scope', '../../elsewhere'],
    ['search', ...ARGS, '--query', '  '],
    ['search', ...ARGS, '--query', 'é'.repeat(257)],
    ['read', ...ARGS, '--id', ID, '--part=-1'],
    ['read', ...ARGS, '--id', ID, '--part', '9007199254740992'],
  ];
  for (const argv of invalid) {
    const result = main(argv, {});
    assert.equal(result.code, 2);
    assert.equal(result.out.status, 'invalid_arguments');
  }
});

test('retrieves retained evidence with locators and distinguishes partial, empty, and missing evidence', (t) => {
  const dir = makeContextTmp('doctrine-context-cli-');
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const env = { CODEX_HOME: dir };
  const scope = resolveScope({ session_id: 'cli-test', cwd: join(dir, 'workspace') }, env, 'codex');
  assert.ok(scope);
  const store = openStore(scope);
  const text = 'milestone committed with register value 4711';
  const bytes = Buffer.byteLength(text);
  const time = Date.now();
  try {
    assert.ok(store.put({ id: ID, tool: 'Bash', time, bytes, chunks: [{ part: 0, start: 8, end: 8, text }] }));
    assert.ok(store.put({ id: OTHER_ID, tool: 'Bash', time: time - 1, bytes, chunks: [{ part: 0, start: 1, end: 1, text }] }));
  } finally {
    store.close();
  }

  const run = (command, ...args) => main([command, '--host', 'codex', '--scope', scope.key, ...args], env);
  const search = run('search', '--query', 'register', '--limit', '1');
  assert.equal(search.code, 0);
  assert.equal(search.out.status, 'partial');
  assert.equal(search.out.matches.length, 1);
  assert.equal(search.out.matches[0].text, text);
  assert.deepEqual(run('search', '--query', 'absentword').out.matches, []);
  assert.equal(run('search', '--query', 'absentword').out.status, 'no_matches');

  const found = run('read', '--id', ID, '--part', '0').out;
  assert.equal(found.status, 'partial');
  assert.deepEqual(found.chunk, { id: ID, part: 0, start: 8, end: 8, text });
  assert.equal(run('read', '--id', ID, '--part', '1').code, 1);

  assert.deepEqual(run('list', '--limit', '1').out.sources.map((source) => source.id), [ID]);
  const summary = run('stats', '--limit', '1').out;
  assert.equal(summary.sources.length, 1);
  assert.deepEqual(summary.retained, { sources: 2, bytes: 2 * bytes, parts: 2 });
  assert.equal(run('forget', '--id', ID).out.status, 'removed');
  assert.equal(run('forget', '--id', ID).code, 1);
  assert.equal(run('forget', '--id', OTHER_ID).out.status, 'removed');
  assert.equal(run('list').out.status, 'empty');
});

function putFixture(t, chunks) {
  const dir = makeContextTmp('doctrine-context-snippets-');
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const env = { CODEX_HOME: dir };
  const scope = resolveScope({ session_id: 'cli-snippets-test', cwd: join(dir, 'workspace') }, env, 'codex');
  assert.ok(scope);
  const store = openStore(scope);
  try {
    for (const { id, text, start, end } of chunks) {
      const bytes = Buffer.byteLength(text);
      assert.ok(store.put({ id, tool: 'Bash', time: Date.now(), bytes, chunks: [{ part: 0, start, end, text }] }));
    }
  } finally {
    store.close();
  }
  return (command, ...args) => main([command, '--host', 'codex', '--scope', scope.key, ...args], env).out;
}

test('search centers a case-insensitive snippet near the tail with UTF-8 and original line locators', (t) => {
  const text = 'préambule\n' + '😀'.repeat(450) + '\ncléFinale 東京\n' + 'Ω'.repeat(35);
  const run = putFixture(t, [{ id: ID, text, start: 10, end: 13 }]);
  const response = run('search', '--query', 'CLÉFINALE', '--limit', '3');
  assert.equal(response.requestedHits, 3);
  assert.equal(response.returnedHits, 1);
  assert.equal(response.omittedHits, 0);
  const [hit] = response.matches;
  assert.equal(hit.id, ID);
  assert.equal(hit.part, 0);
  assert.equal(hit.start, 11);
  assert.equal(hit.end, 13);
  assert.equal(hit.partial, true);
  assert.match(hit.text, /cléFinale 東京/u);
  assert.doesNotMatch(hit.text, /\ufffd/u);
  assert.ok(Buffer.byteLength(hit.text) <= 800);
  assert.ok(hit.omittedBytes.before > 0);
  assert.equal(hit.omittedBytes.after, 0);
  assert.equal(hit.omittedBytes.before + Buffer.byteLength(hit.text), Buffer.byteLength(text));
  assert.equal(run('read', '--id', ID, '--part', '0').chunk.text, text);
});

test('serialized search output stays within 16 KiB and counts hits omitted to fit', (t) => {
  const text = 'needle ' + '\u0001'.repeat(1_000);
  const entries = Array.from({ length: 10 }, (_, index) => ({
    id: index.toString(16).repeat(64), text, start: 1, end: 1,
  }));
  const run = putFixture(t, entries);
  const response = run('search', '--query', 'needle', '--limit', '10');
  assert.equal(response.requestedHits, 10);
  assert.equal(response.returnedHits, response.matches.length);
  assert.ok(response.returnedHits > 0 && response.returnedHits < 10);
  assert.equal(response.returnedHits + response.omittedHits, 10);
  assert.ok(Buffer.byteLength(JSON.stringify(response) + '\n') <= 16 * 1024);
});

test('accent-folded search anchors on the original composed and decomposed tail text', (t) => {
  const prefix = 'unrelated\n' + '😀'.repeat(550) + '\n';
  const composed = prefix + 'café opening time';
  const decomposed = prefix + 'cafe\u0301 closing time';
  const run = putFixture(t, [
    { id: ID, text: composed, start: 20, end: 22 },
    { id: OTHER_ID, text: decomposed, start: 20, end: 22 },
  ]);
  const { matches } = run('search', '--query', 'CAFE');
  const hit = matches.find(({ id }) => id === ID);
  assert.ok(hit);
  assert.equal(hit.anchor, 'accent-folded');
  assert.equal(hit.start, 21);
  assert.equal(hit.end, 22);
  assert.ok(hit.omittedBytes.before > 0);
  assert.match(hit.text, /café opening time/u);
  assert.ok(Buffer.byteLength(hit.text) <= 800);
  const decomposedHit = matches.find(({ id }) => id === OTHER_ID);
  assert.ok(decomposedHit);
  assert.match(decomposedHit.text, /cafe\u0301 closing time/u);
});

test('a stem-only hit preserves the locator and refers to read without an unrelated excerpt', (t) => {
  const text = 'unrelated '.repeat(160) + 'runs';
  const run = putFixture(t, [{ id: ID, text, start: 1, end: 1 }]);
  const { matches } = run('search', '--query', 'running');
  assert.equal(matches.length, 1);
  const [hit] = matches;
  assert.equal(hit.anchor, 'unlocated');
  assert.equal(hit.text, '');
  assert.equal(hit.partial, true);
  assert.equal(hit.omittedBytes.after, Buffer.byteLength(text));
  assert.match(hit.notice, /Use read/u);
  assert.equal(run('read', '--id', hit.id, '--part', String(hit.part)).chunk.text, text);
});
