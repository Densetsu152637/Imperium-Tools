// accept, the guard on `set status done`, and the new keys beside the previous release. Numbers are the acceptance checks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { checkCriterionRevision } from '../../plugins/imperium-tools/tools/plan/revision.mjs';
import { REPO_ROOT } from './helpers.mjs';
import { add, makePlan, must, refused, snapshot } from './sync-helpers.mjs';

/** DB-3 with two checks and one merged, recorded pull request; confirmed and synced unless told otherwise. */
function merged(t, { confirm = true, merge = true } = {}) {
  const p = makePlan(t, [add('DB-3', '--status', 'in review', '--accept', 'tables', '--accept', 'index'), add('API-7', '--depends', 'DB-3'), ['set', 'DB-3', '--pr', 'acme/api#1']]);
  p.api = p.github.repo('acme/api').open(1);
  if (merge) p.api.merge(1);
  if (confirm) must(p.go('complete', 'DB-3', '--prs', 'acme/api#1'));
  must(p.go('sync'));
  return p;
}
const checks = (p) => p.node('DB-3').acceptance.map((a) => [a.done, a.evidence ?? null, a.unmet ?? null]);

test('1.16 accept fails for a set that is not confirmed or not merged, and changes nothing', (t) => {
  for (const [options, message] of [[{ confirm: false }, /pr-set/], [{ merge: false }, /dep-open/]]) {
    const p = merged(t, options);
    const before = snapshot(p.dir);
    refused(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1,2', '--title-covered', 'yes'), message);
    assert.deepEqual(snapshot(p.dir), before);
  }
  const unsynced = makePlan(t, [add('DB-3'), ['set', 'DB-3', '--pr', 'acme/api#1'], ['complete', 'DB-3', '--prs', 'acme/api#1']]);
  refused(unsynced.go('accept', 'DB-3', '--title-covered', 'yes'), /run sync.*facts-unavailable/);
});

test('1.16 accept sets done only with every check met and the title covered', (t) => {
  const p = merged(t);
  const evidence = `acme/api#1@${p.api.mergeCommit(1)}`;
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1', '--title-covered', 'yes'));
  assert.deepEqual(checks(p), [[true, evidence, null], [false, null, null]]);
  assert.notEqual(p.node('DB-3').status, 'done');
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '2', '--title-covered', 'no', '--reason', 'views are missing'));
  assert.notEqual(p.node('DB-3').status, 'done');
  assert.equal(p.doc().delivery['DB-3'].titleUncovered, 'views are missing');
  assert.deepEqual(p.ready(), []);
  must(p.go('accept', 'DB-3', '--title-covered', 'yes'));
  assert.equal(p.node('DB-3').status, 'done');
  assert.equal(p.doc().delivery['DB-3'].titleUncovered, undefined);
  assert.deepEqual(p.ready(), ['API-7']);
  refused(p.go('accept', 'DB-3', '--title-covered', 'yes'), /already done/);
});

test('an unmet check blocks the dependents and is shown with its reason until it is met', (t) => {
  const p = merged(t);
  assert.deepEqual(p.ready(), ['API-7']);
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1', '--unmet', '2=no index, on "lookup" = slow', '--title-covered', 'yes'));
  assert.deepEqual(checks(p)[1], [false, null, 'no index, on "lookup" = slow']);
  assert.deepEqual(p.ready(), []);
  assert.match(must(p.go('sync')), /check 2 is recorded as unmet \[dep-unmet\]/);
  assert.match(must(p.go('show', 'DB-3')), /unmet: no index/);
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '2', '--title-covered', 'yes'));
  assert.equal(p.node('DB-3').status, 'done');
});

test('accept refuses an unclear verdict', (t) => {
  const p = merged(t);
  const before = snapshot(p.dir);
  const says = (...args) => p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), ...args);
  refused(says('--met', '1,2'), /--title-covered yes\|no/);
  refused(says('--met', '1,2', '--title-covered', 'maybe'), /--title-covered yes\|no/);
  refused(says('--title-covered', 'no'), /needs --reason/);
  refused(says('--met', '3', '--title-covered', 'yes'), /no check 3/);
  refused(says('--met', '1', '--unmet', '1=x', '--title-covered', 'yes'), /named twice/);
  refused(says('--unmet', '1=', '--title-covered', 'yes'), /needs a reason/);
  refused(says('--unmet', '1', '--title-covered', 'yes'), /must look like/);
  refused(p.go('set', 'DB-3', '--met', '1'), /not supported by set/);
  assert.deepEqual(snapshot(p.dir), before);
});

test('accept refuses work with a suspected revert', (t) => {
  const p = merged(t);
  p.api.push('main', `This reverts commit ${p.api.mergeCommit(1)}.`);
  must(p.go('sync'));
  refused(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1,2', '--title-covered', 'yes'), /revert-suspected/);
});

test('1.17 set status done with an unticked check needs --force and a note', (t) => {
  const p = makePlan(t, [add('DB-3', '--accept', 'tables', '--accept', 'index'), add('DB-4')]);
  const before = snapshot(p.dir);
  for (const extra of [[], ['--force'], ['--note', 'why'], ['--force', '--note', ' '], ['--check', '1', '--if-node', p.rev('DB-3')]]) refused(p.go('set', 'DB-3', 'status', 'done', ...extra), /unticked checks/);
  assert.deepEqual(snapshot(p.dir), before);
  must(p.go('set', 'DB-3', 'status', 'done', '--force', '--note', 'the owner dropped both'));
  assert.equal(p.node('DB-3').status, 'done');
  must(p.go('set', 'DB-4', 'status', 'done'));
});

test('1.18 the previous release accepts the new keys and keeps them through its own edit', (t) => {
  const p = merged(t);
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1', '--unmet', '2=slow', '--title-covered', 'no', '--reason', 'views'));
  const old = (...args) => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tests', 'compat', 'previous', 'plan.mjs'), ...args, '--plan', p.dir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const [delivery, list] = [p.doc().delivery, checks(p)];
  assert.ok(delivery['DB-3'].prs && list[0][1] && list[1][2]);
  assert.equal(JSON.parse(old('check', '--json')).errors, 0);
  const item = { text: 'migration', origin: 'DB-4', done: false };
  const checkoff = { text: 'verified by the worker', by: 'agent', at: '2026-12-01T00:00:00.000Z', pending: true, criterion: checkCriterionRevision(item) };
  p.addNode({ id: 'DB-4', acceptance: [{ ...item, checkoff }] });
  assert.match(old('show', 'DB-4'), /\[ \] migration/);
  old('set', 'DB-4', '--note', 'from the previous release');
  assert.deepEqual(p.node('DB-4').acceptance[0], { text: 'migration', origin: 'DB-4', done: false, checkoff });
  old('set', 'DB-3', '--note', 'from the previous release', 'size', 'large');
  old('gate', 'add', 'G1', '--node', 'API-7');
  assert.deepEqual([p.doc().delivery, checks(p)], [delivery, list]);
  assert.equal(p.json('check').errors, 0);
});

test('accept leaves a copied worker tick open when its criterion was replaced', (t) => {
  const p = merged(t);
  must(p.go('migrate', '--if-revision', p.revision()));
  p.addNode({ id: 'PREVIOUS', status: 'done' });
  const original = { text: 'migration', origin: 'DB-3', done: false, requires: [] };
  const checkoff = { text: 'verified by the worker', by: 'agent', at: '2026-12-01T00:00:00.000Z', pending: true, criterion: checkCriterionRevision(original) };
  for (const revised of [{ text: 'a different migration' }, { requires: [{ producer: 'PREVIOUS' }] }, { origin: 'OTHER' }]) {
    // Model a writer preserving the existing pending record while replacing its criterion.
    const item = { ...original, checkoff, ...revised };
    p.addNode({ id: 'DB-3', status: 'in review', repos: ['acme/api'], prs: ['acme/api#1'], acceptance: [item] });
    const revision = p.rev('DB-3');
    assert.match(must(p.go('show', 'DB-3')), /\[ \].*criterion changed after worker checkoff/);
    assert.match(must(p.go('accept', 'DB-3', '--title-covered', 'yes', '--if-node', revision)), /criterion changed after worker checkoff/);
    assert.deepEqual(p.node('DB-3').acceptance[0], item);
    assert.equal(p.node('DB-3').status, 'in review');
  }
  p.addNode({ id: 'DB-3', status: 'in review', repos: ['acme/api'], prs: ['acme/api#1'], acceptance: [{ ...original, checkoff }] });
  must(p.go('accept', 'DB-3', '--title-covered', 'yes', '--if-node', p.rev('DB-3')));
  assert.equal(p.node('DB-3').status, 'done');
});

test('a tick by hand lifts an unmet mark, and an untick drops the evidence', (t) => {
  const p = merged(t);
  must(p.go('accept', 'DB-3', '--if-node', p.rev('DB-3'), '--met', '1', '--unmet', '2=slow', '--title-covered', 'yes'));
  must(p.go('set', 'DB-3', '--if-node', p.rev('DB-3'), '--check', '2', '--uncheck', '1'));
  assert.deepEqual(checks(p), [[false, null, null], [true, null, null]]);
});

test('check reports a malformed confirmation', (t) => {
  const p = merged(t);
  const doc = p.doc();
  for (const delivery of [[], { 'DB-3': { prs: [] } }, { 'DB-3': { prs: ['x'] } }, { 'DB-3': { reverts: [{ by: 'x' }] } }, { 'DB-3': { titleUncovered: '' } }]) {
    p.writeDoc({ ...doc, delivery });
    assert.ok(p.json('check').errors > 0, JSON.stringify(delivery));
  }
});
