import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HISTORY_FILE } from '../../plugins/imperium-tools/tools/plan/history.mjs';
import { filesIn, git, good, makeWorld } from './live-helpers.mjs';
import { plantAt } from './shared-helpers.mjs';

const NODES = [{ id: 'A' }, { id: 'B' }];
const registration = (w, dir = w.source) => ['live', 'register-primary', '--name', 'roadmap', '--plan', dir, '--as', 'root'];
const registry = (w) => path.join(w.env.IMPERIUM_PLAN_STATE_DIR, 'live.json');
const marker = (root) => path.join(git(root, 'rev-parse', '--absolute-git-dir'), 'plan-live.json');
const stage = (w) => fs.cpSync(w.plan, w.source, { recursive: true });
const absentState = (w) => ({ IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'absent-state') });

function gitState(dir) {
  return ['rev-parse HEAD', 'symbolic-ref HEAD', 'ls-files --stage', 'for-each-ref', 'status --porcelain'].map((cmd) => git(dir, ...cmd.split(' ')));
}

function world(t) {
  const w = makeWorld(t, NODES, { inProcess: {} });
  git(w.repo, 'config', 'user.name', 'Plan Test');
  git(w.repo, 'config', 'user.email', 'plan-test@example.invalid');
  return w;
}

test('the alias and an existing worker claim follow byte-identical primary registration on main', (t) => {
  const w = world(t);
  const worker = w.claim('A');
  good(w.in(worker, 'update', '--note', 'before registration'));
  const tokenFile = path.join(git(worker, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  const token = fs.readFileSync(tokenFile);
  const oldPlan = filesIn(w.plan);
  const oldMarker = fs.readFileSync(marker(w.liveDir));
  const [key] = Object.keys(JSON.parse(fs.readFileSync(registry(w), 'utf8')).plans);
  const oldHead = git(w.liveDir, 'rev-parse', 'HEAD');

  // A file with no edit records differs on main. The prior detached baseline still applies after registration.
  const nextB = path.join(w.source, 'nodes', 'b.json');
  const b = JSON.parse(fs.readFileSync(nextB, 'utf8'));
  fs.writeFileSync(nextB, JSON.stringify({ ...b, notes: 'different audit baseline' }));
  git(w.repo, 'add', nextB);
  git(w.repo, 'commit', '-qm', 'primary baseline differs');
  stage(w);
  const gitBefore = gitState(w.repo);
  const registered = good(w.in(w.repo, ...registration(w)));

  assert.equal(registered.mode, 'primary');
  assert.equal(registered.base, 'main');
  assert.equal(registered.branch, 'refs/heads/main');
  assert.equal(registered.auditBase, oldHead);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(registry(w), 'utf8')).plans), [key]);
  assert.deepEqual(gitState(w.repo), gitBefore);
  assert.deepEqual(filesIn(w.source), oldPlan);
  assert.deepEqual(fs.readFileSync(marker(w.liveDir)), oldMarker);

  const currentMarker = JSON.parse(fs.readFileSync(marker(w.repo), 'utf8'));
  assert.equal(currentMarker.format, 2);
  assert.equal(currentMarker.planKey, key);
  assert.equal(Object.hasOwn(currentMarker, 'key'), false);
  assert.deepEqual(good(w.in(w.repo, ...registration(w))), registered);
  assert.match(w.node('A').notes, /before registration/);
  good(w.root('history', '--verify'));

  good(w.in(worker, 'claim', 'renew'));
  good(w.in(worker, 'update', '--note', 'from the existing claim'));
  assert.match(w.node('A').notes, /from the existing claim/);
  assert.deepEqual(fs.readFileSync(tokenFile), token);
  assert.deepEqual(filesIn(w.plan), oldPlan);
  good(w.root('history', '--verify'));
});

test('registration leaves the old registry and source active when staged graph, history or checkout fails validation', (t) => {
  const w = world(t);
  stage(w);
  const state = fs.readFileSync(registry(w));
  const errors = () => w.in(w.repo, ...registration(w)).error.error;
  const history = path.join(w.source, HISTORY_FILE);
  fs.appendFileSync(history, 'different\n');
  assert.match(errors(), /history\.jsonl differs/);
  stage(w);
  fs.appendFileSync(path.join(w.source, 'nodes', 'a.json'), '\n');
  assert.match(errors(), /nodes\/a\.json differs/);
  stage(w);
  fs.writeFileSync(path.join(w.source, '.plan.txn.json'), '{}');
  assert.match(errors(), /interrupted plan transaction/);
  assert.equal(fs.existsSync(path.join(w.source, '.plan.txn.json')), true);
  fs.unlinkSync(path.join(w.source, '.plan.txn.json'));

  const worker = path.join(w.path, 'branch-copy');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'elsewhere', worker);
  const linked = path.join(worker, 'docs', 'roadmap');
  assert.match(w.in(worker, ...registration(w, linked)).error.error, /needs the primary Git checkout/);
  const other = path.join(w.repo, 'docs', 'different');
  fs.cpSync(w.plan, other, { recursive: true });
  assert.match(w.in(w.repo, ...registration(w, other)).error.error, /same origin and plan path/);

  assert.equal(fs.existsSync(marker(w.repo)), false);
  assert.deepEqual(fs.readFileSync(registry(w)), state);
  good(w.root('set', 'A', '--note', 'source still active'));
  assert.match(w.node('A').notes, /source still active/);
});

test('only the matching primary marker and branch allow canonical writes, even without all graph files', (t) => {
  const w = world(t);
  stage(w);
  good(w.in(w.repo, ...registration(w)));
  const markerFile = marker(w.repo);
  const saved = fs.readFileSync(markerFile, 'utf8');
  const original = JSON.parse(saved);
  for (const [field, wrong] of [['planKey', 'incorrect'], ['branch', 'refs/heads/side'], ['plan', w.plan]]) {
    fs.writeFileSync(markerFile, JSON.stringify({ ...original, [field]: wrong }));
    assert.equal(w.root('set', 'A', '--note', 'refused').error.code, 'live-unmarked');
  }
  fs.writeFileSync(markerFile, saved);
  git(w.repo, 'checkout', '-qb', 'side');
  assert.match(w.root('set', 'A', '--note', 'refused').error.error, /must be on main/);
  git(w.repo, 'checkout', '-q', 'main');

  const doc = path.join(w.source, 'plan.json');
  fs.renameSync(doc, `${doc}.saved`);
  assert.match(w.in(w.repo, 'init', '--title', 'refused', '--plan', w.source, '--as', 'root').error.error, /registered at .*but no plan is there/);
  assert.equal(fs.existsSync(doc), false);
  fs.renameSync(w.source, `${w.source}-saved`);
  assert.match(w.in(w.repo, 'init', '--title', 'refused', '--plan', w.source, '--as', 'root').error.error, /registered at .*but no plan is there/);
  assert.equal(fs.existsSync(w.source), false);
});

test('retired and linked copies cannot be edited, and the primary marker scopes to one graph', (t) => {
  const w = world(t);
  stage(w);
  good(w.in(w.repo, ...registration(w)));
  const linked = path.join(w.path, 'plan-branch');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'plan-branch', linked);
  const copy = path.join(linked, 'docs', 'roadmap');
  const edit = (dir) => ['set', 'A', '--note', 'refused', '--plan', dir, '--as', 'root', '--branch-copy'];

  assert.equal(w.in(linked, ...edit(copy)).error.code, 'not-the-live-plan');
  assert.equal(w.in(w.repo, ...edit(w.plan)).error.code, 'not-the-live-plan');

  for (const folder of [w.source, w.plan, copy]) {
    const out = path.join(folder, 'generated');
    assert.equal(w.root('render', '--out', out).error.code, 'not-allowed');
    assert.equal(fs.existsSync(out), false);
  }
  assert.equal(w.run(w.repo, edit(w.source), absentState(w)).error.code, 'live-unregistered');
  assert.equal(w.run(w.liveDir, edit(w.plan), absentState(w)).error.code, 'live-unregistered');
  fs.unlinkSync(marker(w.liveDir));
  assert.equal(w.run(linked, edit(copy), absentState(w)).error.code, 'live-unregistered');

  for (const worktree of [w.repo, linked]) {
    const separate = path.join(worktree, 'docs', 'separate');
    plantAt(separate, NODES);
    good(w.run(worktree, ['set', 'A', '--note', 'separate graph', '--plan', separate], absentState(w)));
  }
});

test('publish refuses every variant before touching an attached checkout or contacting a remote', (t) => {
  const w = world(t);
  good(w.root('set', 'A', '--note', 'local change'));
  git(w.liveDir, 'checkout', '-qb', 'attached-live');
  const before = () => [gitState(w.liveDir), filesIn(w.plan), filesIn(w.env.IMPERIUM_PLAN_STATE_DIR)];
  const saved = before();
  const modes = [[], ['--no-push'], ['--discard', 'A', '--note', 'refused'], ['--take', 'live', '--digest', 'anything']];
  for (const args of modes) assert.equal(w.root('publish', ...args).error.code, 'publish-attached');
  assert.deepEqual(before(), saved);

  git(w.liveDir, 'checkout', '-q', '--detach');
  stage(w);
  good(w.in(w.repo, ...registration(w)));
  const primary = [gitState(w.repo), filesIn(w.source)];
  for (const args of modes) assert.equal(w.root('publish', ...args).error.code, 'publish-primary');
  assert.deepEqual([gitState(w.repo), filesIn(w.source)], primary);
});
