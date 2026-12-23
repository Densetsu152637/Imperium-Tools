import { fileURLToPath } from 'node:url';
import { evidencePointer } from '../../plugins/imperium-tools/tools/context/pointers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { allowCapture, openScope, resolveScope } from '../../plugins/imperium-tools/tools/context/policy.mjs';
import { openStore } from '../../plugins/imperium-tools/tools/context/store.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const input = { session_id: 'session-a', tool_use_id: 'tool-a', cwd: process.cwd() };
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

function fixture(t) {
  const temp = makeContextTmp('context-policy-');
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  return { temp, env: { DOCTRINE_DATA_DIR: temp } };
}

test('separates storage by host, session, agent and working directory', (t) => {
  const { env } = fixture(t);
  const scope = resolveScope(input, env);
  assert.match(scope.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(resolveScope({ ...input, tool_use_id: 'tool-b' }, env), scope);
  for (const change of [
    { session_id: 'session-b' }, { agent_id: 'agent-b' }, { cwd: path.dirname(input.cwd) },
  ]) {
    assert.notEqual(resolveScope({ ...input, ...change }, env).key, scope.key);
  }
  assert.notEqual(resolveScope(input, env, 'claude').file, scope.file);
  assert.equal(openScope(scope.key, env), null);
  fs.writeFileSync(scope.file, '');
  assert.deepEqual(openScope(scope.key, env), scope);
  assert.equal(openScope(scope.key, env, 'claude'), null);
  assert.equal(openScope('../' + scope.key, env), null);
});

test('Claude hook and shell use the same config-root index without plugin-only state', (t) => {
  const { temp } = fixture(t);
  const shell = { CLAUDE_CONFIG_DIR: path.join(temp, 'claude-config') };
  const pluginData = path.join(temp, 'plugin-private');
  const hook = { ...shell, CLAUDE_PLUGIN_DATA: pluginData };
  const scope = resolveScope(input, hook, 'claude');
  assert.equal(path.dirname(scope.file), path.join(shell.CLAUDE_CONFIG_DIR, 'imperium-tools', 'context-index', 'claude'));
  putFixture(scope, 'a'.repeat(64));
  assert.deepEqual(openScope(scope.key, shell, 'claude'), scope);
  assert.deepEqual(resolveScope(input, shell, 'claude'), scope);
  assert.equal(fs.existsSync(pluginData), false);

  const explicit = resolveScope(input, { ...hook, DOCTRINE_DATA_DIR: temp }, 'claude');
  assert.equal(path.dirname(explicit.file), path.join(temp, 'context-index', 'claude'));
});

test('missing, disabled and in-worktree scopes create no directories', (t) => {
  const { temp, env } = fixture(t);
  assert.equal(resolveScope({ ...input, cwd: undefined }, env), null);
  assert.equal(resolveScope({ ...input, session_id: ' ' }, env), null);
  assert.equal(resolveScope(input, { ...env, DOCTRINE_CONTEXT: ' off ' }), null);
  assert.equal(resolveScope(input, env, 'codex', { create: false }), null);
  assert.equal(resolveScope({ ...input, cwd: temp }, env), null);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('rejects storage reached through a directory link', (t) => {
  const { temp, env } = fixture(t);
  const target = path.join(temp, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(temp, 'context-index'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(resolveScope(input, env), null);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('Windows accepts the private fixture and rejects a configured root outside the profile', {
  skip: process.platform !== 'win32',
}, (t) => {
  const { env } = fixture(t);
  assert.ok(resolveScope(input, env));
  const profile = fs.realpathSync.native(os.userInfo().homedir);
  const sharedRoot = path.join(path.dirname(profile), 'context-policy-shared-fixture');
  assert.equal(resolveScope(input, { DOCTRINE_DATA_DIR: sharedRoot }), null);
});

function putFixture(scope, ...ids) {
  const store = openStore(scope);
  try {
    for (const id of ids) {
      assert.equal(store.put({
        id, tool: 'Bash', time: Date.now(), bytes: 7,
        chunks: [{ part: 0, start: 1, end: 1, text: 'fixture' }],
      }), true);
    }
  } finally {
    store.close();
  }
}

function expire(scope, id, then) {
  const db = new DatabaseSync(scope.file);
  try {
    db.prepare('UPDATE sources SET time = ? WHERE id = ?').run(then, id);
  } finally {
    db.close();
  }
  fs.utimesSync(scope.file, new Date(then), new Date(then));
}

function retained(scope) {
  const db = new DatabaseSync(scope.file, { readOnly: true });
  try {
    const sources = db.prepare('SELECT id FROM sources ORDER BY id').all().map(({ id }) => id);
    const chunks = db.prepare('SELECT source_id FROM chunks ORDER BY source_id').all().map(({ source_id }) => source_id);
    return { sources, chunks };
  } finally {
    db.close();
  }
}

test('prunes expired rows without unlinking databases or discarding fresh rows', (t) => {
  const { env } = fixture(t);
  const now = Date.now();
  const past = now - EIGHT_DAYS_MS;
  t.mock.timers.enable({ apis: ['Date'], now: past });
  const stale = resolveScope(input, env);
  const unrelated = path.join(path.dirname(stale.file), 'unrelated.sqlite');
  const staleId = 'a'.repeat(64);
  const freshId = 'b'.repeat(64);
  t.mock.timers.setTime(now);
  putFixture(stale, staleId, freshId);
  expire(stale, staleId, past);
  fs.writeFileSync(unrelated, 'unrelated');
  fs.utimesSync(unrelated, new Date(past), new Date(past));
  assert.deepEqual(openScope(stale.key, env), stale);

  assert.ok(resolveScope({ ...input, session_id: 'new' }, env));
  assert.equal(fs.existsSync(stale.file), true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated');
  assert.deepEqual(retained(stale), { sources: [freshId], chunks: [freshId] });
});

/** The first clock read starts a claim; every later read reports a claim that took 100 ms, past the old 75 ms budget. */
function slowClaim(t) {
  let reads = 0;
  t.mock.method(performance, 'now', () => (reads++ === 0 ? 0 : 100));
}

test('a claim that takes longer than 75 ms still prunes the claimed scopes', (t) => {
  const { env } = fixture(t);
  const now = Date.now();
  const past = now - EIGHT_DAYS_MS;
  t.mock.timers.enable({ apis: ['Date'], now: past });
  const stale = resolveScope(input, env);
  const staleId = 'a'.repeat(64);
  const freshId = 'b'.repeat(64);
  t.mock.timers.setTime(now);
  putFixture(stale, staleId, freshId);
  expire(stale, staleId, past);

  slowClaim(t);
  assert.ok(resolveScope({ ...input, session_id: 'new' }, env));
  assert.deepEqual(retained(stale), { sources: [freshId], chunks: [freshId] });
});

test('the fair sweep reaches beyond 65 registered scopes despite earlier failures and no-ops', (t) => {
  const { env } = fixture(t);
  const now = Date.now();
  const past = now - EIGHT_DAYS_MS;
  t.mock.timers.enable({ apis: ['Date'], now: past });
  // Passes must not depend on runner speed: every claim below is slow, and the sweep still reaches the last scope.
  slowClaim(t);
  const scopes = Array.from({ length: 68 }, (_, index) => resolveScope({
    ...input, session_id: 'sweep-' + index,
  }, env)).toSorted((left, right) => left.key.localeCompare(right.key));
  const first = scopes[0];
  const target = scopes.at(-1);
  const id = 'c'.repeat(64);
  t.mock.timers.setTime(now);

  putFixture(first, id);
  fs.utimesSync(first.file, new Date(past), new Date(past));
  for (const { file } of scopes.slice(1, -1)) {
    fs.writeFileSync(file, 'invalid');
    fs.utimesSync(file, new Date(past), new Date(past));
  }
  putFixture(target, id);
  expire(target, id, past);

  assert.ok(resolveScope(input, env));
  assert.deepEqual(retained(target), { sources: [id], chunks: [id] });
  for (let pass = 1; pass < scopes.length / 2; pass++) assert.ok(resolveScope(input, env));

  assert.deepEqual(retained(target), { sources: [], chunks: [] });
  assert.deepEqual(retained(first), { sources: [id], chunks: [id] });
  assert.equal(fs.readFileSync(scopes[1].file, 'utf8'), 'invalid');
});

test('registry contention permits an initialized scope while rejecting an unregistered scope', (t) => {
  const { env } = fixture(t);
  const scope = resolveScope(input, env);
  const first = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  putFixture(scope, first);
  const registry = new DatabaseSync(path.join(path.dirname(scope.file), 'sweep.sqlite'));
  try {
    registry.exec('BEGIN IMMEDIATE');
    assert.deepEqual(resolveScope(input, env), scope);
    putFixture(scope, next);
    assert.equal(resolveScope({ ...input, session_id: 'new' }, env), null);
    registry.exec('ROLLBACK');
    assert.deepEqual(resolveScope(input, env), scope);
    assert.equal(registry.prepare('SELECT COUNT(*) AS count FROM sweep WHERE key = ?').get(scope.key).count, 1);
    assert.deepEqual(retained(scope), { sources: [first, next], chunks: [first, next] });
  } finally {
    registry.close();
  }
});

function interruptRegistry(file) {
  const script = [
    "const { DatabaseSync } = process.getBuiltinModule('node:sqlite');",
    "const db = new DatabaseSync(process.argv[1]);",
    "db.exec('PRAGMA cache_size = 2; PRAGMA cache_spill = ON; PRAGMA synchronous = FULL; BEGIN IMMEDIATE');",
    "db.exec('UPDATE sweep SET due = 1; CREATE TABLE spill(payload BLOB)');",
    "db.exec('INSERT INTO spill SELECT zeroblob(8192) FROM sqlite_schema AS a CROSS JOIN sqlite_schema AS b');",
    "process.kill(process.pid, 'SIGKILL');",
  ].join('\n');
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', file], {
    encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(crash.error);
  assert.notEqual(crash.status, 0, crash.stderr);
  assert.ok(fs.existsSync(file + '-journal'), crash.stderr);

  const readOnly = new DatabaseSync(file, { readOnly: true });
  try {
    assert.throws(() => readOnly.prepare('PRAGMA application_id').get(), { errcode: 776 });
  } finally {
    readOnly.close();
  }
}

test('an empty owned registry from interrupted first startup can initialize in place', (t) => {
  const { temp, env } = fixture(t);
  const dir = path.join(temp, 'context-index', 'codex');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'sweep.sqlite');
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });

  const scope = resolveScope(input, env);
  assert.ok(scope);
  const registry = new DatabaseSync(file, { readOnly: true });
  try {
    assert.ok(registry.prepare('SELECT key FROM sweep WHERE key = ?').get(scope.key));
  } finally {
    registry.close();
  }
});

test('an interrupted registry rolls back before registering a new scope', (t) => {
  const { env } = fixture(t);
  const original = resolveScope(input, env);
  const file = path.join(path.dirname(original.file), 'sweep.sqlite');
  const before = new DatabaseSync(file, { readOnly: true });
  let due;
  try {
    due = before.prepare('SELECT due FROM sweep WHERE key = ?').get(original.key).due;
  } finally {
    before.close();
  }

  interruptRegistry(file);
  const next = resolveScope({ ...input, session_id: 'after-interruption' }, env);
  assert.ok(next);
  assert.equal(fs.existsSync(file + '-journal'), false);

  const after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(after.prepare('SELECT due FROM sweep WHERE key = ?').get(original.key).due, due);
    assert.ok(after.prepare('SELECT key FROM sweep WHERE key = ?').get(next.key));
    assert.equal(after.prepare("SELECT name FROM sqlite_schema WHERE name = 'spill'").get(), undefined);
  } finally {
    after.close();
  }
});

test('a hot journal does not authorize recovery of a foreign registry', (t) => {
  const { env } = fixture(t);
  const scope = resolveScope(input, env);
  const file = path.join(path.dirname(scope.file), 'sweep.sqlite');
  const foreign = new DatabaseSync(file);
  try {
    foreign.exec('PRAGMA application_id = 42');
  } finally {
    foreign.close();
  }
  interruptRegistry(file);
  const databaseBytes = fs.readFileSync(file);
  const journalBytes = fs.readFileSync(file + '-journal');

  assert.equal(resolveScope({ ...input, session_id: 'foreign-registry' }, env), null);
  assert.deepEqual(fs.readFileSync(file), databaseBytes);
  assert.deepEqual(fs.readFileSync(file + '-journal'), journalBytes);
});

test('a corrupt registry is preserved while an established scope remains writable', (t) => {
  const { env } = fixture(t);
  const scope = resolveScope(input, env);
  const registry = path.join(path.dirname(scope.file), 'sweep.sqlite');
  const first = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  putFixture(scope, first);

  const original = fs.readFileSync(registry);
  fs.writeFileSync(registry, 'invalid fixture database');
  assert.deepEqual(resolveScope(input, env), scope);
  putFixture(scope, next);
  assert.equal(resolveScope({ ...input, session_id: 'new' }, env), null);
  assert.equal(fs.readFileSync(registry, 'utf8'), 'invalid fixture database');
  assert.deepEqual(retained(scope), { sources: [first, next], chunks: [first, next] });

  fs.writeFileSync(registry, original);
  assert.ok(resolveScope({ ...input, session_id: 'new' }, env));
});

test('an unsafe registry link denies captures even when a scope already exists', (t) => {
  const { temp, env } = fixture(t);
  const scope = resolveScope(input, env);
  putFixture(scope, 'a'.repeat(64));
  const registry = path.join(path.dirname(scope.file), 'sweep.sqlite');
  const linked = path.join(temp, 'linked-registry');
  fs.linkSync(registry, linked);
  assert.equal(resolveScope(input, env), null);
  assert.deepEqual(openScope(scope.key, env), scope);
});

test('capture guards deny likely credentials, binary text and opt-outs', () => {
  assert.equal(allowCapture(input, 'build ok\n\t42 warnings', {}), true);
  assert.equal(allowCapture(input, 'build ok', { CLAUDE_PLUGIN_OPTION_TRIMCHARS: '0' }), false);
  assert.equal(allowCapture({ ...input, tool_use_id: undefined }, 'build ok', {}), false);
  assert.equal(allowCapture(input, 'header\u0000remainder', {}), false);
  assert.equal(allowCapture(input, 'password="fixture-value"', {}), false);
  assert.equal(allowCapture({ ...input, tool_input: { file_path: '/fixtures/.env' } }, 'redacted', {}), false);
});

test('a caller can name the folder of an older index, and every off switch still counts', (t) => {
  const { temp } = fixture(t);
  const config = { CLAUDE_CONFIG_DIR: path.join(temp, 'claude-config') };
  const old = path.join(temp, 'imperium-doctrine');
  const written = resolveScope(input, { ...config, DOCTRINE_DATA_DIR: old }, 'claude');
  putFixture(written, 'b'.repeat(64));
  // Without the setting the new default is used; the old folder is neither read nor touched.
  assert.equal(openScope(written.key, config, 'claude'), null);
  assert.deepEqual(openScope(written.key, { ...config, IMPERIUM_CONTEXT_DIR: old }, 'claude'), written);
  for (const off of [{ IMPERIUM_CONTEXT: 'off' }, { DOCTRINE_CONTEXT: '0' }, { IMPERIUM_CONTEXT_TRIMCHARS: '0' }, { CLAUDE_PLUGIN_OPTION_TRIMCHARS: '0' }]) {
    assert.equal(resolveScope(input, { ...config, ...off }, 'claude'), null, JSON.stringify(off));
  }
  const pointer = evidencePointer(input, { ...config, IMPERIUM_CONTEXT_DIR: old }, 'claude');
  const script = JSON.stringify(fileURLToPath(new URL('../../plugins/imperium-tools/tools/context.mjs', import.meta.url)));
  assert.ok(pointer.includes('node ' + script + ' list --scope ' + written.key));
  assert.ok(pointer.includes('b'.repeat(64)));
});
