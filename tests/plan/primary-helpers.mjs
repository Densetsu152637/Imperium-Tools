// A throwaway primary checkout with a small roadmap and unrelated staged and unstaged work, for the primary checkpoint tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git } from './live-helpers.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';
import { plantAt } from './shared-helpers.mjs';
import { HISTORY_FILE } from '../../plugins/imperium-tools/tools/plan/history.mjs';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { realPath } from '../../plugins/imperium-tools/tools/plan/git.mjs';
import { planKey } from '../../plugins/imperium-tools/tools/plan/state.mjs';
import { repairPrimary } from '../../plugins/imperium-tools/tools/plan/primary-repair.mjs';
import { ok } from '../../plugins/imperium-tools/tools/plan/result.mjs';

export const roadmap = 'dir with spaces/roadmap';
export const nodePath = (id) => roadmap + '/nodes/' + id.toLowerCase() + '.json';
export const changeTitle = (id, title) => (state) => {
  state.nodes.get(id).title = title;
  return ok({ text: '' });
};

export function seed(t, { crlf = false } = {}) {
  const top = fs.realpathSync.native(makeTmp('plan-primary-commit-'));
  t.after(() => rmTmp(top));
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'config', 'user.name', 'Primary roadmap test');
  git(top, 'config', 'user.email', 't@example.com');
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
  const text = (...args) => run([...args, '--plan', '@roadmap'], {
    cwd: top, env: { ...process.env, IMPERIUM_PLAN_STATE_DIR: state }, now: ctx.now,
  });
  const cli = (...args) => text(...args, '--json');
  return { top, plan, ctx, marker, transaction, parent, head, read, hook, write, cli, text };
}

export function unrelated(w) {
  assert.equal(git(w.top, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(w.top, 'show', ':staged.txt'), 'staged');
  assert.equal(w.read('staged.txt'), 'further unstaged content\n');
  assert.equal(w.read('unstaged.txt'), 'unstaged\n');
}

export function batch(w) {
  const checked = repairPrimary(w.ctx, false);
  assert.ok(checked.ok, checked.error);
  assert.equal(checked.value.data.verdict, 'batch');
  return checked.value.data;
}
