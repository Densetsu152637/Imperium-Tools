import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

const ACL_TIMEOUT_WARNING = 'Doctrine skipped output indexing because the Windows permissions check timed out.';
const ACL_REFUSED_WARNING = 'Doctrine skipped output indexing because Windows could not verify private index permissions.';

test('capture checks Windows permissions once and reports only a fixed warning on rejection', {
  skip: process.platform !== 'win32',
}, (t) => {
  const dir = makeContextTmp();
  t.after(() => rmTmp(dir));
  const env = { IMPERIUM_CONTEXT_DIR: dir };
  const request = input(path.join(dir, 'project'));
  const source = 'ordinary output for this capture\n'.repeat(200);
  const timeout = { error: { code: 'ETIMEDOUT', message: 'private Windows diagnostic' }, status: null };
  const outcomes = [
    () => timeout,
    () => ({ status: 16 }),
    (budget) => budget > 5000 ? { status: 10 } : timeout,
    () => ({ status: 16 }),
  ];
  let attempt = 0;
  const spawn = t.mock.method(childProcess, 'spawnSync', (executable, _args, options) => {
    assert.equal(path.basename(executable).toLowerCase(), 'powershell.exe');
    assert.ok(options.timeout < 10000);
    const outcome = outcomes[attempt];
    attempt += 1;
    return outcome(options.timeout);
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const warnings = [];
  const options = { reportPermissionFailure: (warning) => warnings.push(warning) };
  const captureAttempt = (id) => capture({ ...request, tool_use_id: id }, source, env, 'codex', options);
  const index = path.join(dir, 'context-index', 'codex');

  assert.equal(captureAttempt('timed-out'), null);
  assert.deepEqual(warnings, [ACL_TIMEOUT_WARNING]);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(index), []);

  assert.equal(captureAttempt('untrusted'), null);
  assert.deepEqual(warnings, [ACL_TIMEOUT_WARNING, ACL_REFUSED_WARNING]);
  assert.equal(spawn.mock.callCount(), 2);
  assert.deepEqual(fs.readdirSync(index), []);

  const saved = captureAttempt('slow-and-private');
  assert.ok(saved?.preview.includes('Indexed tool output'));
  assert.equal(warnings.length, 2);
  assert.equal(spawn.mock.callCount(), 3);
  const stores = fs.readdirSync(index);
  assert.ok(stores.some((name) => name.includes(saved.key)));

  assert.equal(captureAttempt('untrusted-after-success'), null);
  assert.deepEqual(warnings, [ACL_TIMEOUT_WARNING, ACL_REFUSED_WARNING, ACL_REFUSED_WARNING]);
  assert.equal(spawn.mock.callCount(), 4);
  assert.deepEqual(fs.readdirSync(index), stores);
});
