import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, rmTmp } from './helpers.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const REDUCER = path.join(REPO_ROOT, 'plugins', 'imperium-tools', 'tools', 'context', 'reduce.mjs');
const CONTEXT_CLI = path.join(REPO_ROOT, 'plugins', 'imperium-tools', 'tools', 'context.mjs');
const SCOPE_FLAGS = ['--host', 'codex', '--session', 'fixture-session'];

function run(script, flags, { input, env } = {}) {
  const result = spawnSync(process.execPath, [script, ...flags], {
    input,
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, DOCTRINE_CONTEXT: 'off', CLAUDE_PLUGIN_OPTION_TRIMCHARS: '', ...env },
  });
  assert.ifError(result.error);
  return result;
}

function reduce(input, flags = SCOPE_FLAGS, env) {
  return run(REDUCER, flags, { input, env });
}

function fixture(t) {
  const root = makeContextTmp('doctrine-reducer-');
  t.after(() => rmTmp(root));
  const cwd = path.join(root, 'checkout');
  const data = path.join(root, 'plugin-data');
  fs.mkdirSync(cwd);
  fs.mkdirSync(data);
  return { flags: [...SCOPE_FLAGS, '--cwd', cwd], env: { DOCTRINE_DATA_DIR: data, DOCTRINE_CONTEXT: '' } };
}

test('stdin reducer preserves small UTF-8 text exactly', () => {
  const input = '\uFEFFfirst line\r\nsecond line 🌔';
  const { status, stdout, stderr } = reduce(input);
  assert.equal(status, 0);
  assert.equal(stdout, input);
  assert.match(stderr, /not indexed/i);
});

test('stdin reducer passes through exactly 4,096 UTF-8 bytes by default', () => {
  const input = '🌔'.repeat(1024);
  const { status, stdout, stderr } = reduce(input);
  assert.equal(status, 0);
  assert.equal(stdout, input);
  assert.match(stderr, /not indexed/i);
});

test('stdin reducer rejects extra arguments without printing stdin', () => {
  const { status, stdout, stderr } = reduce('fixture', [...SCOPE_FLAGS, 'extra']);
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /Usage:/);
});

test('stdin reducer rejects malformed UTF-8 and binary controls', () => {
  for (const input of [Buffer.from([0xff]), Buffer.from([0x00])]) {
    const { status, stdout, stderr } = reduce(input);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /not indexed/i);
  }
});

test('stdin reducer discloses when large text was not captured without echoing it', () => {
  const { status, stdout, stderr } = reduce('fixture '.repeat(2000));
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /not indexed/i);
  assert.doesNotMatch(stderr, /fixture/);
});

test('stdin reducer preserves text within a raised capture threshold', (t) => {
  const { flags, env } = fixture(t);
  const input = 'a'.repeat(15000);
  const { status, stdout, stderr } = reduce(input, flags, { ...env, CLAUDE_PLUGIN_OPTION_TRIMCHARS: '20000' });
  assert.equal(status, 0);
  assert.equal(stdout, input);
  assert.match(stderr, /not indexed/i);
  assert.deepEqual(fs.readdirSync(env.DOCTRINE_DATA_DIR), []);
});

test('a zero trim threshold disables capture without echoing large text', (t) => {
  const { flags, env } = fixture(t);
  const { status, stdout, stderr } = reduce('🌔'.repeat(1025), flags, {
    ...env,
    CLAUDE_PLUGIN_OPTION_TRIMCHARS: '0',
  });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /disables indexing/i);
  assert.deepEqual(fs.readdirSync(env.DOCTRINE_DATA_DIR), []);
});

test('stdin reducer rejects input above its byte ceiling', () => {
  const { status, stdout, stderr } = reduce(Buffer.alloc(4 * 1024 * 1024 + 1, 'a'));
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /4 MiB limit/);
});

test('stdin reducer indexes large Unicode text and CLI lookup recovers a hidden line', (t) => {
  const { flags, env } = fixture(t);
  const fact = '校正結果 🌔 cinnabar relay verified at 731.25 Hz.';
  const lines = 55;
  const filler = '定常観測 🌊 no changes recorded.\n'.repeat(lines);
  const input = filler + fact + '\n' + filler;
  assert.ok(input.length < 4096 && Buffer.byteLength(input) > 4096);
  const { status, stdout: preview, stderr } = reduce(input, flags, env);
  assert.equal(status, 0, stderr);
  assert.ok(Buffer.byteLength(preview) <= 4601);
  assert.ok(preview.includes('Original UTF-8 bytes: ' + Buffer.byteLength(input)));
  assert.ok(!preview.includes(fact));
  const scope = preview.match(/--scope ([a-f0-9]{64})\b/)?.[1];
  const id = preview.match(/--id ([a-f0-9]{64})\b/)?.[1];
  assert.ok(scope, 'preview must contain the scope key');
  assert.ok(id, 'preview must contain the source ID');

  const lookup = ['--host', 'codex', '--scope', scope];
  const search = run(CONTEXT_CLI, ['search', ...lookup, '--query', 'cinnabar'], { env });
  assert.equal(search.status, 0, search.stderr);
  const results = JSON.parse(search.stdout);
  assert.equal(results.status, 'partial');
  const match = results.matches.find((candidate) => candidate.id === id && candidate.text.includes(fact));
  assert.ok(match, 'search must find the exact hidden line in this source');
  assert.ok(match.start <= lines + 1 && match.end >= lines + 1);

  const read = run(CONTEXT_CLI, ['read', ...lookup, '--id', id, '--part', String(match.part)], { env });
  assert.equal(read.status, 0, read.stderr);
  const result = JSON.parse(read.stdout);
  assert.equal(result.status, 'partial');
  assert.equal(result.chunk.text.split('\n')[lines + 1 - result.chunk.start], fact);
});
