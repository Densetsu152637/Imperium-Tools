// plan status: what is left, merged, released and waiting on the owner, read from the plan and the cached facts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { nodeFile } from '../../plugins/imperium-tools/tools/plan/store.mjs';
import { add, makePlan, must, refused, snapshot } from './sync-helpers.mjs';

/** Record, merge and confirm one pull request of a node. */
function land(p, id, number, repo = 'acme/api') {
  p.github.repo(repo).open(number).merge(number);
  must(p.go('set', id, '--pr', `${repo}#${number}`));
  must(p.apply());
  must(p.go('complete', id, '--prs', `${repo}#${number}`, '--if-node', p.rev(id)));
}
const read = (p) => p.json('status');
const node = (p, id) => read(p).nodes.find((n) => n.id === id);
const feature = (p, name) => read(p).features.find((f) => f.feature === name);

test('a merged node whose commit is in no release is merged, not released; unknown until releases are read', (t) => {
  const p = makePlan(t, [add('A')]);
  land(p, 'A', 1);
  must(p.go('sync'));
  assert.deepEqual([node(p, 'A').state, node(p, 'A').release], ['merged', 'unknown']);
  must(p.go('sync', '--releases'));
  assert.deepEqual([node(p, 'A').state, node(p, 'A').release], ['merged', 'not released']);
  assert.equal(feature(p, 'default').version, 'not released');

  p.github.repo('acme/api').release('v1.2.0');
  // A sync that does not read releases must not leave the old "not released" standing.
  must(p.go('sync'));
  assert.equal(node(p, 'A').release, 'unknown');
  must(p.go('sync', '--releases'));
  assert.deepEqual([node(p, 'A').state, node(p, 'A').release], ['released', 'v1.2.0']);
  must(p.go('sync'));
  assert.equal(node(p, 'A').release, 'v1.2.0');
});

test('a feature with one released and one open node is not released', (t) => {
  const p = makePlan(t, [add('A', '--group', 'login'), add('B', '--group', 'login')]);
  land(p, 'A', 1);
  p.github.repo('acme/api').release('v1.0.1');
  must(p.go('sync', '--releases'));
  const got = feature(p, 'login');
  assert.deepEqual([got.left, got.released, got.version], [1, 1, 'not released']);
  land(p, 'B', 2);
  p.github.repo('acme/api').release('v1.0.2');
  must(p.go('sync', '--releases'));
  assert.equal(feature(p, 'login').version, 'v1.0.1, v1.0.2');
});

test('without facts a finished node is done, its release unknown', (t) => {
  const p = makePlan(t, [add('A', '--status', 'done')]);
  assert.deepEqual([node(p, 'A').state, node(p, 'A').release], ['done', 'unknown']);
  assert.equal(feature(p, 'default').version, 'unknown');
});

test('an unfinished decision waits on the owner; a postponed request shows its date and reason until closed', (t) => {
  const p = makePlan(t, [add('D', '--kind', 'decision'), add('R', '--requested', '2026-11-20'), add('W')]);
  must(p.go('set', 'W', 'status', 'owner-deferred'));
  must(p.go('set', 'R', 'status', 'owner-deferred', 'blocked-reason', 'after the release'));
  assert.deepEqual(read(p).waiting.map((n) => n.id), ['D', 'W']);
  assert.deepEqual(read(p).postponed, [{ id: 'R', title: 'Title of R', requested: '2026-11-20', reason: 'after the release' }]);
  // A later edit keeps the reason.
  must(p.go('set', 'R', '--note', 'asked again'));
  assert.equal(read(p).postponed[0].reason, 'after the release');
  const text = must(p.go('status'));
  assert.match(text, /postponed owner requests:\n\s+R\s+2026-11-20\s+after the release\s+Title of R/);
  assert.match(text, /waiting on you:\n\s+D\s+Title of D/);

  must(p.go('set', 'R', 'status', 'pending'));
  assert.deepEqual([read(p).postponed, p.node('R').blockedReason, node(p, 'R').state], [[], '', 'left']);
  must(p.go('set', 'R', 'status', 'done'));
  assert.deepEqual(read(p).postponed, []);
});

test('the date of a request is a real day, can be cleared, and survives merge and split', (t) => {
  const p = makePlan(t, [add('A', '--accept', 'one', '--accept', 'two'), add('B', '--requested', '2026-11-03'), add('C', '--requested', '2026-11-01')]);
  refused(p.go(...add('X', '--requested', '2026-02-30')), /YYYY-MM-DD/);
  refused(p.go('set', 'A', 'requested', 'yesterday'), /YYYY-MM-DD/);
  refused(p.go('list', '--requested', '2026-11-01'), /--requested is not supported by list/);
  must(p.go('merge', 'A', 'B', 'C', '--as', 'A'));
  assert.equal(p.node('A').requested, '2026-11-01');
  must(p.go('split', 'A', '--part', 'P=1', '--if-node', p.rev('A')));
  assert.equal(p.node('P').requested, '2026-11-01');
  must(p.go('set', 'A', 'requested', 'none'));
  assert.equal('requested' in p.node('A'), false);
});

test('a plan without the new field loads unchanged and status writes nothing and asks GitHub nothing', (t) => {
  const p = makePlan(t, [add('A'), add('B', '--status', 'blocked')]);
  land(p, 'A', 1);
  assert.equal(fs.readFileSync(nodeFile(p.dir, 'B'), 'utf8').includes('requested'), false);
  must(p.go('check'));
  const before = snapshot(p.tmp);
  const calls = p.github.calls.length;
  must(p.go('status'));
  must(p.go('status', '--json'));
  assert.deepEqual(snapshot(p.tmp), before);
  assert.equal(p.github.calls.length, calls);
  refused(p.go('status', '--releases'), /--releases is not supported by status/);
});
