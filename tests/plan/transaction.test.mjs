// A process that dies in the middle of a change of several files. Numbers in the names are the acceptance checks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { cliSync, good, items, NEW, OLD, plant } from './shared-helpers.mjs';

const go = (dir, ...args) => cliSync(NEW, dir, ...args);
const txnFile = (dir) => path.join(dir, '.plan.txn.json');
const hash = (text) => createHash('sha256').update(text).digest('hex');
/** Every file of the plan with its text, the lock left out. */
const contents = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).filter((n) => !n.includes('.plan.lock') && fs.statSync(path.join(dir, n)).isFile()).sort()
  .map((n) => [n.split(path.sep).join('/'), fs.readFileSync(path.join(dir, n), 'utf8')]));
const temps = (dir) => Object.keys(contents(dir)).filter((n) => n.endsWith('.tmp'));

/** A plan where merging A, B and C into A rewrites a.json, d.json and plan.json and deletes b.json and c.json. */
const seed = (t) => plant(t, [{ id: 'A', acceptance: items('A', 1) }, { id: 'B', acceptance: items('B', 1) }, { id: 'C' }, { id: 'D', depends: ['B', 'C'] }]);
const MERGE = ['merge', 'A', 'B', 'C', '--as', 'A'];
const STEPS = 3 + 1 + 5; // temporary files, the transaction, renames and deletes

/** Run the merge in a process that is killed right after step `n`, and age its lock so that nobody waits for it. */
function killAfter(dir, n) {
  const script = `import fs from 'node:fs';
import { run } from ${JSON.stringify(pathToFileURL(NEW).href)};
let left = ${n};
const io = { ...fs, onStep: () => { left -= 1; if (left === 0) { process.kill(process.pid, 'SIGKILL'); for (;;); } } };
const r = run([...${JSON.stringify(MERGE)}, '--plan', ${JSON.stringify(dir)}], { io, now: new Date('2026-12-01T00:00:00Z') });
process.stdout.write('finished ' + r.ok);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
  const old = new Date(Date.now() - 60000);
  if (fs.existsSync(path.join(dir, '.plan.lock'))) fs.utimesSync(path.join(dir, '.plan.lock'), old, old);
  return r.stdout;
}
/** The plan as the finished merge leaves it. */
const finished = (t) => {
  const dir = seed(t);
  assert.ok(run([...MERGE, '--plan', dir], { now: new Date('2026-12-01T00:00:00Z') }).ok);
  return contents(dir);
};

test('S1.6 a writer killed after any step leaves a plan that the next command shows whole, before or after', (t) => {
  const after = finished(t);
  const seen = new Set();
  for (let n = 1; n <= STEPS; n += 1) {
    const dir = seed(t);
    const before = contents(dir);
    assert.equal(killAfter(dir, n), '', `step ${n} was reached`);
    assert.equal(fs.existsSync(txnFile(dir)), n >= 4, `step ${n}`);
    const command = n % 2 ? ['show', 'D'] : ['list'];
    const r = go(dir, ...command);
    good(r);
    if (n >= 4) assert.match(r.stderr, n === 4 ? /note: undid a change/ : /note: finished a change/);
    const now = contents(dir);
    const whole = Object.fromEntries(Object.entries(now).filter(([name]) => !name.endsWith('.tmp')));
    assert.deepEqual(whole, n <= 4 ? before : after, `step ${n}`);
    seen.add(n <= 4 ? 'before' : 'after');
    assert.equal(good(go(dir, 'check')).errors, 0);
    good(go(dir, 'set', 'A', '--note', 'next edit'));
    assert.deepEqual([temps(dir), fs.existsSync(txnFile(dir))], [[], false], `step ${n}`);
  }
  assert.equal(seen.size, 2);
  assert.equal(killAfter(seed(t), STEPS + 1), 'finished true'); // there is no further step
});

test('S1.6 a killed repair is repaired as well', (t) => {
  const after = finished(t);
  const dir = seed(t);
  killAfter(dir, 5);
  const txn = JSON.parse(fs.readFileSync(txnFile(dir), 'utf8'));
  const next = txn.files.find((f) => f.temp && fs.existsSync(path.join(dir, f.temp)));
  fs.renameSync(path.join(dir, next.temp), path.join(dir, next.path)); // as far as the first repair came
  good(go(dir, 'list'));
  assert.deepEqual(contents(dir), after);
});

const edits = {
  'by hand': (dir, file) => fs.writeFileSync(path.join(dir, file), fs.readFileSync(path.join(dir, file), 'utf8').replace('"title": "A"', '"title": "Mine"')),
  'by a copy that ignores the transaction': (dir) => assert.equal(cliSync(OLD, dir, 'set', 'A', '--note', 'from the old copy').code, 0),
};
for (const [how, edit] of Object.entries(edits)) {
  test(`S1.7 a file edited ${how} after the crash stops every command until root decides`, (t) => {
    // After step 6 d.json and a.json are new and the rest is old. The old copy cannot work on such a plan, so for it
    // nothing is renamed yet.
    const dir = seed(t);
    killAfter(dir, how === 'by hand' ? 6 : 4);
    edit(dir, 'nodes/a.json');
    const before = contents(dir);
    for (const command of [['show', 'D'], ['list'], ['ready'], ['check'], ['revision'], ['set', 'D', '--note', 'x'], ['dep', 'rm', 'D', 'B'], ['add', 'E', '--title', 'E'], ['render'], ['sync']]) {
      const r = go(dir, ...command);
      assert.equal(r.code, 8, `${command.join(' ')}: ${r.stderr}`);
      assert.match(r.error.error, /nodes\/a\.json.*Nothing was changed.*command repair/);
    }
    const shown = good(go(dir, 'repair'));
    assert.equal(shown.files.find((f) => f.path === 'nodes/a.json').state, 'other');
    assert.equal(go(dir, 'repair', '--keep-current').code, 2);
    assert.deepEqual(contents(dir), before);
    const kept = go(dir, 'repair', '--keep-current', '--note', 'looked at it');
    if (how === 'by hand') { // a.json has taken in B and C, which still exist: check refuses that
      assert.equal(kept.code, 1);
      assert.match(kept.error.error, /does not pass check/);
      assert.deepEqual(contents(dir), before);
      fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8').replace(/"aliases": \[[^\]]*\]/, '"aliases": []'));
      good(go(dir, 'repair', '--keep-current', '--note', 'looked at it'));
    } else good(kept);
    assert.deepEqual([temps(dir), fs.existsSync(txnFile(dir))], [[], false]);
    assert.equal(good(go(dir, 'check')).errors, 0);
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).revisions.at(-1).note, /looked at it/);
    assert.equal(good(go(dir, 'repair')).verdict, 'none');
  });
}

test('S1.7 a missing temporary file of a half-done change stops every command', (t) => {
  const dir = seed(t);
  killAfter(dir, 5);
  fs.rmSync(path.join(dir, temps(dir)[0]));
  const before = contents(dir);
  assert.equal(go(dir, 'list').code, 8);
  assert.deepEqual(contents(dir), before);
});

test('S1.8 a transaction this version cannot trust stops every command and changes nothing', (t) => {
  const entry = { path: 'nodes/a.json', temp: 'nodes/a.json.1.0.tmp', before: hash('x'), after: hash('y') };
  const outside = path.join('..', 'x');
  for (const text of ['{ "format": 1,', '[]', 'null', JSON.stringify({ format: 2, files: [entry] }), JSON.stringify({ format: 1, files: [] }),
    ...[...['../x', 'nodes/../../x', 'C:/x', 'nodes\\a.json', 'nodes/a.json:s', '.plan.lock'].map((bad) => ({ path: bad, temp: `${bad}.1.0.tmp`, before: hash('kept') })),
    ...[{ path: '../x' }, { temp: '../x.1.0.tmp' }, { temp: 'nodes/b.json' }, { temp: null }, { after: null }, { before: 'x' }]]
      .map((bad) => JSON.stringify({ format: 1, files: [{ ...entry, ...bad }] }))]) {
    const dir = seed(t);
    fs.writeFileSync(path.join(dir, outside), 'kept');
    fs.writeFileSync(txnFile(dir), text);
    const before = contents(dir);
    for (const command of [['show', 'A'], ['list'], ['set', 'A', '--note', 'x']]) {
      const r = run([...command, '--plan', dir]);
      assert.deepEqual([r.ok, r.exit], [false, 8], text);
    }
    assert.deepEqual(contents(dir), before);
    assert.equal(run(['repair', '--plan', dir, '--json']).ok, true);
    assert.equal(fs.readFileSync(path.join(dir, outside), 'utf8'), 'kept');
  }
});

test('S1.8 repair --keep-current gives up an unreadable transaction', (t) => {
  const dir = seed(t);
  fs.writeFileSync(txnFile(dir), '{');
  good(go(dir, 'repair', '--keep-current', '--note', 'junk'));
  assert.equal(good(go(dir, 'list')).length, 4);
});

test('a change that fails and cannot be undone leaves its transaction, and the next command ends it', (t) => {
  const dir = seed(t);
  let renames = 0;
  const io = { ...fs, renameSync: (from, to) => {
    if (from.endsWith('.undo.tmp')) throw new Error('disk gone');
    if (++renames === 2) throw new Error('second rename failed');
    fs.renameSync(from, to);
  } };
  const r = run([...MERGE, '--plan', dir], { io, now: new Date('2026-12-01T00:00:00Z') });
  assert.match(r.error, /could not be undone.*next command undoes or finishes/);
  assert.ok(fs.existsSync(txnFile(dir)));
  good(go(dir, 'list'));
  assert.deepEqual(contents(dir), finished(t));
});

test('temporary files of a running process stay', (t) => {
  const dir = seed(t);
  const mine = path.join(dir, 'nodes', `a.json.${process.pid}.7.tmp`);
  const other = path.join(dir, 'nodes', 'a.json.2147483646.0.undo.tmp');
  for (const f of [mine, other]) fs.writeFileSync(f, 'x');
  good(go(dir, 'set', 'A', '--note', 'x'));
  assert.ok(fs.existsSync(mine) && fs.existsSync(other));
});
