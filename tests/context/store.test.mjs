import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openStore, pruneStore } from '../../plugins/imperium-tools/tools/context/store.mjs';
import { rmTmp } from './helpers.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function source(number, time, ...texts) {
  return {
    id: number.toString(16).padStart(64, '0'),
    tool: 'Bash',
    time,
    bytes: Buffer.byteLength(texts.join('')),
    chunks: texts.map((text, part) => ({ part, start: part + 1, end: part + 1, text })),
  };
}

function scopeFor(t) {
  const directory = makeContextTmp();
  t.after(() => rmTmp(directory));
  return { file: join(directory, 'context # store.sqlite') };
}

test('a durable retry keeps the original metadata and one copy of each indexed chunk', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  const evidence = source(1, now - 100, 'imperfect telemetry\n', 'success diagnostic 🛰');
  const store = openStore(scope);
  try {
    assert.equal(store.put(evidence), true);
    assert.equal(store.put({ ...evidence, time: now }), true);
    assert.equal(store.put(source(1, now, 'different evidence')), false);
  } finally {
    store.close();
  }

  const reopened = openStore(scope, { readOnly: true });
  try {
    assert.deepEqual(reopened.list(), [{
      id: evidence.id, tool: 'Bash', bytes: evidence.bytes, time: evidence.time, parts: 2,
    }]);
    assert.deepEqual(reopened.read(evidence.id, 1), { id: evidence.id, ...evidence.chunks[1] });
    assert.deepEqual(reopened.search('diagnostic').map(({ score, ...chunk }) => chunk), [
      { id: evidence.id, ...evidence.chunks[1] },
    ]);
  } finally {
    reopened.close();
  }
});

test('expired chunks disappear from every read path without a subsequent write', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  const stale = source(1, now - WEEK_MS + 1000, 'obsolete endpoint');
  const current = source(2, now, 'current endpoint');
  t.mock.method(Date, 'now', () => now);
  const store = openStore(scope);
  try {
    assert.equal(store.put(stale), true);
    assert.equal(store.put(current), true);
    assert.equal(store.search('endpoint').length, 2);
    Date.now.mock.mockImplementation(() => now + 1000);

    assert.deepEqual(store.list().map(({ id }) => id), [current.id]);
    assert.equal(store.read(stale.id, 0), null);
    assert.deepEqual(store.search('endpoint').map(({ id }) => id), [current.id]);
    assert.deepEqual(store.search('obsolete'), []);
  } finally {
    store.close();
  }
});

test('retention and explicit deletion remove search hits for removed sources', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  const oldest = source(1, now - 1000, 'obsolete alpha');
  const store = openStore(scope);
  try {
    assert.equal(store.put(oldest), true);
    for (let number = 2; number <= 33; number += 1) {
      assert.equal(store.put(source(number, now - 1000 + number, 'healthy beta')), true);
    }
    const newest = store.list()[0];
    assert.equal(store.list(100).length, 32);
    assert.equal(store.read(oldest.id, 0), null);
    assert.deepEqual(store.search('alpha'), []);
    assert.equal(store.remove(newest.id), true);
    assert.equal(store.remove(newest.id), false);
    assert.equal(store.search('beta', 32).some(({ id }) => id === newest.id), false);
    assert.equal(store.list().length, 31);
    const replacement = source(34, now, 'replacement gamma');
    assert.equal(store.put(replacement), true);
    assert.deepEqual(store.search('gamma').map(({ id }) => id), [replacement.id]);
    assert.equal(store.search('beta', 32).some(({ id }) => id === replacement.id), false);
  } finally {
    store.close();
  }
});

test('retention enforces the combined raw-byte budget even below the source-count cap', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  const part = '🛰'.repeat(600);
  const chunks = Array(1450).fill(part);
  const sources = [1, 2, 3, 4, 5].map((number) => source(number, now - 100 + number, ...chunks));
  const store = openStore(scope);
  try {
    for (const evidence of sources) assert.equal(store.put(evidence), true);
    const live = store.list();
    assert.deepEqual(live.map(({ id }) => id), sources.slice(1).reverse().map(({ id }) => id));
    assert.ok(live.reduce((total, { bytes }) => total + bytes, 0) <= 16 * 1024 * 1024);
    assert.equal(store.read(sources[0].id, 0), null);
  } finally {
    store.close();
  }
});

test('a failed write rolls back source metadata, chunk text and both search indexes', (t) => {
  const scope = scopeFor(t);
  const evidence = source(1, Date.now(), 'atomic marker', 'fail this part');
  const writer = openStore(scope);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const probe = new DatabaseSync(scope.file);
  try {
    probe.exec("CREATE TRIGGER reject_second_part BEFORE INSERT ON chunks WHEN NEW.part = 1 " +
      "BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END");
    assert.throws(() => writer.put(evidence), /fixture insert failure/u);
    const reader = openStore(scope, { readOnly: true });
    try {
      assert.deepEqual(reader.list(), []);
      assert.deepEqual(reader.search('atomic'), []);
      assert.equal(reader.read(evidence.id, 0), null);

      probe.exec('DROP TRIGGER reject_second_part');
      assert.equal(writer.put(evidence), true);
      assert.deepEqual(reader.search('atomic').map(({ id }) => id), [evidence.id]);
    } finally {
      reader.close();
    }
  } finally {
    probe.close();
    writer.close();
  }
});

test('opening an absent scope for lookup does not create a database', (t) => {
  const scope = scopeFor(t);
  assert.throws(() => openStore(scope, { readOnly: true }));
  assert.equal(existsSync(scope.file), false);
});

test('pruning rechecks row ages, purges expired evidence and retains the database', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  const expired = source(1, now - WEEK_MS + 1000, 'outdated ledger');
  const live = source(2, now, 'current ledger');
  t.mock.method(Date, 'now', () => now);
  const writer = openStore(scope);
  try {
    assert.equal(writer.put(expired), true);
    assert.equal(writer.put(live), true);
    assert.equal(pruneStore(scope, now + 1000), 1);
    assert.equal(pruneStore(scope, now + 1000), 0);
    assert.equal(existsSync(scope.file), true);
    // Keep the lookup clock at the original time to prove the content was deleted.
    assert.equal(writer.read(expired.id, 0), null);
    assert.deepEqual(writer.search('ledger').map(({ id }) => id), [live.id]);
  } finally {
    writer.close();
  }
});

test('pruning does not create databases or change malformed and foreign files', (t) => {
  const scope = scopeFor(t);
  const now = Date.now();
  assert.throws(() => pruneStore(scope, now));
  assert.equal(existsSync(scope.file), false);

  const foreign = { file: scope.file + '.foreign' };
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(foreign.file);
  try {
    db.exec("PRAGMA user_version = 1; CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES ('keep')");
  } finally {
    db.close();
  }
  const before = readFileSync(foreign.file);
  assert.throws(() => pruneStore(foreign, now));
  assert.deepEqual(readFileSync(foreign.file), before);

  writeFileSync(scope.file, 'not a database');
  assert.throws(() => pruneStore(scope, now));
  assert.equal(readFileSync(scope.file, 'utf8'), 'not a database');
});

test('pruning leaves a busy index and its writer transaction intact', (t) => {
  const scope = scopeFor(t);
  const evidence = source(1, Date.now(), 'keep busy writer evidence');
  const store = openStore(scope);
  try {
    assert.equal(store.put(evidence), true);
  } finally {
    store.close();
  }

  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const writer = new DatabaseSync(scope.file);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(() => pruneStore(scope, evidence.time + WEEK_MS), { errcode: 5 });
    writer.exec('COMMIT');
  } finally {
    writer.close();
  }

  const reader = openStore(scope, { readOnly: true });
  try {
    assert.equal(reader.read(evidence.id, 0)?.text, 'keep busy writer evidence');
  } finally {
    reader.close();
  }
});

test('read-only lookup recovers a hot journal and preserves prior committed evidence', (t) => {
  const scope = scopeFor(t);
  const committed = source(1, Date.now(), 'committed marker');
  const writer = openStore(scope);
  try {
    assert.equal(writer.put(committed), true);
  } finally {
    writer.close();
  }

  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size = 2; PRAGMA cache_spill = ON; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
    db.exec("UPDATE chunks SET text = 'uncommitted marker'; CREATE TABLE spill(payload BLOB)");
    db.exec("INSERT INTO spill SELECT zeroblob(8192) FROM sqlite_schema AS a CROSS JOIN sqlite_schema AS b");
    process.kill(process.pid, 'SIGKILL');
  `, '--', scope.file], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
  assert.ifError(crash.error);
  assert.notEqual(crash.status, 0, crash.stderr);
  assert.ok(existsSync(scope.file + '-journal'), crash.stderr);

  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const interrupted = new DatabaseSync(scope.file, { readOnly: true });
  try {
    assert.throws(() => interrupted.prepare('PRAGMA application_id').get(), { errcode: 776 });
  } finally {
    interrupted.close();
  }

  const reader = openStore(scope, { readOnly: true });
  try {
    assert.equal(reader.read(committed.id, 0)?.text, 'committed marker');
    assert.deepEqual(reader.search('committed').map(({ id }) => id), [committed.id]);
    assert.deepEqual(reader.search('uncommitted'), []);
    assert.throws(() => reader.put(source(2, Date.now(), 'must stay read-only')));
  } finally {
    reader.close();
  }
});
