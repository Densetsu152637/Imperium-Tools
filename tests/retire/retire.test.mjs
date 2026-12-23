// The worktree retire step against real git repositories in a temporary folder: eager retirement of merged or pushed
// worktrees with their build output, and every safety refusal (dirty, unpushed, ignored non-build files, locked,
// current directory inside, primary checkout).
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { main, runCommand } from '../../plugins/imperium-tools/tools/retire.mjs';
import { classifyStatus, parseWorktrees } from '../../plugins/imperium-tools/tools/retire/inspect.mjs';
import { retire } from '../../plugins/imperium-tools/tools/retire/retire.mjs';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

let root;
let repo;

/** A worktree on a new branch with one commit; returns its path and head. */
function worktree(name, { buildOutput = true } = {}) {
  const wt = path.join(root, name);
  git(repo, 'worktree', 'add', '-b', name, wt, 'main');
  write(path.join(wt, `${name}.txt`), name);
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', name);
  if (buildOutput) write(path.join(wt, 'target', 'debug', 'big.bin'), 'b'.repeat(4096));
  return { wt, head: git(wt, 'rev-parse', 'HEAD') };
}

const cli = (args, cwd = root) => {
  const r = main([...args, '--no-gh'], runCommand, cwd);
  return { code: r.code, json: r.out.startsWith('{') ? JSON.parse(r.out) : null, out: r.out };
};
const byName = (json, name) => json.records.find((x) => path.basename(String(x.path)) === name);

describe('retire', () => {
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctrine-retire-')));
    const remote = path.join(root, 'origin.git');
    fs.mkdirSync(remote);
    git(remote, 'init', '-q', '--bare');
    repo = path.join(root, 'main');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q');
    write(path.join(repo, '.gitignore'), 'target/\nnode_modules/\n.env\n');
    write(path.join(repo, 'README.md'), 'r');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
  });
  after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  test('a merged worktree is retired with its build output and branch, and the space is recorded', () => {
    const a = worktree('feat-a');
    git(repo, 'merge', '-q', '--ff-only', 'feat-a');
    git(repo, 'push', '-q', 'origin', 'main');
    const dry = cli(['--path', a.wt, '--dry-run']);
    assert.equal(dry.code, 0, dry.out);
    assert.equal(byName(dry.json, 'feat-a').status, 'would retire');
    assert.ok(fs.existsSync(a.wt), 'a dry run removes nothing');
    const r = cli(['--path', a.wt]);
    assert.equal(r.code, 0, r.out);
    const rec = byName(r.json, 'feat-a');
    assert.equal(rec.status, 'retired');
    assert.match(rec.proof, /head is in origin\/main/);
    assert.deepEqual(rec.buildOutput, ['target']);
    assert.ok(rec.bytes >= 4096 && r.json.bytesFreed === rec.bytes);
    assert.equal(rec.branchDeleted, true);
    assert.ok(!fs.existsSync(a.wt));
    assert.equal(git(repo, 'branch', '--list', 'feat-a'), '');
  });

  test('a pushed but unmerged worktree is retired; its branch stays on the remote', () => {
    const c = worktree('feat-c');
    git(c.wt, 'push', '-q', 'origin', 'feat-c');
    const r = cli(['--path', c.wt]);
    assert.equal(r.code, 0, r.out);
    assert.match(byName(r.json, 'feat-c').proof, /pushed \(origin\/feat-c\)/);
    assert.equal(git(repo, 'ls-remote', 'origin', 'refs/heads/feat-c').split(/\s+/)[0], c.head);
  });

  test('a squash-merged worktree is retired on its merged PR head, with -D', () => {
    const h = worktree('feat-h');
    // A merged PR's head was pushed to it; without that the claim alone would not force-delete the branch.
    git(h.wt, 'push', '-q', 'origin', 'feat-h');
    const r = cli(['--path', h.wt, '--merged-head', h.head]);
    assert.equal(r.code, 0, r.out);
    const rec = byName(r.json, 'feat-h');
    assert.equal(rec.status, 'retired');
    assert.match(rec.branchNote, /^-D \(head .* is a merged PR head; head [0-9a-f]{40}\)$/);
  });

  test('dirty, unpushed, ignored non-build, locked and primary worktrees are never removed', () => {
    const b = worktree('feat-b');
    write(path.join(b.wt, 'notes.txt'), 'uncommitted');
    const d = worktree('feat-d');
    const e = worktree('feat-e');
    git(repo, 'merge', '-q', '--no-edit', 'feat-e');
    write(path.join(e.wt, '.env'), 'SECRET=1');
    const f = worktree('feat-f');
    git(repo, 'merge', '-q', '--no-edit', 'feat-f');
    git(repo, 'worktree', 'lock', f.wt);
    const r = cli(['--sweep', '--checkout', repo]);
    assert.equal(r.code, 0, r.out);
    assert.match(byName(r.json, 'feat-b').reason, /uncommitted or untracked work: \?\? notes.txt/);
    assert.equal(byName(r.json, 'feat-d').reason, 'head is not merged or pushed');
    assert.match(byName(r.json, 'feat-e').reason, /!! \.env/);
    assert.equal(byName(r.json, 'feat-f').reason, 'locked');
    assert.equal(byName(r.json, 'main').status, 'excluded');
    for (const w of [b, d, e, f]) assert.ok(fs.existsSync(w.wt), `${w.wt} was removed`);
    const named = cli(['--path', d.wt]);
    assert.equal(named.code, 1, 'a named worktree that is retained exits 1');
    git(repo, 'worktree', 'unlock', f.wt);
  });

  test('the step refuses a worktree that holds the current directory', () => {
    const g = worktree('feat-g');
    git(repo, 'merge', '-q', '--no-edit', 'feat-g');
    git(repo, 'push', '-q', 'origin', 'main');
    const r = cli(['--path', g.wt], path.join(g.wt, 'target'));
    assert.equal(r.code, 1);
    assert.match(byName(r.json, 'feat-g').reason, /current directory is inside it; run the retire step from outside/);
    assert.ok(fs.existsSync(g.wt));
    assert.equal(byName(cli(['--path', g.wt]).json, 'feat-g').status, 'retired');
  });

  test('the merge train form retires only worktrees whose head is a merged PR head', () => {
    const k = worktree('feat-k');
    const m = worktree('feat-m');
    const r = retire(runCommand, { checkout: repo, cwd: root, onlyHeads: new Set([k.head]), mergedHeads: new Set([k.head]), useGh: false, fetch: false });
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.value.records.map((x) => [path.basename(x.path), x.status]), [['feat-k', 'retired']]);
    assert.ok(fs.existsSync(m.wt));
  });

  test('a sweep removes merged worktrees and only lists pushed or freshly cut ones, unless asked', () => {
    // Merged through a merge commit, merged by fast-forward, pushed but not merged, and freshly cut.
    const merged = worktree('sweep-merged');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'sweep-merged');
    git(repo, 'push', '-q', 'origin', 'main');
    const forwarded = worktree('sweep-ff');
    git(repo, 'merge', '-q', '--ff-only', 'sweep-ff');
    git(repo, 'push', '-q', 'origin', 'main');
    const pushed = worktree('sweep-pushed');
    git(pushed.wt, 'push', '-q', 'origin', 'sweep-pushed');
    const fresh = path.join(root, 'sweep-fresh');
    git(repo, 'worktree', 'add', '-q', '-b', 'sweep-fresh', fresh, 'main');
    const older = path.join(root, 'sweep-older');
    git(repo, 'worktree', 'add', '-q', '-b', 'sweep-older', older, `${merged.head}~1`);
    const kept = cli(['--sweep', '--checkout', repo]);
    assert.equal(byName(kept.json, 'sweep-merged').status, 'retired');
    for (const name of ['sweep-ff', 'sweep-pushed', 'sweep-fresh', 'sweep-older']) {
      assert.match(byName(kept.json, name).reason ?? '', /not shown as merged.*--include-unmerged/, name);
      assert.ok(fs.existsSync(path.join(root, name)), name);
    }
    const all = cli(['--sweep', '--checkout', repo, '--include-unmerged']);
    for (const name of ['sweep-ff', 'sweep-pushed', 'sweep-fresh', 'sweep-older']) assert.equal(byName(all.json, name).status, 'retired', name);
  });

  test('a head reached through a merge does not count when its branch never moved', () => {
    const side = worktree('sweep-side');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'sweep-side');
    git(repo, 'push', '-q', 'origin', 'main');
    const cut = path.join(root, 'sweep-cut');
    git(repo, 'worktree', 'add', '-q', '-b', 'sweep-cut', cut, side.head);
    const r = cli(['--sweep', '--checkout', repo]);
    assert.match(byName(r.json, 'sweep-cut').reason ?? '', /not shown as merged/);
    assert.ok(fs.existsSync(cut));
  });

  test('a junction or link inside a worktree is removed without the files it points to', () => {
    const j = worktree('feat-link');
    const outside = path.join(root, 'outside');
    write(path.join(outside, 'keep.txt'), 'keep');
    fs.symlinkSync(outside, path.join(j.wt, 'target', 'link'), 'junction');
    fs.mkdirSync(path.join(j.wt, 'node_modules'));
    fs.symlinkSync(outside, path.join(j.wt, 'node_modules', 'pkg'), 'junction');
    const r = cli(['--path', j.wt, '--merged-head', j.head]);
    assert.equal(byName(r.json, 'feat-link').status, 'retired', r.out);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    // Some Git versions leave the folder with its links: then the record has to say so.
    const { leftBehind } = byName(r.json, 'feat-link');
    if (fs.existsSync(j.wt)) assert.deepEqual(leftBehind?.links, ['node_modules/pkg', 'target/link']);
    else assert.equal(leftBehind, undefined);
  });

  test('a checkout given through a link is kept', () => {
    const k = worktree('feat-kept');
    const link = path.join(root, 'kept-link');
    fs.symlinkSync(k.wt, link, 'junction');
    const r = retire(runCommand, { checkout: repo, keep: [link], paths: [k.wt], mergedHeads: new Set([k.head]), useGh: false, cwd: root });
    assert.equal(r.value.records[0].reason, 'the caller is working in it');
    assert.ok(fs.existsSync(k.wt));
  });

  test('a branch is force-deleted only when its commits are on a remote or seen merged', () => {
    const retireOne = (w, extra) => retire(runCommand, { checkout: repo, paths: [w.wt], mergedHeads: new Set([w.head]), useGh: false, cwd: root, ...extra }).value.records[0];
    const exists = (name) => git(repo, 'branch', '--list', name) !== '';
    const claimed = worktree('feat-claimed');
    assert.equal(retireOne(claimed).branchDeleted, false);
    assert.ok(exists('feat-claimed'));
    const sent = worktree('feat-sent');
    git(sent.wt, 'push', '-q', 'origin', 'feat-sent');
    assert.equal(retireOne(sent).branchDeleted, true);
    const seen = worktree('feat-seen');
    assert.equal(retireOne(seen, { confirmedHeads: new Set([seen.head]) }).branchDeleted, true);
    // A commit that reaches the branch after the worktree was listed stays.
    const moved = worktree('feat-moved');
    const later = git(repo, 'commit-tree', `${moved.head}^{tree}`, '-p', moved.head, '-m', 'later');
    const racing = (cmd, args, o) => {
      const out = runCommand(cmd, args, o);
      if (args[0] === 'worktree' && args[1] === 'remove') git(repo, 'update-ref', 'refs/heads/feat-moved', later);
      return out;
    };
    const m = retire(racing, { checkout: repo, paths: [moved.wt], mergedHeads: new Set([moved.head]), confirmedHeads: new Set([moved.head]), useGh: false, cwd: root }).value.records[0];
    assert.equal(m.branchDeleted, false, m.branchNote);
    assert.equal(git(repo, 'rev-parse', 'feat-moved'), later);
  });

  test('parsers: worktree list and status classes', () => {
    const list = parseWorktrees('worktree /r\nHEAD aa\nbranch refs/heads/main\n\nworktree /w\nHEAD bb\ndetached\nlocked why\n');
    assert.deepEqual(list.map((w) => [w.path, w.branch, w.locked, w.primary]), [['/r', 'main', false, true], ['/w', null, true, false]]);
    assert.deepEqual(classifyStatus('!! target/\n!! web/node_modules/\n!! pkg/__pycache__/\n'), { build: ['__pycache__', 'node_modules', 'target'], other: [] });
    assert.deepEqual(classifyStatus('!! .env\n?? a.txt\n M b.txt').other, ['!! .env', '?? a.txt', 'M b.txt']);
  });

  test('a stale ref of a remote that was not fetched proves nothing, and its branch stays', () => {
    const second = path.join(root, 'second.git');
    fs.mkdirSync(second);
    git(second, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'second', second);
    // Pushed to the second remote and then removed there, so this repository still holds the old ref.
    const stale = (name, ...push) => {
      const w = worktree(name);
      git(w.wt, 'push', '-q', ...push, 'second', name);
      git(second, 'update-ref', '-d', `refs/heads/${name}`);
      return w;
    };
    const unproved = stale('feat-stale');
    const kept = byName(cli(['--path', unproved.wt]).json, 'feat-stale');
    assert.equal(kept.status, 'retained');
    assert.equal(kept.reason, 'head is not merged or pushed');
    for (const [name, push] of [['feat-oldclaim', []], ['feat-oldupstream', ['-u']]]) {
      const w = stale(name, ...push);
      const rec = byName(cli(['--path', w.wt, '--merged-head', w.head]).json, name);
      assert.equal(rec.status, 'retired', name);
      assert.equal(rec.branchDeleted, false, name);
      assert.equal(git(repo, 'rev-parse', `refs/heads/${name}`), w.head);
    }
  });
});
