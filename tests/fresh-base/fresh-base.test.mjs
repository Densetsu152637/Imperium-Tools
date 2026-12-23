// Fresh-base worktrees against real git repositories in a temporary folder: admission cuts from the fetched remote tip,
// falls back offline to the remote-tracking base (else the local base) and records why, and the preflight warns (never denies) on a stale base_sha.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { main, runGit } from '../../plugins/imperium-tools/tools/fresh-base.mjs';
import { admit, check } from '../../plugins/imperium-tools/tools/fresh-base/base.mjs';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const commit = (cwd, name) => { write(path.join(cwd, `${name}.txt`), name); git(cwd, 'add', '-A'); git(cwd, 'commit', '-q', '-m', name); return git(cwd, 'rev-parse', 'HEAD'); };

let root;
let remote;
let repo;
let other;
let c1;
let c2;

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctrine-fresh-base-')));
  remote = path.join(root, 'origin.git');
  fs.mkdirSync(remote);
  git(remote, 'init', '-q', '--bare');
  repo = path.join(root, 'checkout');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  c1 = commit(repo, 'one');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  // Another clone moves the remote main on, so the checkout's local main falls behind origin/main.
  other = path.join(root, 'other');
  git(root, 'clone', '-q', remote, other);
  c2 = commit(other, 'two');
  git(other, 'push', '-q', 'origin', 'main');
  // Fetch here, not in the admit test, so origin/main and c2 exist in the checkout for every describe in any order.
  git(repo, 'fetch', '-q', 'origin');
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('admit', () => {
  test('cuts from the fetched remote tip and records base_sha', () => {
    const wt = path.join(root, 'wt-fetched');
    const r = admit(runGit, { repo, branch: 'node/fetched', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, true);
    assert.equal(r.record.base_sha, c2);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.equal(r.record.fetched, true);
    assert.equal(r.record.fallback_reason, null);
    assert.equal(r.record.created, true);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), c2);
  });

  test('offline, falls back to the remote-tracking base and records the reason', () => {
    const offline = path.join(root, 'offline-checkout');
    git(root, 'clone', '-q', remote, offline);
    git(offline, 'remote', 'set-url', 'origin', path.join(root, 'no-such-remote.git'));
    const wt = path.join(root, 'wt-offline');
    const r = admit(runGit, { repo: offline, branch: 'node/offline', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, true);
    assert.equal(r.record.fetched, false);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.match(r.record.fallback_reason, /^fetch failed: /);
    assert.equal(r.record.base_sha, c2);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), c2);
  });

  test('offline, a local main behind the fetched origin/main still cuts from origin/main', () => {
    // The fetch fails, but origin/main was fetched earlier at c2; the local main was moved back to c1. The stale local
    // branch must not be the base: it is the stale-base problem admission exists to prevent.
    const stale = path.join(root, 'offline-stale-checkout');
    git(root, 'clone', '-q', remote, stale);
    git(stale, 'remote', 'set-url', 'origin', path.join(root, 'no-such-remote.git'));
    git(stale, 'update-ref', 'refs/heads/main', c1);
    const wt = path.join(root, 'wt-offline-stale');
    const r = admit(runGit, { repo: stale, branch: 'node/offline-stale', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.equal(r.record.base_sha, c2);
    assert.equal(r.record.fetched, false);
    assert.match(r.record.fallback_reason, /^fetch failed: /);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), c2);
  });

  test('offline with no remote-tracking base falls back to the local base', () => {
    const noTracking = path.join(root, 'offline-no-tracking-checkout');
    git(root, 'clone', '-q', remote, noTracking);
    git(noTracking, 'remote', 'set-url', 'origin', path.join(root, 'no-such-remote.git'));
    git(noTracking, 'update-ref', '-d', 'refs/remotes/origin/main');
    const wt = path.join(root, 'wt-offline-no-tracking');
    const r = admit(runGit, { repo: noTracking, branch: 'node/offline-no-tracking', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.record.base_ref, 'main');
    assert.equal(r.record.base_sha, c2);
    assert.equal(r.record.fetched, false);
    assert.match(r.record.fallback_reason, /^fetch failed: /);
  });

  test('an invalid remote name is refused before any git call', () => {
    const calls = [];
    const spy = (cmd, args) => { calls.push(args); return runGit(cmd, args); };
    const r = admit(spy, { repo, branch: 'node/bad-remote', path: path.join(root, 'wt-bad-remote'), base: 'main', remote: '--upload-pack=touch x' });
    assert.equal(r.ok, false);
    assert.match(r.error, /is not a valid remote name/);
    assert.equal(calls.length, 0);
  });

  test('runGit disables the git terminal prompt so an auth-required fetch fails at once', () => {
    const r = runGit(process.execPath, ['-e', 'process.stdout.write(process.env.GIT_TERMINAL_PROMPT ?? "unset")']);
    assert.equal(r.ok, true);
    assert.equal(r.out, '0');
  });

  test('runGit disables the Git Credential Manager GUI prompt', () => {
    const r = runGit(process.execPath, ['-e', 'process.stdout.write(process.env.GCM_INTERACTIVE ?? "unset")']);
    assert.equal(r.ok, true);
    assert.equal(r.out, 'never');
  });

  test('--no-fetch prefers the remote-tracking base over a local base that is behind it', () => {
    // The clone's local main is moved back to c1 while origin/main stays at c2: a skipped fetch must not cut from the stale local branch.
    const stale = path.join(root, 'no-fetch-checkout');
    git(root, 'clone', '-q', remote, stale);
    git(stale, 'update-ref', 'refs/heads/main', c1);
    assert.equal(git(stale, 'rev-parse', 'main'), c1);
    const wt = path.join(root, 'wt-no-fetch');
    const r = admit(runGit, { repo: stale, branch: 'node/no-fetch', path: wt, base: 'main', remote: 'origin', fetch: false });
    assert.equal(r.ok, true);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.equal(r.record.base_sha, c2);
    assert.equal(r.record.fetched, false);
    assert.equal(r.record.fallback_reason, 'fetch skipped (--no-fetch)');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), c2);
  });

  test('a single-branch clone that does not track the base still resolves the fetched remote base', () => {
    // The remote gains a feature branch at c2; the clone tracks only that branch, so a plain `git fetch origin main`
    // would update FETCH_HEAD alone and leave refs/remotes/origin/main missing.
    git(other, 'push', '-q', 'origin', 'main:refs/heads/feature');
    const single = path.join(root, 'single-branch-checkout');
    git(root, 'clone', '-q', '--single-branch', '--branch', 'feature', remote, single);
    assert.throws(() => git(single, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'));
    const wt = path.join(root, 'wt-single-branch');
    const r = admit(runGit, { repo: single, branch: 'node/single-branch', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.equal(r.record.base_sha, c2);
    assert.equal(r.record.fetched, true);
    assert.equal(git(single, 'rev-parse', 'refs/remotes/origin/main'), c2);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), c2);
  });

  test('dry run decides from existing refs without fetching, writing refs or creating a worktree', () => {
    // The clone's remote-tracking main is stale (c1) while the remote main is at c2: a dry run must neither fetch it
    // forward nor move it, and must say the fetch was skipped.
    const dry = path.join(root, 'dry-checkout');
    git(root, 'clone', '-q', remote, dry);
    git(dry, 'update-ref', 'refs/remotes/origin/main', c1);
    const wt = path.join(root, 'wt-dry');
    const r = admit(runGit, { repo: dry, branch: 'node/dry', path: wt, base: 'main', remote: 'origin', dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.record.created, false);
    assert.equal(r.record.base_ref, 'origin/main');
    assert.equal(r.record.base_sha, c1);
    assert.equal(r.record.fetched, false);
    assert.equal(r.record.fallback_reason, 'fetch skipped (--dry-run)');
    assert.equal(git(dry, 'rev-parse', 'refs/remotes/origin/main'), c1);
    assert.equal(fs.existsSync(wt), false);
  });

  test('a missing base fails with a message and creates nothing', () => {
    const r = admit(runGit, { repo, branch: 'node/none', path: path.join(root, 'wt-none'), base: 'no-such-base', remote: 'origin' });
    assert.equal(r.ok, false);
    assert.match(r.error, /does not resolve/);
  });

  test('a worktree add that fails (branch name already taken) reports it and creates nothing', () => {
    git(repo, 'branch', 'node/taken');
    const wt = path.join(root, 'wt-taken');
    const r = admit(runGit, { repo, branch: 'node/taken', path: wt, base: 'main', remote: 'origin' });
    assert.equal(r.ok, false);
    assert.match(r.error, /^worktree add failed: /);
    assert.equal(r.record.created, false);
    assert.equal(r.record.base_sha, git(repo, 'rev-parse', 'refs/remotes/origin/main'));
    assert.equal(fs.existsSync(wt), false);
  });
});

describe('check (preflight)', () => {
  let wt;
  let divergedSha;
  before(() => {
    wt = path.join(root, 'wt-check');
    git(repo, 'worktree', 'add', '-q', '-b', 'node/check', wt, c2);
    // A commit on an unrelated history, standing in for a rewritten or foreign base.
    git(repo, 'checkout', '-q', '--orphan', 'diverged');
    divergedSha = commit(repo, 'diverged');
    git(repo, 'checkout', '-q', 'main');
  });

  test('warns when base_sha is not an ancestor of HEAD, and never denies', () => {
    const r = check(runGit, { path: wt, baseSha: divergedSha });
    assert.equal(r.ok, true);
    assert.match(r.warning, /is not an ancestor of HEAD/);
    assert.match(r.warning, /do not rebase/);
  });

  test('warns when the worktree HEAD is older than the recorded base_sha (stale worktree)', () => {
    // The worktree was cut from c1; the record names the newer tip c2. c2 is a real commit, not an orphan history.
    const old = path.join(root, 'wt-check-old');
    git(repo, 'worktree', 'add', '-q', '-b', 'node/check-old', old, c1);
    const r = check(runGit, { path: old, baseSha: c2 });
    assert.equal(r.ok, true);
    assert.equal(r.head, c1);
    assert.match(r.warning, /is not an ancestor of HEAD/);
    assert.doesNotMatch(r.warning, /could not compare/);
  });

  test('no warning when base_sha is an ancestor of HEAD', () => {
    const r = check(runGit, { path: wt, baseSha: c1 });
    assert.equal(r.ok, true);
    assert.equal(r.warning, null);
    assert.equal(r.head, c2);
  });

  test('warns, without failing, when base_sha is not in the repository', () => {
    const r = check(runGit, { path: wt, baseSha: 'abcdef1234567' });
    assert.equal(r.ok, true);
    assert.match(r.warning, /is not in this repository/);
  });

  test('a merge-base that errors (not exit 0 or 1) is reported as could not compare', () => {
    // The sha resolves, so the preflight reaches the comparison, which fails with a git error (exit 128).
    const run = (cmd, args) => (args.includes('merge-base')
      ? { ok: false, status: 128, out: 'fatal: bad object' }
      : { ok: true, status: 0, out: 'a'.repeat(40) });
    const r = check(run, { path: wt, baseSha: 'abcdef12' });
    assert.equal(r.ok, true);
    assert.match(r.warning, /^could not compare base_sha abcdef12 with HEAD: fatal: bad object/);
    assert.doesNotMatch(r.warning, /is not an ancestor/);
    assert.match(r.warning, /do not rebase/);
  });

  test('a usage problem (no base_sha) is an error, not a warning', () => {
    const r = check(runGit, { path: wt, baseSha: undefined });
    assert.equal(r.ok, false);
    assert.match(r.error, /--base-sha/);
  });
});

describe('documented admission fetch', () => {
  // The skill and the reference README document the hand-run form of admission's fetch. A plain `git fetch <remote> <base>`
  // updates FETCH_HEAD alone in a single-branch clone, so the documented command must be the forced refspec base.mjs uses.
  const FETCH = 'git -C "<repository>" fetch --quiet <remote> "+refs/heads/<base>:refs/remotes/<remote>/<base>"';
  for (const doc of ['plugins/imperium-tools/skills/fresh-base/SKILL.md', 'plugins/imperium-tools/tools/fresh-base/README.md']) {
    test(`${doc} documents the forced-refspec fetch`, () => {
      const text = fs.readFileSync(new URL(`../../${doc}`, import.meta.url), 'utf8');
      assert.ok(text.includes(FETCH), `${doc} must document: ${FETCH}`);
    });
  }

  test('the documented fetch resolves the remote base in a single-branch clone', () => {
    git(other, 'push', '-q', 'origin', 'main:refs/heads/feature');
    const single = path.join(root, 'documented-single-branch');
    git(root, 'clone', '-q', '--single-branch', '--branch', 'feature', remote, single);
    assert.throws(() => git(single, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'));
    // Placeholders are filled in token by token, so a temporary path with spaces stays one argument.
    const args = FETCH.split(' ').map((t) => t.replace(/"/g, '').replaceAll('<repository>', single).replaceAll('<remote>', 'origin').replaceAll('<base>', 'main'));
    assert.deepEqual(args.slice(0, 2), ['git', '-C']);
    git(root, ...args.slice(1));
    assert.equal(git(single, 'rev-parse', 'refs/remotes/origin/main'), c2);
  });
});

describe('CLI', () => {
  // Own fixtures, so these tests do not depend on another describe's worktrees or their run order.
  let atHead;
  let behindBase;
  before(() => {
    atHead = path.join(root, 'wt-cli-at-head');
    behindBase = path.join(root, 'wt-cli-behind-base');
    git(repo, 'worktree', 'add', '-q', '-b', 'node/cli-at-head', atHead, c2);
    git(repo, 'worktree', 'add', '-q', '-b', 'node/cli-behind-base', behindBase, c1);
  });

  test('check exits 0 with no warning when base_sha is HEAD, and 2 on a usage error', () => {
    const headSha = c2.slice(0, 12);
    const r = main(['check', '--path', atHead, '--base-sha', headSha], runGit);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).warning, null);
    assert.equal(main(['check', '--path', atHead], runGit).code, 2);
    assert.equal(main(['frobnicate'], runGit).code, 2);
  });

  test('check exits 0 with a non-null warning when the worktree is behind base_sha', () => {
    const r = main(['check', '--path', behindBase, '--base-sha', c2.slice(0, 12)], runGit);
    assert.equal(r.code, 0);
    assert.notEqual(JSON.parse(r.out).warning, null);
    assert.match(JSON.parse(r.out).warning, /is not an ancestor of HEAD/);
  });

  test('admit prints the record as JSON', () => {
    const r = main(['admit', '--repo', repo, '--branch', 'node/cli', '--path', path.join(root, 'wt-cli'), '--dry-run'], runGit);
    assert.equal(r.code, 0);
    const record = JSON.parse(r.out);
    assert.equal(record.base_sha, c2);
    assert.equal(record.created, false);
  });
});
