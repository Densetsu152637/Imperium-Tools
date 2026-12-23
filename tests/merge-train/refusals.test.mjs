// The merge train's refusals that need no GitHub: preflight, admission, building a train, waiting and cleaning up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { classify, parseArgs, run } from '../../plugins/imperium-tools/tools/merge-train.mjs';
import { deleteTrain, retireMerged } from '../../plugins/imperium-tools/tools/merge-train/train.mjs';

const PR = { state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: 'H1', isCrossRepository: false, author: { login: 'o' } };

/** git and gh stand-ins for one pull request that would otherwise merge. */
function world({ git = {}, admit = {}, reread = {}, merge = null, mergeCommit = { oid: 'M1' }, extra = [], gate = ['--any-check'], runs = null } = {}) {
  const st = { base: 'B0', log: [], polls: 0 };
  const handle = (cmd, a) => {
    st.log.push([cmd, ...a].join(' '));
    if (cmd === 'git') {
      const key = a[0] === 'rev-parse' ? a[1] : a[0];
      if (key in git) return git[key];
      if (a[0] === 'merge' && merge && a[1] !== '--abort') throw new Error(merge);
      const answers = {
        '--is-inside-work-tree': 'true', FETCH_HEAD: 'H1', HEAD: 'S0', 'origin/main': st.base, remote: 'https://github.com/o/n.git',
        'symbolic-ref': 'work', 'ls-remote': `${st.base}\trefs/heads/main`,
      };
      return answers[key] ?? '';
    }
    if (a[0] === 'pr' && a[1] === 'view') {
      if (a.includes('mergeCommit')) return JSON.stringify({ mergeCommit });
      return JSON.stringify({ ...PR, number: 1, ...(a.includes('state,isDraft,headRefOid') ? reread : admit) });
    }
    if (a[0] === 'pr' && a[1] === 'merge') { st.base = 'M1'; return ''; }
    if (a[0] === 'api' && a[1].includes('/check-runs')) {
      st.polls += 1;
      return JSON.stringify({ name: 'ci', status: 'completed', conclusion: 'success' });
    }
    if (a[0] === 'api' && a[1].includes('/actions/runs')) {
      if (runs === 'fail') throw new Error('HTTP 502');
      return runs ? JSON.stringify(runs) : '';
    }
    return 'B0';
  };
  const tryRun = (cmd, a) => {
    try { return { ok: true, out: handle(cmd, a) }; } catch (e) { return { ok: false, out: e.message }; }
  };
  const o = parseArgs(['--repo', 'o/n', '--base', 'main', '--checkout', '.', ...gate, ...extra, '1']);
  return { st, go: () => run(o, { sh: handle, tryRun, sleep: async () => {} }) };
}
const changes = (st) => st.log.filter((l) => /^(git (push|merge |switch|reset|branch)|gh pr merge)/.test(l));
const published = (st) => st.log.some((l) => /^(git push origin refs|gh pr merge)/.test(l));

test('the stand-in merges when nothing is wrong, after seeing the checks green twice', async () => {
  const w = world();
  assert.deepEqual((await w.go()).merged, [1]);
  assert.equal(w.st.polls, 2);
});

test('preflight refuses a folder that is no worktree, a dirty checkout and another repository', async () => {
  for (const [git, message] of [
    [{ '--is-inside-work-tree': 'false' }, /not a git worktree/],
    [{ status: ' M a' }, /checkout is dirty/],
    [{ remote: 'https://github.com/x/y.git' }, /does not match --repo/],
  ]) {
    const w = world({ git });
    await assert.rejects(w.go(), message);
    assert.deepEqual(changes(w.st), []);
  }
});

test('admission drops closed, draft, wrong-base, fork and foreign-author pull requests', async () => {
  for (const [admit, reason] of [
    [{ state: 'CLOSED' }, /state CLOSED/],
    [{ isDraft: true }, /draft/],
    [{ baseRefName: 'other' }, /targets other/],
    [{ isCrossRepository: true }, /fork/],
    [{ author: { login: 'x' } }, /author x/],
  ]) {
    const w = world({ admit });
    const s = await w.go();
    assert.match(s.dropped[0]?.reason ?? '', reason);
    assert.deepEqual(s.merged, []);
    assert.equal(published(w.st), false);
  }
});

test('a pull request that changed since admission is left out of the train', async () => {
  for (const [setup, reason] of [
    [{ reread: { state: 'CLOSED' } }, /state CLOSED/],
    [{ reread: { isDraft: true } }, /draft/],
    [{ reread: { headRefOid: 'H2' } }, /head moved/],
    [{ merge: 'CONFLICT' }, /merge conflict/],
  ]) {
    const w = world(setup);
    const s = await w.go();
    assert.match(s.dropped[0]?.reason ?? '', reason);
    assert.deepEqual(s.merged, []);
    assert.equal(published(w.st), false);
  }
});

test('a dry run pushes and merges nothing', async () => {
  const w = world({ extra: ['--dry-run'] });
  assert.deepEqual((await w.go()).wouldMerge, [1]);
  assert.equal(published(w.st), false);
});

test('an unreported merge commit stops the run', async () => {
  const s = await world({ mergeCommit: null }).go();
  assert.match(s.stopped?.reason ?? '', /merge commit not reported/);
});

test('retiring after a train leaves a worktree whose head was not merged, and does nothing on a dry run', () => {
  const list = 'worktree /r\nHEAD S0\n\nworktree /w\nHEAD OTHER\nbranch refs/heads/w\n';
  const tryRun = (cmd, a) => ({ ok: true, out: a[0] === 'worktree' && a[1] === 'list' ? list : '' });
  const state = (dryRun) => ({ o: { retire: true, dryRun, checkout: '.', remote: 'origin' }, tryRun, summary: { mergedHeads: { 1: 'H1' }, retired: null } });
  const real = state(false);
  retireMerged(real);
  assert.deepEqual(real.summary.retired.records, []);
  const dry = state(true);
  retireMerged(dry);
  assert.equal(dry.summary.retired, null);
});

test('only a train branch that this run made is ever deleted', () => {
  const calls = [];
  const gitTry = (...a) => calls.push(a);
  for (const [name, created] of [['main', ['main']], ['train/other', []]]) {
    assert.throws(() => deleteTrain({ o: { remote: 'origin' }, gitTry, created: new Set(created) }, name), /refusing to delete/);
  }
  assert.deepEqual(calls, []);
});

test('the base must be the merge commit after the last merge too', async () => {
  const w = world({ git: { 'ls-remote': 'B0\trefs/heads/main' } });
  const s = await w.go();
  assert.match(s.stopped?.reason ?? '', /after the merge/);
});

test('an infrastructure result is named as one', () => {
  const runs = [{ name: 'a', status: 'completed', conclusion: 'cancelled' }, { name: 'b', status: 'completed', conclusion: 'success' }];
  assert.match(classify(runs).reason, /^infrastructure result: a: cancelled/);
});

test('a run without a named gate is refused unless it is asked for, and a dry run needs neither', async () => {
  const bare = world({ gate: [] });
  await assert.rejects(bare.go(), /--require/);
  assert.deepEqual(changes(bare.st), []);
  assert.deepEqual((await world({ gate: ['--require', 'ci'] }).go()).merged, [1]);
  assert.deepEqual((await world({ gate: ['--any-check'] }).go()).merged, [1]);
  assert.deepEqual((await world({ gate: [], extra: ['--dry-run'] }).go()).wouldMerge, [1]);
});

test('a failed query for the workflow runs is an error, and nothing merges', async () => {
  const w = world({ runs: 'fail' });
  const s = await w.go();
  assert.match(s.error ?? '', /could not list the workflow runs/);
  assert.deepEqual(s.merged, []);
  assert.equal(w.st.log.some((l) => l.startsWith('gh pr merge')), false);
});

test('a failed workflow run without a failed check stops the train', async () => {
  const s = await world({ runs: { id: 1, name: 'wf', status: 'completed', conclusion: 'failure' } }).go();
  assert.match(s.stopped?.reason ?? '', /unrecognised result: wf: failure/);
  assert.deepEqual(s.merged, []);
});

test('--retire retires after a run that ends normally, and keeps the checkout it ran in', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'train-retire-')));
  try {
    const [main, train, done] = ['main', 'train', 'done'].map((n) => path.join(dir, n));
    for (const folder of [main, train, done]) fs.mkdirSync(folder);
    const worktrees = [main, train, done].map((p, i) => `worktree ${p}\nHEAD ${i ? 'H1' : 'S0'}\n`).join('\n');
    const w = world({ git: { worktree: worktrees }, extra: ['--retire', '--checkout', train] });
    const s = await w.go();
    assert.deepEqual(s.merged, [1]);
    assert.deepEqual(s.retired.records.map((r) => [path.basename(r.path), r.status]), [['train', 'retained'], ['done', 'retired']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a merge that is only queued is not merged, and nothing of it is retired', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'train-queue-')));
  try {
    const [main, train, open] = ['main', 'train', 'open'].map((n) => path.join(dir, n));
    for (const folder of [main, train, open]) fs.mkdirSync(folder);
    const worktrees = [main, train, open].map((p, i) => `worktree ${p}\nHEAD ${i === 2 ? 'H1' : 'S0'}\n`).join('\n');
    const w = world({ mergeCommit: null, git: { worktree: worktrees }, extra: ['--retire', '--checkout', train] });
    const s = await w.go();
    assert.deepEqual(s.merged, []);
    assert.deepEqual(s.mergedHeads, {});
    assert.deepEqual(s.stopped.notMerged, [1]);
    assert.equal(s.retired, null);
    assert.equal(w.st.log.some((l) => /^git worktree (remove|list)/.test(l)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
