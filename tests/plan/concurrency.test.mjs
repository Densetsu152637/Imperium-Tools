import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeTmp, REPO_ROOT, TOOLS, rmTmp } from './helpers.mjs';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { takeGuard } from '../../plugins/imperium-tools/tools/plan/store.mjs';

const CLI = path.join(TOOLS, 'plan.mjs');
const IMPORT = ['import-md', path.join(REPO_ROOT, 'tests', 'plan', 'fixture', 'plan.md')];
const TIMEOUT_MS = 20_000;

function command(dir, ...args) {
  const result = run([...args, '--plan', dir, '--json']);
  assert.ok(result.ok, result.error);
  return JSON.parse(result.value);
}

function seed(t) {
  const root = makeTmp('plan-concurrency-');
  t.after(() => rmTmp(root));
  const dir = path.join(root, 'plan');
  command(dir, 'init', '--title', 'Concurrent edits');
  command(dir, 'add', 'A', '--title', 'Original', '--group', 'G1');
  return dir;
}

function revision(dir) {
  const { revision } = command(dir, 'revision');
  assert.match(revision, /^[0-9a-f]{64}$/);
  return revision;
}

// Hold each real CLI process before its entry point until every sibling has started.
const barrier = 'data:text/javascript,' + encodeURIComponent(`
  process.stdout.write('ready');
  await new Promise(resolve => process.stdin.resume().once('end', resolve));
`);

function start(dir, args) {
  const argv = ['--import', barrier, CLI, ...args, '--plan', dir];
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const child = execFile(process.execPath, argv, { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
    ready.resolve(false);
    done.resolve({ code: error ? error.code : 0, stdout, stderr, error });
  });
  child.stdout.once('data', () => ready.resolve(true));
  return { child, ready: ready.promise, done: done.promise };
}

async function race(dir, commands) {
  const jobs = commands.map(args => start(dir, args));
  const ready = await Promise.all(jobs.map(job => job.ready));
  jobs.forEach(job => job.child.stdin.end());
  const results = await Promise.all(jobs.map(job => job.done));
  assert.ok(ready.every(Boolean), JSON.stringify(results));
  results.forEach(result => assert.match(result.stdout, /^ready/));
  return results;
}

test('concurrent edits to separate fields of one node both survive', async t => {
  const dir = seed(t);
  const results = await race(dir, [
    ['set', 'A', 'title', 'Updated'],
    ['set', 'A', 'status', 'in-progress'],
  ]);
  results.forEach(result => assert.equal(result.code, 0, result.stderr));
  const node = command(dir, 'show', 'A');
  assert.deepEqual([node.title, node.status], ['Updated', 'in progress']);
});

test('two guarded writers sharing a revision produce exactly one winner', async t => {
  const dir = seed(t);
  const base = revision(dir);
  const titles = ['First', 'Second'];
  const results = await race(dir, titles.map(title => ['set', 'A', 'title', title, '--if-revision', base]));
  assert.deepEqual(results.map(r => r.code).toSorted(), [0, 1], JSON.stringify(results));
  const winner = results.findIndex(r => r.code === 0);
  assert.match(results[1 - winner].stderr, /stale revision/i);
  assert.equal(command(dir, 'show', 'A').title, titles[winner]);
  assert.notEqual(revision(dir), base);
});

// A writer takes the plan lock once per round. Inside the lock it creates a sentinel exclusively, holds it briefly and
// removes it; a second writer inside the lock at the same moment finds the sentinel and counts an overlap.
const STORE = pathToFileURL(path.join(TOOLS, 'plan', 'store.mjs')).href;
const WRITER = `import fs from 'node:fs';
import { withLock } from ${JSON.stringify(STORE)};
const [dir, rounds] = process.argv.slice(2);
const sentinel = dir + '.critical';
const report = { done: 0, overlaps: 0, errors: [] };
for (let i = 0; i < Number(rounds); i++) {
  const r = withLock(dir, () => {
    try {
      fs.writeFileSync(sentinel, String(process.pid), { flag: 'wx' });
    } catch {
      report.overlaps++;
      return { ok: true, value: null };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    fs.unlinkSync(sentinel);
    report.done++;
    return { ok: true, value: null };
  }, { lockWaitMs: 15000 });
  if (!r.ok) report.errors.push(r.error);
}
process.stdout.write(JSON.stringify(report));
`;

// Both writers wait at the barrier and are released together, so both contend for the dead owner's files.
async function contend(file, dir, rounds) {
  const jobs = [0, 1].map(() => {
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    const argv = ['--import', barrier, file, dir, String(rounds)];
    const child = execFile(process.execPath, argv, { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
      ready.resolve(false);
      done.resolve({ error, stdout, stderr });
    });
    child.stdout.once('data', () => ready.resolve(true));
    return { child, ready: ready.promise, done: done.promise };
  });
  const ready = await Promise.all(jobs.map(job => job.ready));
  jobs.forEach(job => job.child.stdin.end());
  const results = await Promise.all(jobs.map(job => job.done));
  assert.ok(ready.every(Boolean), JSON.stringify(results));
  return results.map(({ error, stdout, stderr }) => {
    assert.equal(error, null, stderr);
    assert.match(stdout, /^ready/);
    return JSON.parse(stdout.slice('ready'.length));
  });
}

for (const [left, names] of [
  ['lock', ['.plan.lock']],
  ['lock and recovery guard', ['.plan.lock', '.plan.lock.reap']],
]) {
  test(`two waiters on a ${left} left by a dead owner never write at the same time`, async t => {
    const dir = seed(t);
    const owner = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
    assert.equal(owner.status, 0);
    const old = new Date(Date.now() - 120000);
    for (const name of names) {
      fs.writeFileSync(path.join(dir, name), `${owner.pid}-dead\n`);
      fs.utimesSync(path.join(dir, name), old, old);
    }
    const file = path.join(path.dirname(dir), 'writer.mjs');
    fs.writeFileSync(file, WRITER);
    const reports = await contend(file, dir, 5);
    for (const report of reports) assert.deepEqual(report.errors, []);
    assert.equal(reports.reduce((sum, r) => sum + r.overlaps, 0), 0, JSON.stringify(reports));
    assert.equal(reports.reduce((sum, r) => sum + r.done, 0), 10);
    const leftovers = fs.readdirSync(dir).filter(name => name.startsWith('.plan.lock'));
    assert.deepEqual(leftovers, [], 'the lock and every guard are removed when both writers finish');
  });
}

// A plan directory holding the recovery guard of a reaper that died long enough ago to be orphaned.
function deadGuard(t) {
  const dir = seed(t);
  const owner = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
  assert.equal(owner.status, 0);
  const guard = path.join(dir, '.plan.lock.reap');
  fs.writeFileSync(guard, `${owner.pid}-dead\n`);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(guard, old, old);
  return { dir, guard };
}

test('a contender arriving between the orphan check and the takeover leaves only one guard holder', t => {
  const { guard } = deadGuard(t);
  let second;
  let changes = 0;
  // The first change is the refused create; the next one is the takeover, so the second contender runs before it.
  const interleave = name => (...args) => {
    if (++changes === 2) second = takeGuard(guard, `${process.pid}-second\n`);
    return fs[name](...args);
  };
  const io = { ...fs, writeFileSync: interleave('writeFileSync'), unlinkSync: interleave('unlinkSync') };
  assert.throws(() => takeGuard(guard, `${process.pid}-first\n`, io));
  assert.equal(fs.readFileSync(second.at(-1), 'utf8'), `${process.pid}-second\n`);
});

test('contenders spelling the plan directory differently claim the same successor guard', t => {
  const { dir, guard } = deadGuard(t);
  const alias = `${dir}-alias`;
  fs.symlinkSync(dir, alias, 'junction');
  takeGuard(guard, `${process.pid}-first\n`);
  assert.throws(() => takeGuard(path.join(alias, path.basename(guard)), `${process.pid}-second\n`), { code: 'EEXIST' });
});

function snapshot(dir) {
  const files = fs.readdirSync(dir, { recursive: true }).filter(name => fs.statSync(path.join(dir, name)).isFile());
  return Object.fromEntries(files.map(name => [name, fs.readFileSync(path.join(dir, name))]));
}

test('invalid guards never fall back to unguarded execution', t => {
  const dir = seed(t);
  const base = revision(dir);
  const before = snapshot(dir);
  const edit = ['set', 'A', 'title', 'Unexpected'];
  for (const args of [
    [...edit, '--if-revision'],
    [...edit, '--if-revision', 'invalid'],
    [...edit, '--if-revision', base, '--if-revision', base],
    ['check', '--if-revision', base],
  ]) {
    const result = run(['--plan', dir, ...args]);
    assert.equal(result.ok, false);
    assert.equal(result.usage, true, result.error);
    assert.deepEqual(snapshot(dir), before);
  }
  const missing = path.join(path.dirname(dir), 'missing');
  const result = run([...IMPORT, '--plan', missing, '--if-revision', base]);
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(missing), false);
});

test('guarded reads never expose an intervening change even if the original state returns', t => {
  const dir = seed(t);
  const base = revision(dir);
  const guard = ['--if-revision', base];
  command(dir, 'set', 'A', 'title', 'Intervening');
  for (const args of [['show', 'A'], ['list'], ['ready'], ['oversplit'], ['render']]) {
    const result = run([...args, '--plan', dir, ...guard]);
    assert.equal(result.ok, false);
    assert.match(result.error, /stale revision/i);
  }
  assert.equal(fs.existsSync(path.join(dir, 'render')), false);
  command(dir, 'set', 'A', 'title', 'Original');
  assert.equal(revision(dir), base);
  assert.equal(command(dir, 'show', 'A', ...guard).title, 'Original');
  command(dir, 'set', 'A', 'title', 'Accepted', ...guard);
  assert.equal(command(dir, 'show', 'A').title, 'Accepted');
});

test('plan metadata invalidates guards and stale edits and imports leave every file intact', t => {
  const dir = seed(t);
  const base = revision(dir);
  command(dir, 'gate', 'add', 'GT', '--group', 'G1', '--if-revision', base);
  const current = revision(dir);
  assert.notEqual(current, base);
  const before = snapshot(dir);
  for (const args of [['set', 'A', 'title', 'Obsolete'], IMPORT]) {
    const result = run([...args, '--plan', dir, '--if-revision', base]);
    assert.equal(result.ok, false);
    assert.match(result.error, /stale revision/i);
    assert.deepEqual(snapshot(dir), before);
  }
  command(dir, ...IMPORT, '--if-revision', current);
  assert.notEqual(revision(dir), current);
});

test('reads and render refuse a partial import and see the committed graph after release', t => {
  const dir = seed(t);
  const out = path.join(dir, 'render');
  const reads = [];
  const io = {
    ...fs,
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (reads.length) return;
      // Pause after publishing the first file. A zero wait makes contention observable without sleeps.
      for (const cmd of ['list', 'revision', 'check', 'render']) {
        reads.push(spawnSync(process.execPath, [CLI, cmd, '--plan', dir], {
          env: { ...process.env, DOCTRINE_PLAN_LOCK_WAIT_MS: '0' },
          encoding: 'utf8', timeout: TIMEOUT_MS,
        }));
      }
    },
  };
  const result = run([...IMPORT, '--plan', dir], { io });
  assert.ok(result.ok, result.error);
  assert.equal(reads.length, 4);
  for (const read of reads) {
    assert.ifError(read.error);
    assert.equal(read.status, 1, read.stderr);
    assert.match(read.stderr, /lock|another writer/i);
    assert.equal(read.stdout, '');
  }
  assert.equal(fs.existsSync(out), false);
  const ids = command(dir, 'list').map(node => node.id);
  assert.ok(ids.includes('A1') && ids.includes('A2'));
  const current = revision(dir);
  command(dir, 'render');
  const md = fs.readFileSync(path.join(out, 'plan.md'), 'utf8');
  assert.match(md, /A1/);
  assert.match(md, /A2/);
  assert.equal(revision(dir), current);
});
