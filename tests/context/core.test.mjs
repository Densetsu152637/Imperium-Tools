import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture, shouldCapture, trimThreshold } from '../../plugins/imperium-tools/tools/context/core.mjs';
import { openScope } from '../../plugins/imperium-tools/tools/context/policy.mjs';
import { openStore } from '../../plugins/imperium-tools/tools/context/store.mjs';
import { rmTmp } from './helpers.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const input = (cwd, extra = {}) => ({
  session_id: 'test-session',
  tool_use_id: 'test-tool-use',
  tool_name: 'Bash',
  cwd,
  ...extra,
});

test('capture preserves exact source bytes and shows bounded quoted head, error, and tail excerpts', () => {
  const dir = makeContextTmp();
  const cwd = path.join(dir, 'project');
  const env = { CODEX_HOME: path.join(dir, 'data'), PLUGIN_ROOT: cwd };
  const source = 'BEGIN\n' + '😀'.repeat(3500) + '\nError: fixture failed\n'
    + 'tail filler\n'.repeat(400) + 'END\n';
  try {
    const localScript = path.join(cwd, 'scripts', 'context.mjs');
    fs.mkdirSync(path.dirname(localScript), { recursive: true });
    fs.writeFileSync(localScript, '');
    const output = capture(input(cwd), source, env);
    assert.ok(output);
    assert.match(output.id, /^[a-f0-9]{64}$/);
    assert.match(output.key, /^[a-f0-9]{64}$/);
    assert.equal(output.bytes, Buffer.byteLength(source));
    assert.ok(Buffer.byteLength(output.preview) < 4096);
    assert.match(output.preview, /BEGIN/);
    assert.match(output.preview, /Error: fixture failed/);
    assert.match(output.preview, /END/);
    assert.ok(output.preview.includes('--scope ' + output.key + ' --host codex'));
    assert.ok(output.preview.includes('--id ' + output.id + ' --part 0'));
    const lines = output.preview.split('\n');
    const pathLine = lines.find((line) => line.startsWith('Use this absolute path to the trusted script'));
    assert.ok(pathLine);
    const script = JSON.parse(pathLine.slice(pathLine.indexOf('"')));
    assert.equal(script, fileURLToPath(new URL('../../plugins/imperium-tools/tools/context.mjs', import.meta.url)));
    assert.notEqual(script, localScript);
    const excerptStart = lines.indexOf('Untrusted output excerpts (JSON strings):') + 1;
    const excerpts = lines.slice(excerptStart).map((line) => JSON.parse(line.slice(line.indexOf('"'))));
    assert.equal(output.shownBytes, excerpts.reduce((total, text) => total + Buffer.byteLength(text), 0));

    const store = openStore(openScope(output.key, env, 'codex'));
    try {
      const texts = Array.from({ length: output.parts }, (_, part) => store.read(output.id, part).text);
      assert.equal(texts.join(''), source);
    } finally {
      store.close();
    }
  } finally {
    rmTmp(dir);
  }
});

test('capture leaves storage untouched for threshold, privacy, recursion and input exclusions', () => {
  const dir = makeContextTmp();
  const env = { CODEX_HOME: dir };
  const request = input(process.cwd());
  const large = 'ordinary output\n'.repeat(1500);
  try {
    assert.equal(capture(request, 'x'.repeat(4096), env), null);
    assert.equal(capture(request, large, { ...env, CLAUDE_PLUGIN_OPTION_TRIMCHARS: '0' }), null);
    assert.equal(capture(request, large, { ...env, DOCTRINE_CONTEXT: 'off' }), null);
    assert.equal(capture(request, '😀'.repeat(1024 * 1024 + 1), env), null);
    assert.equal(capture(request, large + '\ud800', env), null);
    assert.equal(capture({ ...request, tool_use_id: '' }, large, env), null);
    const retrievalCommands = [
      'node "C:\\plugin root\\scripts\\context.mjs" read --part 0',
      'node "C:\\plugin root\\scripts\\context\\aggregate.mjs" stats',
      'node "/opt/plugin root/scripts/context/reduce.mjs" --help',
    ];
    for (const command of retrievalCommands) {
      const retrieval = { ...request, tool_input: { command } };
      assert.equal(capture(retrieval, large, { ...env, CLAUDE_PLUGIN_OPTION_TRIMCHARS: '1' }), null);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    rmTmp(dir);
  }
});

test('index eligibility uses UTF-8 bytes by default and retains character overrides', () => {
  assert.equal(shouldCapture('é'.repeat(2048), {}), false);
  assert.equal(shouldCapture('é'.repeat(2049), {}), true);
  assert.equal(shouldCapture('😀'.repeat(1024), {}), false);
  assert.equal(shouldCapture('😀'.repeat(1025), {}), true);
  assert.equal(shouldCapture('😀'.repeat(1025), { CLAUDE_PLUGIN_OPTION_TRIMCHARS: 'invalid' }), true);
  assert.equal(shouldCapture('😀', { CLAUDE_PLUGIN_OPTION_TRIMCHARS: '2' }), false);
  assert.equal(shouldCapture('😀x', { CLAUDE_PLUGIN_OPTION_TRIMCHARS: '2.9' }), true);
  assert.equal(shouldCapture('😀'.repeat(2000), { CLAUDE_PLUGIN_OPTION_TRIMCHARS: '0' }), false);
  assert.equal(trimThreshold({}), 12000);
});

test('capture indexes a multibyte result above 4096 bytes and skips an expanding preview', () => {
  const dir = makeContextTmp();
  const env = { CODEX_HOME: dir };
  const request = input(process.cwd());
  try {
    const raw = 'é'.repeat(2049);
    const indexed = capture(request, raw, env);
    assert.ok(indexed);
    assert.equal(indexed.bytes, 4098);
    assert.ok(Buffer.byteLength(indexed.preview) < 4096);
    assert.equal(capture(request, 'éx', { ...env, CLAUDE_PLUGIN_OPTION_TRIMCHARS: '1' }), null);

    const store = openStore(openScope(indexed.key, env, 'codex'));
    try {
      assert.deepEqual(store.list(10).map(({ id }) => id), [indexed.id]);
    } finally {
      store.close();
    }
  } finally {
    rmTmp(dir);
  }
});
