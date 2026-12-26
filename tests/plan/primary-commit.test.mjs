import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { git } from './live-helpers.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';
import { plantAt } from './shared-helpers.mjs';
import { HISTORY_FILE, readHistory } from '../../plugins/imperium-tools/tools/plan/history.mjs';
import { recordEdit } from '../../plugins/imperium-tools/tools/plan/place.mjs';
import { repairPrimary } from '../../plugins/imperium-tools/tools/plan/primary-repair.mjs';
import { editing, editNodeLocked } from '../../plugins/imperium-tools/tools/plan/snapshot.mjs';
import { withLock } from '../../plugins/imperium-tools/tools/plan/store.mjs';
import { ok } from '../../plugins/imperium-tools/tools/plan/result.mjs';

const roadmap = 'dir with spaces/roadmap';
const nodePath = (id) => roadmap + '/nodes/' + id.toLowerCase() + '.json';
const changeTitle = (id, title) => (state) => {
  state.nodes.get(id).title = title;
  return ok({ text: '' });
};

function seed(t) {
  const top = fs.realpathSync.native(makeTmp('plan-primary-commit-'));
  t.after(() => rmTmp(top));
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'config', 'user.name', 'Primary roadmap test');
  git(top, 'config', 'user.email', 'primary@example.test');
  git(top, 'config', 'commit.gpgsign', 'false');
  git(top, 'config', 'core.hooksPath', '.git/hooks');
  const plan = path.join(top, roadmap);
  plantAt(plan, [{ id: 'A' }, { id: 'B' }]);
  const write = (file, content) => fs.writeFileSync(path.join(top, file), content);
  write('staged.txt', 'initial\n');
  write('unstaged.txt', 'initial\n');
  write('.git/info/exclude', HISTORY_FILE + '\n.plan.lock\n');
  git(top, 'add', '--', roadmap, 'staged.txt', 'unstaged.txt');
  git(top, 'commit', '-qm', 'initial');
  const parent = git(top, 'rev-parse', 'HEAD');
  write('staged.txt', 'staged\n');
  git(top, 'add', '--', 'staged.txt');
  write('staged.txt', 'further unstaged content\n');
  write('unstaged.txt', 'unstaged\n');
  const ctx = {
    dir: plan, now: new Date('2026-12-26T10:00:00Z'), who: { actor: 'root', host: 'test', session: 'one' },
    live: { mode: 'primary', base: 'main', branch: 'refs/heads/main', worktree: top, plan },
  };
  const marker = path.join(top, '.git', 'imperium-plan-primary-commit.json');
  const transaction = path.join(plan, '.plan.txn.json');
  const head = () => git(top, 'rev-parse', 'HEAD');
  const read = (file) => fs.readFileSync(path.join(top, file), 'utf8');
  const hook = (name, body) => fs.writeFileSync(path.join(top, '.git', 'hooks', name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  return { top, plan, ctx, marker, transaction, parent, head, read, hook, write };
}

function unrelated(w) {
  assert.equal(git(w.top, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(w.top, 'show', ':staged.txt'), 'staged');
  assert.equal(w.read('staged.txt'), 'further unstaged content\n');
  assert.equal(w.read('unstaged.txt'), 'unstaged\n');
}

function batch(w) {
  const checked = repairPrimary(w.ctx, false);
  assert.ok(checked.ok, checked.error);
  assert.equal(checked.value.data.verdict, 'batch');
  return checked.value.data;
}

test('primary saves checkpoint exact add, update and delete paths and advance the actual ignored history', (t) => {
  const w = seed(t);
  const ctx = { ...w.ctx, onSaved: (change) => recordEdit(w.ctx, 'set', change) };
  const result = editing(ctx, (state) => {
    state.nodes.set('C', { ...state.nodes.get('A'), id: 'C', title: 'New node' });
    state.nodes.delete('B');
    return changeTitle('A', 'Edited')(state);
  });
  assert.ok(result.ok, result.error);
  assert.equal(w.head(), w.parent);
  const verified = batch(w);
  assert.equal(verified.parent, w.parent);
  assert.deepEqual(verified.files.map((f) => f.name), ['a', 'b', 'c'].map(nodePath));
  assert.equal(verified.files[1].after, null);
  assert.equal(verified.files[2].before, null);
  const history = readHistory(w.plan).value.lines;
  assert.equal(history[0].command, 'set');
  assert.ok(history[0].nodes.some(({ id }) => id === 'A'));
  assert.equal(git(w.top, 'check-ignore', '--', roadmap + '/' + HISTORY_FILE), roadmap + '/' + HISTORY_FILE);
  assert.equal(fs.existsSync(w.transaction), false);
  unrelated(w);
});

test('claim-mode edits share the uncommitted batch and replay leaves it unchanged', (t) => {
  const w = seed(t);
  const edit = (id) => withLock(w.plan, () => editNodeLocked(w.ctx, id, changeTitle(id, id + ' update'), 'claim'), w.ctx);
  for (const id of ['A', 'B']) assert.ok(edit(id).ok);
  const before = fs.readFileSync(w.marker, 'utf8');
  assert.ok(edit('B').ok);
  assert.equal(fs.readFileSync(w.marker, 'utf8'), before);
  assert.deepEqual(batch(w).files.map(({ name }) => name), ['A', 'B'].map(nodePath));
  assert.equal(w.head(), w.parent);
  unrelated(w);
});

test('manual local commit of the exact batch permits a new batch without a stale hold', (t) => {
  const w = seed(t);
  const first = editing(w.ctx, changeTitle('A', 'Batch one'));
  assert.ok(first.ok, first.error);
  git(w.top, 'commit', '-qm', 'coordinator commit', '--only', '--', nodePath('A'));
  const tip = w.head();
  assert.notEqual(tip, w.parent);
  const next = editing(w.ctx, changeTitle('B', 'Batch two'));
  assert.ok(next.ok, next.error);
  assert.equal(batch(w).parent, tip);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('B')]);
  assert.equal(w.head(), tip);
  unrelated(w);
});

test('primary graph writes do not invoke commit hooks or move refs', (t) => {
  const w = seed(t);
  w.hook('pre-commit', 'exit 1');
  const result = editing(w.ctx, changeTitle('A', 'Pending coordinator'));
  assert.ok(result.ok, result.error);
  assert.equal(w.head(), w.parent);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('A')]);
  unrelated(w);
});

test('a moved main or a pending Git operation refuses an edit before changing graph files', (t) => {
  const w = seed(t);
  const tree = git(w.top, 'rev-parse', 'HEAD^{tree}');
  const moved = git(w.top, 'commit-tree', tree, '-p', w.parent, '-m', 'concurrent move');
  const result = editing(w.ctx, (state) => {
    git(w.top, 'update-ref', 'refs/heads/main', moved, w.parent);
    return changeTitle('A', 'Must refuse')(state);
  });
  assert.match(result.error, /local main moved/);
  assert.equal(w.head(), moved);
  w.write('.git/MERGE_HEAD', moved + '\n');
  assert.match(editing(w.ctx, changeTitle('A', 'Must refuse')).error, /pending \(MERGE_HEAD\)/);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A');
  assert.equal(fs.existsSync(w.transaction), false);
  unrelated(w);
});

test('an intervening edit of a source is preserved and the primary transaction remains inspectable', (t) => {
  const w = seed(t);
  const intervening = w.read(nodePath('A')).replace('"title": "A"', '"title": "Intervening"');
  const opts = { ...w.ctx, io: { onStep: (step) => { if (step === 'before-primary-file') w.write(nodePath('A'), intervening); } } };
  const result = editing(opts, changeTitle('A', 'Must refuse'));
  assert.match(result.error, /source changed/);
  assert.equal(w.read(nodePath('A')), intervening);
  assert.equal(fs.existsSync(w.transaction), true);
  assert.equal(repairPrimary(w.ctx, false).value.data.files[0].state, 'other');
  assert.equal(w.head(), w.parent);
  unrelated(w);
});

test('a real staged addition is preserved when a simultaneous new path collides', (t) => {
  const w = seed(t);
  const opts = { ...w.ctx, io: { onStep: (step) => {
    if (step !== 'transaction') return;
    w.write(nodePath('C'), 'intervening staged contents\n');
    git(w.top, 'add', '--', nodePath('C'));
  } } };
  const result = editing(opts, (state) => {
    state.nodes.set('C', { ...state.nodes.get('A'), id: 'C' });
    return ok({ text: '' });
  });
  assert.equal(result.ok, false);
  assert.equal(git(w.top, 'show', ':' + nodePath('C')), 'intervening staged contents');
  assert.equal(w.read(nodePath('C')), 'intervening staged contents\n');
  assert.equal(w.head(), w.parent);
  assert.equal(fs.existsSync(w.transaction), true);
});

test('an interruption immediately after journal installation can be inspected and acknowledged', (t) => {
  const w = seed(t);
  const opts = { ...w.ctx, io: { onStep: (step) => { if (step === 'transaction') throw new Error('interrupted'); } } };
  const failed = editing(opts, changeTitle('A', 'Must refuse'));
  assert.match(failed.error, /interrupted/);
  assert.equal(fs.existsSync(w.transaction), true);
  assert.match(editing(w.ctx, changeTitle('B', 'Blocked')).error, /pending/);
  const inspected = repairPrimary(w.ctx, false);
  assert.equal(inspected.value?.data.verdict, 'interrupted');
  assert.equal(inspected.value?.data.files[0].state, 'before');
  const repaired = repairPrimary(w.ctx, true, 'Verified the original graph');
  assert.ok(repaired.ok, repaired.error);
  assert.equal(fs.existsSync(w.transaction), false);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A');
  assert.ok(editing(w.ctx, changeTitle('B', 'After repair')).ok);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('B')]);
  assert.equal(w.head(), w.parent);
  unrelated(w);
});

test('a detached live edit keeps its existing behavior', (t) => {
  const w = seed(t);
  git(w.top, 'switch', '--detach');
  const detached = { ...w.ctx, live: { ...w.ctx.live, mode: 'detached' } };
  const result = editing(detached, changeTitle('A', 'Detached edit'));
  assert.ok(result.ok, result.error);
  assert.equal(w.head(), w.parent);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'Detached edit');
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
});

const snapshot = new URL('../../plugins/imperium-tools/tools/plan/snapshot.mjs', import.meta.url);
const childCode = 'import { editing } from ' + JSON.stringify(snapshot.href) + ';\n' +
  'const [context, id] = process.argv.slice(1);\n' +
  'const result = editing(JSON.parse(context), (state) => {\n' +
  '  state.nodes.get(id).title = id + " updated";\n' +
  '  return { ok: true, value: { text: "" } };\n' +
  '});\n' +
  'if (!result.ok) { console.error(result.error); process.exitCode = 1; }\n';

function startWriter(ctx, id) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', childCode, JSON.stringify(ctx), id], { timeout: 20_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

test('simultaneous primary writers serialize into one checkpoint without moving main', async (t) => {
  const w = seed(t);
  const results = await Promise.allSettled(['A', 'B'].map((id) => startWriter(w.ctx, id)));
  assert.deepEqual(results.map((result) => result.status === 'fulfilled' ? 'ok' : result.reason.message), ['ok', 'ok']);
  assert.equal(w.head(), w.parent);
  assert.deepEqual(batch(w).files.map(({ name }) => name), ['A', 'B'].map(nodePath));
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A updated');
  assert.equal(JSON.parse(w.read(nodePath('B'))).title, 'B updated');
  unrelated(w);
});
