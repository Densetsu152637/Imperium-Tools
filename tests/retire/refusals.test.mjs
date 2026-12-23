// One test per refusal of the retire step. Git is a stand-in that would let everything else through, so each test
// fails when its own check is taken away.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { main } from '../../plugins/imperium-tools/tools/retire.mjs';
import { retire, retireWorktree } from '../../plugins/imperium-tools/tools/retire/retire.mjs';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retire-refusals-')));
const wtPath = path.join(dir, 'wt');
fs.mkdirSync(path.join(wtPath, 'sub'), { recursive: true });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const HEAD = 'a'.repeat(40);
const ok = (out = '') => ({ ok: true, out });
const fail = (out = 'fatal: no') => ({ ok: false, out });

/** Records every call; `answers` overrides by the git or gh subcommand. */
function stub(answers = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const key = cmd === 'gh' ? 'gh' : args[0] === 'worktree' ? `worktree ${args[1]}` : args[0] === 'branch' ? `branch ${args[1]}` : args[0];
    return answers[key] ?? ok();
  };
  return { run, calls };
}
const wt = (more = {}) => ({ path: wtPath, head: HEAD, branch: 'b', locked: false, primary: false, ...more });
const opts = (more = {}) => ({ repo: dir, cwd: dir, integration: 'origin/main', remoteFresh: false, useGh: false, ...more });
const removed = (s) => s.calls.some((c) => c.startsWith('git worktree remove'));

function refused(worktree, answers, more, status, reason) {
  const s = stub(answers);
  const r = retireWorktree(s.run, worktree, opts(more));
  assert.equal(r.status, status);
  assert.match(r.reason, reason);
  assert.equal(removed(s), false, 'nothing is removed');
}

describe('retire refusals', () => {
  test('the primary checkout', () => refused(wt({ primary: true }), {}, {}, 'excluded', /primary checkout/));
  test('a locked worktree', () => refused(wt({ locked: true }), {}, {}, 'retained', /^locked$/));
  test('a worktree without a HEAD', () => refused(wt({ head: null }), {}, {}, 'retained', /no HEAD/));
  test('a missing directory', () => refused(wt({ path: path.join(dir, 'gone') }), {}, {}, 'retained', /missing directory/));
  test('the current directory inside', () => refused(wt(), {}, { cwd: path.join(wtPath, 'sub') }, 'retained', /current directory is inside/));
  test('a failing git status', () => refused(wt(), { status: fail() }, {}, 'retained', /git status failed/));
  test('untracked work', () => refused(wt(), { status: ok('?? notes.txt') }, {}, 'retained', /uncommitted or untracked/));
  test('an ignored file that is not build output', () => refused(wt(), { status: ok('!! .env') }, {}, 'retained', /!! \.env/));
  test('a head with no proof', () => refused(wt(), { 'merge-base': fail() }, {}, 'retained', /not merged or pushed/));
  test('a remote that could not be fetched proves nothing', () =>
    refused(wt(), { 'merge-base': fail(), 'branch -r': ok('  origin/b') }, {}, 'retained', /not merged or pushed/));
  test('a merged pull request of another head proves nothing', () =>
    refused(wt(), { 'merge-base': fail(), gh: ok('b'.repeat(40)) }, { useGh: true }, 'retained', /not merged or pushed/));

  test('a dry run removes nothing', () => {
    const s = stub();
    assert.equal(retireWorktree(s.run, wt(), opts({ dryRun: true })).status, 'would retire');
    assert.equal(removed(s), false);
  });

  test('removal is never forced, and a refusal by git keeps the worktree and its branch', () => {
    const s = stub({ 'worktree remove': fail('fatal: contains modified files') });
    const r = retireWorktree(s.run, wt(), opts());
    assert.equal(r.status, 'retained');
    assert.match(r.reason, /git worktree remove refused/);
    assert.deepEqual(s.calls.filter((c) => c.startsWith('git worktree remove')), [`git worktree remove ${wtPath}`]);
    assert.equal(s.calls.some((c) => /^git branch -[dD] /.test(c)), false);
  });

  test('a branch is force-deleted only on a merged pull request or a push', () => {
    const s = stub({ 'branch -d': fail() });
    const r = retireWorktree(s.run, wt(), opts());
    assert.equal(r.status, 'retired');
    assert.equal(r.branchDeleted, false);
    assert.equal(s.calls.some((c) => c.startsWith('git branch -D')), false);
  });

  test('a path that is no worktree of the repository is reported as retained', () => {
    const s = stub({ 'worktree list': ok(`worktree ${dir}\nHEAD ${HEAD}\n`) });
    const r = retire(s.run, { checkout: dir, cwd: dir, paths: [wtPath], fetch: false });
    assert.deepEqual(r.value.records.map((x) => [x.status, x.reason]), [['retained', 'not a worktree of this repository']]);
    assert.equal(removed(s), false);
  });

  test('the command line refuses no target, a sweep with paths and unknown options', () => {
    const s = stub({ 'worktree list': ok(`worktree ${dir}\nHEAD ${HEAD}\n`) });
    for (const argv of [[], ['--sweep', '--path', wtPath], ['--force', '--path', wtPath]]) {
      assert.equal(main(argv, s.run, dir).code, 2, argv.join(' '));
    }
    assert.equal(removed(s), false);
  });
});
