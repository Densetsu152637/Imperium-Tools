// Working per forest, on invented plans.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { at, git, good, makeWorld } from './live-helpers.mjs';
import { good as cli, makePlan, node } from './forest-helpers.mjs';
import { items } from './shared-helpers.mjs';
import { add, makePlan as syncPlan, must, refused } from './sync-helpers.mjs';

const ids = (dir, ...more) => JSON.parse(cli(dir, 'ready', '--forests', '--json', ...more)).map((r) => r.id);

/** F1, F2 and F3 write the same file; F4 does not; F5 waits for F4, and F6 for F5. */
function orchard(shareLimit) {
  const shared = ['src/shared.js'];
  return makePlan([
    node('A', { paths: shared }), node('B', { paths: ['src/shared.js'] }), node('C', { paths: ['src'] }),
    node('D', { paths: ['docs/d.md'] }), node('E', { depends: ['D'], paths: ['docs/e.md'] }), node('G', { depends: ['E'], paths: ['docs/g.md'] }),
  ], { forests: { F1: ['A'], F2: ['B'], F3: ['C'], F4: ['D'], F5: ['E'], F6: ['G'] }, ...(shareLimit ? { policy: { forests: { shareLimit } } } : {}) });
}

test('ready --forests keeps the limit of running forests per file, and lists what each unblocks', () => {
  const strict = orchard(1);
  assert.deepEqual(ids(strict), ['F4', 'F1']);
  assert.deepEqual(ids(strict, '--running', 'F2'), ['F4']);
  assert.deepEqual(ids(orchard()), ['F4', 'F1', 'F2', 'F3']);
  assert.deepEqual(ids(orchard(), '--running', 'F1'), ['F4', 'F2', 'F3']);
  assert.deepEqual(ids(orchard(2), '--running', 'F1'), ['F4', 'F2']);
  const [first, second] = JSON.parse(cli(orchard(), 'ready', '--forests', '--running', 'F3', '--json'));
  assert.deepEqual([first.id, first.nodes, first.unblocks, first.chain, first.sharing], ['F4', ['D'], ['F5'], 2, 0]);
  assert.deepEqual([second.id, second.sharing, second.files], ['F1', 1, ['example/orchard:src/shared.js']]);
  assert.match(cli(strict, 'ready'), /forest F4/);
});

const PLAN = [{ id: 'A', acceptance: items('A', 1) }, { id: 'B', depends: ['A'] }, { id: 'C' }, { id: 'D', depends: ['C'] }, { id: 'E' }];
function world(t) {
  const w = makeWorld(t, PLAN);
  const forest = (name, ...members) => good(w.root('forest', 'add', name, ...members, '--if-revision', good(w.any('revision')).revision));
  forest('F1', 'A', 'B');
  forest('F2', 'D');
  forest('F3', 'C', 'E');
  return w;
}

test('claim take --forest covers all members or none; only dependencies outside the forest hold it back', (t) => {
  const w = world(t);
  const refused = w.root('claim', 'take', '--forest', 'F2', '--worktree', w.tree('two'));
  assert.match(refused.error.error, /nothing was taken: D: it waits for C/);
  w.claim('E', 'single');
  const held = w.root('claim', 'take', '--forest', 'F3', '--worktree', w.tree('three'));
  assert.equal(held.error.code, 'claimed');
  assert.deepEqual(good(w.root('claim', 'list')).claims.map((c) => c.node), ['E']);
  const taken = good(w.root('claim', 'take', '--forest', 'F1', '--worktree', w.tree('one')));
  assert.deepEqual([taken.claim.members, taken.claim.branch], [['A', 'B'], 'forest/f1']);
  assert.equal(w.root('claim', 'take', 'A', '--worktree', w.tree('a')).error.code, 'claimed');
});

test('two callers at once get one claim on the forest', async (t) => {
  const w = world(t);
  const take = (name) => w.start(w.code, ['claim', 'take', '--forest', 'F1', '--worktree', w.tree(name), '--plan', '@roadmap', '--as', 'root']);
  const replies = await Promise.all([take('x'), take('y')]);
  assert.equal(replies.filter((r) => r.code === 0).length, 1, JSON.stringify(replies));
  assert.equal(good(w.root('claim', 'list')).claims.length, 1);
});

test('a second agent takes over in the same folder and sees the hand-over note; claim end records every member', (t) => {
  const w = world(t);
  const dir = w.tree('one');
  good(w.root('claim', 'take', '--forest', 'F1', '--worktree', dir, '--holder', 'first'));
  good(w.in(dir, 'update', '--node', 'B', '--status', 'in progress', '--note', 'B half done'));
  w.env.IMPERIUM_PLAN_NOW = at(1);
  good(w.root('claim', 'takeover', '--forest', 'F1', '--worktree', dir, '--holder', 'second', '--note', 'next: finish B', '--force'));
  for (const args of [['update', '--note', 'still here'], ['claim', 'end', '--pr', 'acme/api#7']]) {
    assert.equal(w.in(dir, ...args).error?.code, 'handed-over', args.join(' '));
  }
  const seen = good(w.in(dir, 'claim', 'renew'));
  assert.equal(seen.claim.holder, 'second');
  assert.equal(seen.node.id, 'B');
  assert.match(seen.node.notes, /B half done/);
  good(w.in(dir, 'claim', 'end', '--pr', 'acme/api#7'));
  for (const id of ['A', 'B']) assert.match(w.file(id), /acme\/api#7/);
  assert.equal(good(w.root('claim', 'list')).claims.length, 0);
});

test('complete --forest records the pull request on every member; accept still judges one node at a time', (t) => {
  const p = syncPlan(t, [add('DB-1', '--accept', 'tables'), add('DB-2', '--depends', 'DB-1', '--accept', 'index')]);
  must(p.go('forest', 'add', 'F1', 'DB-1', 'DB-2', '--if-revision', must(p.go('revision')).trim().split('\n')[0]));
  p.github.repo('acme/api').open(1).merge(1);
  must(p.go('sync'));
  for (const id of ['DB-1', 'DB-2']) must(p.go('set', id, 'status', 'in review'));
  refused(p.go('complete', 'DB-1', '--forest', 'F1', '--prs', 'acme/api#1'), /usage: complete --forest/);
  must(p.go('complete', '--forest', 'F1', '--prs', 'acme/api#1'));
  must(p.go('sync'));
  must(p.go('accept', 'DB-1', '--title-covered', 'yes', '--met', '1', '--if-node', p.rev('DB-1')));
  assert.notEqual(JSON.parse(must(p.go('show', 'DB-2', '--json'))).status, 'done');
  must(p.go('accept', 'DB-2', '--title-covered', 'yes', '--met', '1', '--if-node', p.rev('DB-2')));
  assert.equal(JSON.parse(must(p.go('show', 'DB-2', '--json'))).status, 'done');
});

test('a hand-over in the same folder is refused while somebody just worked there', (t) => {
  const w = world(t);
  const dir = w.tree('one');
  const first = good(w.root('claim', 'take', '--forest', 'F1', '--worktree', dir, '--holder', 'first'));
  fs.writeFileSync(path.join(dir, 'half.js'), 'half\n');
  const over = ['claim', 'takeover', '--forest', 'F1', '--worktree', dir, '--holder', 'second', '--note', 'next'];
  assert.equal(w.root(...over).error?.code, 'busy');
  assert.equal(good(w.root('claim', 'list')).claims[0].holder, 'first');
  good(w.root(...over, '--force'));
  assert.equal(w.in(dir, 'update', '--note', 'x').error?.code, 'handed-over');
  const stale = w.any('claim', 'renew', '--token', first.token);
  assert.equal(stale.error?.code, 'claim-ended', JSON.stringify(stale));
  good(w.in(dir, 'claim', 'renew'));
  good(w.in(dir, 'update', '--note', 'second at work'));
});

test('set <member> --pr ends a forest claim only when every open member it covers records that pull request', (t) => {
  const w = world(t);
  good(w.root('claim', 'take', '--forest', 'F1', '--worktree', w.tree('one')));
  const first = w.root('set', 'A', '--pr', 'acme/api#7');
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout + first.stderr, /the claim of .* on forest F1 stays: B does not record acme\/api#7/);
  assert.equal(good(w.root('claim', 'list')).claims.length, 1);
  assert.equal(w.root('claim', 'take', '--forest', 'F1', '--worktree', w.tree('two')).error?.code, 'claimed');
  good(w.root('set', 'B', '--pr', 'acme/api#8'));
  assert.equal(good(w.root('claim', 'list')).claims.length, 1);
  good(w.root('set', 'B', '--pr', 'acme/api#7'));
  assert.equal(good(w.root('claim', 'list')).claims.length, 0);
});

test('after claim reset, reconcile sees the work of a forest on its branch', (t) => {
  const w = world(t);
  const dir = path.join(w.path, 'trees', 'forest');
  git(w.code, 'worktree', 'add', '-q', '-b', 'forest/f1', dir);
  git(w.code, 'branch', 'forest/f3-2');
  git(w.code, 'worktree', 'add', '-q', path.join(w.path, 'trees', 'later'), 'forest/f3-2');
  good(w.root('claim', 'take', '--forest', 'F1', '--worktree', dir));
  good(w.root('claim', 'reset', '--note', 'the store was lost'));
  const asked = w.run(dir, ['claim', 'reconcile', '--plan', '@roadmap', '--as', 'root']);
  assert.equal(asked.code, 1, asked.stderr);
  assert.deepEqual(asked.data.open.map((o) => o.node), ['A', 'B', 'C', 'E']);
  assert.match(asked.data.open[0].hints.join(), /worktree /);
});

test('ready --forests counts a forest at work against the limit, also without a claim', () => {
  const pr = ['example/orchard#1'];
  const two = (first) => makePlan([
    node('A', { paths: ['src/shared.js'], ...first }), node('B', { paths: ['src/shared.js'] }),
  ], { forests: { F1: ['A'], F2: ['B'] }, policy: { forests: { shareLimit: 1 } } });
  assert.deepEqual(ids(two({})), ['F1']);
  assert.deepEqual(ids(two({ status: 'in progress' })), []);
  assert.deepEqual(ids(two({ status: 'in review' })), []);
  assert.deepEqual(ids(two({ status: 'in review', prs: pr })), []);
  // Handed in without a status report: the pull request alone says so.
  assert.deepEqual(ids(two({ prs: pr })), []);
  const half = makePlan([node('A', { prs: pr }), node('B'), node('C')], { forests: { F1: ['A', 'B'], F2: ['C'] } });
  assert.deepEqual(ids(half), ['F2']);
});

test('ready --forests leaves out a forest whose open members all have a pull request that is not closed', (t) => {
  const p = syncPlan(t, [add('DB-1', '--accept', 'tables'), add('DB-2', '--accept', 'index')]);
  const rev = () => must(p.go('revision')).trim().split('\n')[0];
  must(p.go('forest', 'add', 'F1', 'DB-1', '--if-revision', rev()));
  must(p.go('forest', 'add', 'F2', 'DB-2', '--if-revision', rev()));
  p.github.repo('acme/api').open(1).merge(1);
  p.github.repo('acme/api').open(2);
  must(p.go('set', 'DB-1', '--pr', 'acme/api#1'));
  must(p.go('set', 'DB-2', '--pr', 'acme/api#2'));
  must(p.go('sync'));
  assert.deepEqual(JSON.parse(must(p.go('ready', '--forests', '--json'))), []);
});

test('complete --forest is refused, and writes nothing, unless every open member is in review', (t) => {
  const p = syncPlan(t, [add('DB-1', '--accept', 'tables'), add('DB-2', '--accept', 'index'), add('DB-3', '--accept', 'late')]);
  const rev = () => must(p.go('revision')).trim().split('\n')[0];
  must(p.go('forest', 'add', 'F1', 'DB-1', 'DB-2', '--if-revision', rev()));
  p.github.repo('acme/api').open(1).merge(1);
  must(p.go('sync'));
  must(p.go('set', 'DB-1', 'status', 'in review'));
  const complete = () => p.go('complete', '--forest', 'F1', '--prs', 'acme/api#1');
  const before = rev();
  refused(complete(), /DB-2 is pending/);
  must(p.go('set', 'DB-2', 'status', 'blocked', '--if-node', p.rev('DB-2')));
  refused(complete(), /DB-2 is blocked/);
  must(p.go('set', 'DB-2', 'status', 'in review', '--if-node', p.rev('DB-2')));
  // A member added after the forest was built.
  must(p.go('forest', 'move', 'DB-3', '--to', 'F1', '--if-revision', rev()));
  refused(complete(), /DB-3 is pending/);
  assert.notEqual(rev(), before);
  for (const id of ['DB-1', 'DB-2', 'DB-3']) assert.deepEqual(JSON.parse(must(p.go('show', id, '--json'))).prs, []);
});

test('a merged pull request does not hide a pending member with an unmet check or an uncovered title', (t) => {
  for (const verdict of [['--title-covered', 'yes', '--unmet', '1=index is missing'], ['--title-covered', 'no', '--met', '1', '--reason', 'no index']]) {
    const p = syncPlan(t, [add('DB-1', '--accept', 'tables'), add('DB-2', '--accept', 'index')]);
    must(p.go('forest', 'add', 'F1', 'DB-1', 'DB-2', '--if-revision', must(p.go('revision')).trim().split('\n')[0]));
    p.github.repo('acme/api').open(1).merge(1);
    must(p.go('sync'));
    for (const id of ['DB-1', 'DB-2']) must(p.go('set', id, 'status', 'in review'));
    must(p.go('complete', '--forest', 'F1', '--prs', 'acme/api#1'));
    must(p.go('sync'));
    must(p.go('accept', 'DB-1', '--title-covered', 'yes', '--met', '1', '--if-node', p.rev('DB-1')));
    must(p.go('accept', 'DB-2', ...verdict, '--if-node', p.rev('DB-2')));
    must(p.go('set', 'DB-2', 'status', 'pending', '--if-node', p.rev('DB-2')));
    assert.match(must(p.go('ready')), /DB-2/);
    assert.deepEqual(JSON.parse(must(p.go('ready', '--forests', '--json'))).map((r) => r.id), ['F1'], verdict.join(' '));
  }
});
