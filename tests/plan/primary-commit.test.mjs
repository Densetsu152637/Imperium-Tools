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
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { realPath } from '../../plugins/imperium-tools/tools/plan/git.mjs';
import { nodeRevision } from '../../plugins/imperium-tools/tools/plan/revision.mjs';
import { planKey } from '../../plugins/imperium-tools/tools/plan/state.mjs';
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

function seed(t, { crlf = false } = {}) {
  const top = fs.realpathSync.native(makeTmp('plan-primary-commit-'));
  t.after(() => rmTmp(top));
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'config', 'user.name', 'Primary roadmap test');
  git(top, 'config', 'user.email', 'primary@example.test');
  git(top, 'config', 'commit.gpgsign', 'false');
  git(top, 'config', 'core.hooksPath', '.git/hooks');
  git(top, 'config', 'core.autocrlf', String(crlf));
  const plan = path.join(top, roadmap);
  plantAt(plan, [{ id: 'A' }, { id: 'B' }]);
  const write = (file, content) => fs.writeFileSync(path.join(top, file), content);
  write('staged.txt', 'initial\n');
  write('unstaged.txt', 'initial\n');
  write('.git/info/exclude', HISTORY_FILE + '\n.plan.lock\n');
  if (crlf) write('.gitattributes', '*.json text eol=crlf\n');
  git(top, 'add', '--', roadmap, 'staged.txt', 'unstaged.txt', ...(crlf ? ['.gitattributes'] : []));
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
  const state = path.join(top, '.git', 'plan-test-state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(plan, HISTORY_FILE), '');
  const key = planKey(plan).value;
  const entry = { ...ctx.live, name: 'roadmap', auditBase: parent, worktree: realPath(top), plan: realPath(plan) };
  fs.writeFileSync(path.join(state, 'live.json'), JSON.stringify({ format: 1, plans: { [key]: entry } }));
  // Accept the legacy and primary readers so this public CLI regression also runs before the registration PR is integrated.
  fs.writeFileSync(path.join(top, '.git', 'plan-live.json'), JSON.stringify({ ...entry, format: 2, key, planKey: key, inside: roadmap }));
  const cli = (...args) => run([...args, '--plan', '@roadmap', '--json'], {
    cwd: top, env: { ...process.env, IMPERIUM_PLAN_STATE_DIR: state }, now: ctx.now,
  });
  return { top, plan, ctx, marker, transaction, parent, head, read, hook, write, cli };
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

test('the public root repair command keeps CRLF bytes after the coordinator moves a distinct recovery copy', (t) => {
  const w = seed(t, { crlf: true });
  const original = w.read(nodePath('A'));
  const displaced = original.replace('"title": "A"', '"title": "Intervening"');
  const kept = original.replace('"title": "A"', '"title": "Kept"').replace(/\r?\n/g, '\r\n');
  const opts = { ...w.ctx, io: { onStep: (step) => { if (step === 'before-primary-file') w.write(nodePath('A'), displaced); } } };
  assert.match(editing(opts, changeTitle('A', 'Discarded')).error, /source changed/);
  fs.unlinkSync(path.join(w.top, nodePath('A')));
  w.write(nodePath('A'), kept);
  const inspected = w.cli('repair');
  assert.ok(inspected.ok, inspected.error);
  const [file] = JSON.parse(inspected.value).files;
  assert.equal(file.state, 'other');
  assert.equal(fs.readFileSync(file.original, 'utf8'), displaced);
  const args = ['repair', '--as', 'root', '--keep-current', '--note', 'Verified the kept edit'];
  assert.match(w.cli('repair', '--keep-current', '--note', 'Wrong role').error, /coordinating session/);
  assert.match(w.cli(...args).error, /move the distinct recovery files/);
  const preserved = path.join(w.top, 'preserved-original.json');
  fs.renameSync(file.original, preserved);
  const repaired = w.cli(...args);
  assert.ok(repaired.ok, repaired.error);
  assert.equal(fs.readFileSync(preserved, 'utf8'), displaced);
  assert.equal(w.read(nodePath('A')), kept);
  const [owned] = JSON.parse(repaired.value).files;
  assert.notEqual(owned.disk, owned.after);
  assert.equal(owned.after, git(w.top, 'hash-object', '--', nodePath('A')));
  w.write(nodePath('A'), kept.replace(/\r\n/g, '\n'));
  assert.match(w.cli('repair').error, /current roadmap bytes differ from the verified checkpoint/);
  w.write(nodePath('A'), kept);
  const verified = w.cli('history', '--verify', '--as', 'root');
  assert.equal(verified.code, 0, verified.error ?? verified.value);
  git(w.top, 'commit', '-qm', 'coordinator commit', '--only', '--', nodePath('A'));
  assert.equal(git(w.top, 'rev-parse', 'HEAD:' + nodePath('A')), owned.after);
  assert.equal(w.read(nodePath('A')), kept);
  const next = editing(w.ctx, changeTitle('B', 'After coordinator commit'));
  assert.ok(next.ok, next.error);
  assert.equal(batch(w).parent, w.head());
  unrelated(w);
});

test('repair writes scoped node and plan revisions before releasing the interruption, and can retry audit failure', (t) => {
  const w = seed(t);
  const opts = { ...w.ctx, io: { onStep: (step) => { if (step === 'change') throw new Error('interrupted after first file'); } } };
  const failed = editing(opts, (state) => {
    state.plan.title = 'Intended';
    return changeTitle('A', 'Landed')(state);
  });
  assert.match(failed.error, /interrupted after first file/);
  const planFile = roadmap + '/plan.json';
  w.write(planFile, w.read(planFile).replace('"title": "Shared"', '"title": "Kept plan"'));
  const args = ['repair', '--as', 'root', '--keep-current', '--note', 'Verified the landed files'];
  const originalOpen = fs.openSync;
  const failAudit = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
    if (file === path.join(w.plan, HISTORY_FILE) && flags === 'a+') throw new Error('private history temporarily unavailable');
    return originalOpen(file, flags, ...rest);
  });
  const failedAudit = w.cli(...args);
  failAudit.mock.restore();
  assert.match(failedAudit.error, /transaction is still pending/);
  assert.equal(fs.existsSync(w.transaction), true);
  const repaired = w.cli(...args);
  assert.ok(repaired.ok, repaired.error);
  assert.equal(fs.existsSync(w.transaction), false);
  const [line] = readHistory(w.plan).value.lines;
  assert.deepEqual(line.nodes.map(({ id, after }) => [id, after]), [['A', nodeRevision(w.read(nodePath('A')))]]);
  assert.equal(line.planAfter, nodeRevision(w.read(planFile)));
  const verified = w.cli('history', '--verify', '--as', 'root');
  assert.equal(verified.code, 0, verified.error ?? verified.value);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('A'), planFile]);
  assert.equal(w.head(), w.parent);
  unrelated(w);
});

test('a different recovery choice after audit and failed cleanup supersedes the former node and plan revisions', (t) => {
  const w = seed(t);
  const planFile = roadmap + '/plan.json';
  const originalPlan = w.read(planFile);
  const originalNode = w.read(nodePath('A'));
  let changed = 0;
  const opts = { ...w.ctx, io: { onStep: (step) => {
    if (step === 'change' && ++changed === 2) throw new Error('interrupted after both graph files changed');
  } } };
  const failed = editing(opts, (state) => {
    state.plan.title = 'Changed plan';
    return changeTitle('A', 'Changed node')(state);
  });
  assert.match(failed.error, /interrupted after both/);
  const journal = JSON.parse(fs.readFileSync(w.transaction, 'utf8'));
  const scratch = path.join(w.plan, journal.scratch);
  const originalRemove = fs.rmdirSync;
  const cleanupFailure = t.mock.method(fs, 'rmdirSync', (folder, ...args) => {
    if (path.resolve(folder) === path.resolve(scratch)) throw new Error('scratch cleanup temporarily unavailable');
    return originalRemove(folder, ...args);
  });
  const repair = ['repair', '--as', 'root', '--keep-current', '--note', 'Verified the kept graph'];
  const first = w.cli(...repair);
  cleanupFailure.mock.restore();
  assert.match(first.error, /scratch cleanup temporarily unavailable/);
  assert.equal(fs.existsSync(w.transaction), true);
  const [firstAudit] = readHistory(w.plan).value.lines;
  assert.equal(firstAudit.nodes[0].after, nodeRevision(w.read(nodePath('A'))));
  assert.equal(firstAudit.planAfter, nodeRevision(w.read(planFile)));

  w.write(nodePath('A'), originalNode);
  w.write(planFile, originalPlan);
  const second = w.cli(...repair);
  assert.ok(second.ok, second.error);
  assert.equal(fs.existsSync(w.transaction), false);
  const lines = readHistory(w.plan).value.lines;
  assert.equal(lines.length, 2);
  assert.equal(lines[1].nodes[0].before, firstAudit.nodes[0].after);
  assert.equal(lines[1].nodes[0].after, nodeRevision(originalNode));
  assert.equal(lines[1].planAfter, nodeRevision(originalPlan));
  const verified = w.cli('history', '--verify', '--as', 'root');
  assert.equal(verified.code, 0, verified.error ?? verified.value);
  assert.equal(w.head(), w.parent);
  unrelated(w);
});

test('built-in ident conversion is refused when it changes the blob beyond CRLF equivalence', (t) => {
  const w = seed(t);
  w.write('.gitattributes', '*.json ident\n');
  const oldA = w.read(nodePath('A'));
  const oldB = w.read(nodePath('B'));
  const expanded = '$Id: 0123456789012345678901234567890123456789 $';
  const rejected = editing(w.ctx, changeTitle('A', expanded));
  assert.match(rejected.error, /beyond CRLF normalization/);
  assert.equal(w.read(nodePath('A')), oldA);
  assert.equal(fs.existsSync(w.transaction), false);
  assert.equal(fs.existsSync(w.marker), false);
  assert.equal(w.head(), w.parent);

  w.write(nodePath('B'), oldB.replace(/\n/g, '\r\n'));
  assert.match(editing(w.ctx, changeTitle('A', 'Safe edit')).error, /edits outside the verified batch/);
  w.write(nodePath('B'), oldB);
  const accepted = editing(w.ctx, changeTitle('A', 'Safe edit'));
  assert.ok(accepted.ok, accepted.error);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('A')]);
  git(w.top, 'commit', '-qm', 'coordinator commit', '--only', '--', nodePath('A'));
  const next = editing(w.ctx, changeTitle('B', 'Next batch'));
  assert.ok(next.ok, next.error);
  assert.deepEqual(batch(w).files.map(({ name }) => name), [nodePath('B')]);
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
