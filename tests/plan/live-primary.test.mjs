import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HISTORY_FILE } from '../../plugins/imperium-tools/tools/plan/history.mjs';
import { filesIn, git, good, makeWorld, writeUndoJournal } from './live-helpers.mjs';
import { plantAt } from './shared-helpers.mjs';

const NODES = [{ id: 'A' }, { id: 'B' }];
const registration = (w, dir = w.source) => ['live', 'register-primary', '--name', 'roadmap', '--plan', dir, '--as', 'root'];
const registry = (w) => path.join(w.env.IMPERIUM_PLAN_STATE_DIR, 'live.json');
const marker = (root) => path.join(git(root, 'rev-parse', '--absolute-git-dir'), 'plan-live.json');
const stage = (w) => fs.cpSync(w.plan, w.source, { recursive: true });

function commitStagedGraph(w) {
  git(w.repo, 'add', '-A', '--', w.source);
  if (git(w.repo, 'diff', '--cached', '--name-only', '--', w.source)) {
    git(w.repo, 'commit', '-qm', 'primary graph baseline', '--', w.source);
  }
}

function stageAndCommit(w) {
  stage(w);
  commitStagedGraph(w);
}
const absentState = (w) => ({ IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'absent-state') });

function gitState(dir) {
  return ['rev-parse HEAD', 'symbolic-ref HEAD', 'ls-files --stage', 'for-each-ref', 'status --porcelain'].map((cmd) => git(dir, ...cmd.split(' ')));
}

function world(t) {
  const w = makeWorld(t, NODES, { inProcess: {} });
  git(w.repo, 'config', 'user.name', 'Plan Test');
  git(w.repo, 'config', 'user.email', 't@example.com');
  return w;
}

test('the alias and an existing worker claim follow byte-identical primary registration on main', (t) => {
  const w = world(t);
  const worker = w.claim('A');
  good(w.in(worker, 'update', '--note', 'before registration'));
  const tokenFile = path.join(git(worker, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  const token = fs.readFileSync(tokenFile);
  const oldPlan = filesIn(w.plan);
  const oldMarker = JSON.parse(fs.readFileSync(marker(w.liveDir), 'utf8'));
  const [key] = Object.keys(JSON.parse(fs.readFileSync(registry(w), 'utf8')).plans);
  const oldHead = git(w.liveDir, 'rev-parse', 'HEAD');

  // A file with no edit records differs on main. The prior detached baseline still applies after registration.
  const nextB = path.join(w.source, 'nodes', 'b.json');
  const b = JSON.parse(fs.readFileSync(nextB, 'utf8'));
  fs.writeFileSync(nextB, JSON.stringify({ ...b, notes: 'different audit baseline' }));
  git(w.repo, 'add', nextB);
  git(w.repo, 'commit', '-qm', 'primary baseline differs');
  stageAndCommit(w);
  const gitBefore = gitState(w.repo);
  const registered = good(w.in(w.repo, ...registration(w)));

  assert.equal(registered.mode, 'primary');
  assert.equal(registered.base, 'main');
  assert.equal(registered.branch, 'refs/heads/main');
  assert.equal(registered.auditBase, oldHead);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(registry(w), 'utf8')).plans), [key]);
  assert.deepEqual(gitState(w.repo), gitBefore);
  assert.deepEqual(filesIn(w.source), oldPlan);
  const retiredMarker = JSON.parse(fs.readFileSync(marker(w.liveDir), 'utf8'));
  assert.equal(retiredMarker.format, 3);
  assert.equal(retiredMarker.planKey, oldMarker.key);
  assert.equal(retiredMarker.plan, oldMarker.plan);
  assert.equal(retiredMarker.primaryPlan, registered.plan);
  assert.equal(Object.hasOwn(retiredMarker, 'key'), false);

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
  stageAndCommit(w);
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
  stageAndCommit(w);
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
  stageAndCommit(w);
  good(w.in(w.repo, ...registration(w)));
  const primary = [gitState(w.repo), filesIn(w.source)];
  for (const args of modes) assert.equal(w.root('publish', ...args).error.code, 'publish-primary');
  assert.deepEqual([gitState(w.repo), filesIn(w.source)], primary);
});

test('a prior registry cannot reauthorize either retired marker format after cutover', (t) => {
  const w = world(t);
  const worker = w.claim('A');
  const stale = fs.readFileSync(registry(w));
  const originalMarker = fs.readFileSync(marker(w.liveDir));
  stageAndCommit(w);
  good(w.in(w.repo, ...registration(w)));
  const latest = fs.readFileSync(registry(w));
  good(w.in(worker, 'update', '--note', 'only on canonical'));
  const graphs = () => [filesIn(w.plan), filesIn(w.source)];
  const before = graphs();

  fs.writeFileSync(registry(w), stale);
  // Check the retained marker and a separately restored old marker. The common primary marker also blocks old state.
  for (const restoreOldMarker of [false, true]) {
    if (restoreOldMarker) fs.writeFileSync(marker(w.liveDir), originalMarker);
    assert.equal(w.in(worker, 'update', '--note', 'stale worker write').error.code, 'live-retired');
    assert.equal(w.root('set', 'B', '--note', 'stale coordinator write').error.code, 'live-retired');
    assert.equal(w.root('publish', '--no-push').error.code, 'live-retired');
    assert.deepEqual(graphs(), before);
  }
  fs.writeFileSync(registry(w), latest);
  assert.match(w.node('A').notes, /only on canonical/);
});

for (const point of ['primary marker', 'registry']) {
  test(`registration resumes after failing to install the ${point}`, (t) => {
    const w = world(t);
    const state = fs.readFileSync(registry(w));
    stageAndCommit(w);
    const graph = filesIn(w.plan);
    const method = point === 'primary marker' ? 'linkSync' : 'renameSync';
    const target = point === 'primary marker' ? marker(w.repo) : registry(w);
    const original = fs[method];
    const mock = t.mock.method(fs, method, (from, to) => {
      if (to === target) throw new Error('interrupted switch fixture');
      return original(from, to);
    });
    try {
      assert.match(w.in(w.repo, ...registration(w)).error.error, /interrupted switch fixture/);
    } finally {
      mock.mock.restore();
    }
    assert.deepEqual(fs.readFileSync(registry(w)), state);
    const retired = JSON.parse(fs.readFileSync(marker(w.liveDir), 'utf8'));
    assert.equal(retired.format, 3);
    assert.equal(Object.hasOwn(retired, 'key'), false);
    assert.equal(w.root('set', 'B', '--note', 'refused during cutover').error.code, 'live-retired');
    assert.deepEqual(filesIn(w.plan), graph);
    assert.deepEqual(filesIn(w.source), graph);

    const resumed = good(w.in(w.repo, ...registration(w)));
    assert.deepEqual(good(w.in(w.repo, ...registration(w))), resumed);
    assert.deepEqual(filesIn(w.plan), graph);
    assert.deepEqual(filesIn(w.source), graph);
  });
}

test('a worker that resolved the detached plan before cutover fails after obtaining its old plan lock', (t) => {
  const w = world(t);
  const worker = w.claim('A');
  stageAndCommit(w);
  const graph = filesIn(w.plan);
  const lock = path.join(w.plan, '.plan.lock');
  const write = fs.writeFileSync;
  let moved = false;
  const mock = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (file === lock && !moved) {
      moved = true;
      good(w.in(w.repo, ...registration(w)));
    }
    return write(file, ...args);
  });
  try {
    assert.equal(w.in(worker, 'update', '--note', 'resolved before cutover').error.code, 'live-changed');
  } finally {
    mock.mock.restore();
  }
  assert.equal(moved, true);
  assert.deepEqual(filesIn(w.plan), graph);
  assert.deepEqual(filesIn(w.source), graph);
  good(w.in(worker, 'update', '--note', 'resolved after cutover'));
  assert.match(w.node('A').notes, /resolved after cutover/);
});

test('implicit render and automatic transaction recovery leave primary copies untouched', (t) => {
  const w = world(t);
  stageAndCommit(w);
  good(w.in(w.repo, ...registration(w)));
  const linked = path.join(w.path, 'plan-branch');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'plan-branch', linked);
  for (const dir of [w.plan, path.join(linked, 'docs', 'roadmap')]) {
    writeUndoJournal(dir);
    const untouched = filesIn(dir);
    for (const role of [[], ['--as', 'root']]) {
      assert.equal(w.in(w.code, 'render', '--plan', dir, ...role).error.code, 'not-allowed');
      good(w.in(w.code, 'list', '--plan', dir, ...role));
      assert.deepEqual(filesIn(dir), untouched);
    }
  }
});

test('registration requires the exact committed graph and a clean scoped index', (t) => {
  const w = world(t);
  good(w.root('set', 'A', '--note', 'dirty detached change'));
  stage(w);
  const state = fs.readFileSync(registry(w));
  const register = () => w.in(w.repo, ...registration(w));
  assert.match(register().error.error, /differs from its committed snapshot/);
  git(w.repo, 'add', '-A', '--', w.source);
  assert.match(register().error.error, /has staged changes/);
  assert.deepEqual(fs.readFileSync(registry(w)), state);
  assert.equal(fs.existsSync(marker(w.repo)), false);
  assert.equal(JSON.parse(fs.readFileSync(marker(w.liveDir), 'utf8')).format, 1);

  commitStagedGraph(w);
  const other = path.join(w.repo, 'other.txt');
  fs.writeFileSync(other, 'unrelated staged change\n');
  git(w.repo, 'add', '--', other);
  const before = gitState(w.repo);
  good(register());
  assert.deepEqual(gitState(w.repo), before);
  assert.match(w.node('A').notes, /dirty detached change/);
});

test('registration accepts Git-normalized CRLF graph bytes against an LF commit', (t) => {
  const w = world(t);
  git(w.repo, 'config', 'core.autocrlf', 'true');
  const relative = 'nodes/a.json';
  const file = path.join(w.plan, relative);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
  stageAndCommit(w);
  assert.match(fs.readFileSync(path.join(w.source, relative), 'utf8'), /\r\n/);
  assert.doesNotMatch(git(w.repo, 'show', `HEAD:docs/roadmap/${relative}`), /\r\n/);
  good(w.in(w.repo, ...registration(w)));
  good(w.root('history', '--verify'));
});

test('a legacy active claim outside a linked worktree blocks cutover without changing claims', (t) => {
  const w = world(t);
  good(w.root('claim', 'take', 'A', '--worktree', w.code, '--branch', 'main'));
  const linked = w.claim('B');
  const claimFile = path.join(git(w.code, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  const snapshot = () => [fs.readFileSync(registry(w)), fs.readFileSync(claimFile), good(w.root('claim', 'list'))];
  stageAndCommit(w);
  const before = snapshot();
  const blocked = w.in(w.repo, ...registration(w));
  assert.deepEqual([blocked.error.code, blocked.error.nodes], ['primary-claim-worktree', ['A']]);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(marker(w.repo)), false);
  assert.equal(JSON.parse(fs.readFileSync(marker(w.liveDir), 'utf8')).format, 1);

  good(w.root('claim', 'drop', 'A', '--note', 'resolve legacy assignment', '--force'));
  good(w.in(w.repo, ...registration(w)));
  good(w.in(linked, 'update', '--note', 'preserved linked claim'));
  assert.match(w.node('B').notes, /preserved linked claim/);
});

test('forest group --apply on the primary checkout refuses while the plan has uncommitted changes', (t) => {
  const w = world(t);
  stageAndCommit(w);
  good(w.in(w.repo, ...registration(w)));
  good(w.root('set', 'A', '--note', 'not committed yet'));
  const apply = () => w.root('forest', 'group', '--apply', '--if-revision', good(w.root('revision')).revision);
  const before = filesIn(w.source);
  assert.match(apply().error.error, /uncommitted changes; commit them first/);
  assert.deepEqual(filesIn(w.source), before);
  commitStagedGraph(w);
  good(apply());
  assert.ok(w.node('A').forest);
});
