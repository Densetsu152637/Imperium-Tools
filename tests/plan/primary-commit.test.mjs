import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { git } from './live-helpers.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';
import { plantAt } from './shared-helpers.mjs';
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
  write('.gitignore', '.plan-history/\n.plan.lock\n');
  git(top, 'add', '--', roadmap, 'staged.txt', 'unstaged.txt', '.gitignore');
  git(top, 'commit', '-qm', 'initial');
  const parent = git(top, 'rev-parse', 'HEAD');
  write('staged.txt', 'staged\n');
  git(top, 'add', '--', 'staged.txt');
  write('staged.txt', 'further unstaged content\n');
  write('unstaged.txt', 'unstaged\n');
  const ctx = { dir: plan, live: { mode: 'primary', base: 'main', branch: 'refs/heads/main', worktree: top, plan } };
  const marker = path.join(top, '.git', 'imperium-plan-primary-commit.json');
  const head = () => git(top, 'rev-parse', 'HEAD');
  const read = (file) => fs.readFileSync(path.join(top, file), 'utf8');
  const hook = (name, body) => fs.writeFileSync(path.join(top, '.git', 'hooks', name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  return { top, plan, ctx, marker, parent, head, read, hook, write };
}

function unrelated(w) {
  assert.equal(git(w.top, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(w.top, 'show', ':staged.txt'), 'staged');
  assert.equal(w.read('staged.txt'), 'further unstaged content\n');
  assert.equal(w.read('unstaged.txt'), 'unstaged\n');
}

test('one primary commit contains only the authorized changes and preserves history and unrelated work', (t) => {
  const w = seed(t);
  const history = path.join(roadmap, '.plan-history');
  fs.mkdirSync(path.join(w.top, history));
  const ignored = path.join(history, 'history.jsonl');
  w.write(ignored, 'local history\n');
  const result = editing(w.ctx, (state) => {
    state.nodes.set('C', { ...state.nodes.get('A'), id: 'C', title: 'New node' });
    state.nodes.delete('B');
    return changeTitle('A', 'Edited')(state);
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(git(w.top, 'rev-parse', 'HEAD^'), w.parent);
  assert.deepEqual(git(w.top, 'diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', 'HEAD').split(/\r?\n/), [
    'M\t' + nodePath('A'), 'D\t' + nodePath('B'), 'A\t' + nodePath('C'),
  ]);
  assert.equal(JSON.parse(git(w.top, 'show', 'HEAD:' + nodePath('A'))).title, 'Edited');
  assert.equal(w.read(ignored), 'local history\n');
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
});

test('a claim-mode edit uses the same commit path, and replaying the same payload makes no new commit', (t) => {
  const w = seed(t);
  const action = () => withLock(w.plan, () => editNodeLocked(w.ctx, 'A', changeTitle('A', 'Claim update'), 'claim'), w.ctx);
  const first = action();
  assert.ok(first.ok, first.error);
  const saved = w.head();
  assert.notEqual(saved, w.parent);
  const second = action();
  assert.ok(second.ok, second.error);
  assert.equal(w.head(), saved);
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
});

test('refuse preexisting staged and unstaged graph changes before applying a payload', (t) => {
  const w = seed(t);
  const changed = w.read(nodePath('B')).replace('"title": "B"', '"title": "Manual change"');
  w.write(nodePath('B'), changed);
  const unsaved = editing(w.ctx, changeTitle('A', 'Must refuse'));
  assert.match(unsaved.error, /edits outside this command/);
  git(w.top, 'add', '--', nodePath('B'));
  const staged = editing(w.ctx, changeTitle('A', 'Must refuse'));
  assert.match(staged.error, /staged changes/);
  assert.equal(w.head(), w.parent);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A');
  assert.equal(w.read(nodePath('B')), changed);
  assert.equal(fs.existsSync(w.marker), false);
});

test('refuse a pending Git operation', (t) => {
  const w = seed(t);
  w.write('.git/MERGE_HEAD', w.parent + '\n');
  const result = editing(w.ctx, changeTitle('A', 'Must refuse'));
  assert.match(result.error, /pending \(MERGE_HEAD\)/);
  assert.equal(w.head(), w.parent);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A');
  unrelated(w);
});

test('a rejecting Git hook restores only the attempted payload and allows the same edit to retry', (t) => {
  const w = seed(t);
  const before = w.read(nodePath('A'));
  const edit = (state) => {
    state.nodes.set('C', { ...state.nodes.get('A'), id: 'C', title: 'Retry' });
    return changeTitle('A', 'Retry')(state);
  };
  w.hook('pre-commit', 'echo deliberate-hook-refusal >&2\nexit 1');
  const refused = editing(w.ctx, edit);
  assert.match(refused.error, /deliberate-hook-refusal/);
  assert.equal(w.head(), w.parent);
  assert.equal(w.read(nodePath('A')), before);
  assert.equal(fs.existsSync(path.join(w.top, nodePath('C'))), false);
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
  fs.unlinkSync(path.join(w.top, '.git', 'hooks', 'pre-commit'));
  const retry = editing(w.ctx, edit);
  assert.ok(retry.ok, retry.error);
  assert.equal(git(w.top, 'rev-parse', 'HEAD^'), w.parent);
  assert.equal(JSON.parse(w.read(nodePath('C'))).title, 'Retry');
  unrelated(w);
});

test('a ref moved after acquiring the graph lock is refused before writing the graph', (t) => {
  const w = seed(t);
  const tree = git(w.top, 'rev-parse', 'HEAD^{tree}');
  const moved = git(w.top, 'commit-tree', tree, '-p', w.parent, '-m', 'concurrent move');
  const result = editing(w.ctx, (state) => {
    git(w.top, 'update-ref', 'refs/heads/main', moved, w.parent);
    return changeTitle('A', 'Must refuse')(state);
  });
  assert.match(result.error, /local main moved/);
  assert.equal(w.head(), moved);
  assert.equal(JSON.parse(w.read(nodePath('A'))).title, 'A');
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
});

test('a ref moved by a hook stops the writer and leaves explicit pending evidence', (t) => {
  const w = seed(t);
  const tree = git(w.top, 'rev-parse', 'HEAD^{tree}');
  const moved = git(w.top, 'commit-tree', tree, '-p', w.parent, '-m', 'concurrent move');
  w.hook('pre-commit', 'git update-ref refs/heads/main ' + moved + ' ' + w.parent);
  const result = editing(w.ctx, changeTitle('A', 'Indeterminate'));
  assert.equal(result.data?.code, 'primary-commit-pending');
  assert.equal(w.head(), moved);
  assert.ok(fs.existsSync(w.marker));
  const retry = editing(w.ctx, changeTitle('B', 'Must refuse'));
  assert.equal(retry.data?.code, 'primary-commit-pending');
  assert.equal(JSON.parse(w.read(nodePath('B'))).title, 'B');
  unrelated(w);
});

test('a detached live edit keeps its existing non-committing behavior', (t) => {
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

test('simultaneous primary writers serialize through the Git commit and each gets its own parent', async (t) => {
  const w = seed(t);
  const results = await Promise.allSettled(['A', 'B'].map((id) => startWriter(w.ctx, id)));
  assert.deepEqual(results.map((result) => result.status === 'fulfilled' ? 'ok' : result.reason.message), ['ok', 'ok']);
  assert.equal(git(w.top, 'rev-parse', 'HEAD~2'), w.parent);
  assert.equal(JSON.parse(git(w.top, 'show', 'HEAD:' + nodePath('A'))).title, 'A updated');
  assert.equal(JSON.parse(git(w.top, 'show', 'HEAD:' + nodePath('B'))).title, 'B updated');
  assert.equal(fs.existsSync(w.marker), false);
  unrelated(w);
});
