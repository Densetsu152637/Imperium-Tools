// The publish check against real git repositories in a temporary folder: clean tree, reviewed head, claimed paths,
// pointer against result file, PR body fields, and that nothing is pushed.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, parse } from '../../plugins/imperium-tools/tools/publish-check.mjs';
import { runCheck } from '../../plugins/imperium-tools/tools/publish-check/check.mjs';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

let root;
let repo;
let origin;
let reviewed;
let resultFile;

// The result-file format belongs to the caller; this stand-in reads "passed/total" from the file and the pointer.
const checkResult = (file, pointer) => {
  if (!fs.existsSync(file)) return { match: false, problem: 'missing' };
  const counts = fs.readFileSync(file, 'utf8').trim();
  return !pointer || pointer === counts ? { match: true, problem: null } : { match: false, problem: 'counts differ' };
};
const pointer = (passed, total) => `${passed}/${total}`;
const ATTRIBUTION = 'Generated with \\[?Claude Code';
const base = () => ({ repo, branch: 'feat/x', reviewedHead: reviewed, claimedPaths: ['a.txt'], claimedResult: resultFile, checkResult, attribution: new RegExp(ATTRIBUTION, 'i') });

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-check-'));
  origin = path.join(root, 'origin');
  repo = path.join(root, 'repo');
  git(root, 'init', '-q', origin);
  write(path.join(origin, 'README.md'), 'r');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-q', '-m', 'init');
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'feat/x');
  write(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'a');
  reviewed = git(repo, 'rev-parse', 'HEAD');
  resultFile = path.join(root, 'T1.r1.md');
  write(resultFile, pointer(3, 8));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('publish-check', () => {
  test('GIT_DIR and its companions, as inside a hook, do not move the check to another repository', () => {
    const other = path.join(root, 'other');
    git(root, 'init', '-q', other);
    write(path.join(other, 'other.txt'), 'o');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'other');
    const expected = runCheck(base());
    const inherited = { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git', 'index') };
    const saved = Object.fromEntries(Object.keys(inherited).map((name) => [name, process.env[name]]));
    Object.assign(process.env, inherited);
    try {
      assert.deepEqual(runCheck(base()), expected);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.equal(expected.ok, true, expected.error);
  });

  test('a clean reviewed head with matching claims and pointer is ready', () => {
    const r = runCheck({ ...base(), pointer: pointer(3, 8) });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.value.clean, true);
    assert.equal(r.value.reviewedHeadMatches, true);
    assert.equal(r.value.aheadOfReviewed, 0);
    assert.deepEqual(r.value.pathsClaimedNotInCommit, []);
    assert.deepEqual(r.value.pathsInCommitNotClaimed, []);
    assert.equal(r.value.pointerMatchesFile, true);
    assert.equal(r.value.pushRef, 'origin HEAD:refs/heads/feat/x');
    assert.equal(r.value.ready, true);
  });

  test('B5: a push destination requires this checkout, even at the same commit', () => {
    git(repo, 'tag', 'v1');
    git(repo, 'branch', 'other');
    for (const branch of ['v1', 'refs/tags/v1', 'other', reviewed, 'HEAD', 'HEAD~0', 'origin/main']) {
      assert.equal(runCheck({ ...base(), branch }).ok, false, branch);
    }
    git(repo, 'checkout', '-q', '-b', '+feat/x');
    try {
      assert.equal(runCheck({ ...base(), branch: '+feat/x' }).ok, false);
      git(repo, 'checkout', '-q', '--detach', reviewed);
      assert.equal(runCheck(base()).ok, false);
    } finally {
      git(repo, 'checkout', '-q', 'feat/x');
    }
  });

  test('B5: reject options, force and bulk refspecs as either destination component', () => {
    for (const name of ['--all', '--mirror', '--tags', '--force', '-f', '--force-with-lease', '+feat/x',
      'HEAD:refs/tags/v1', 'refs/tags/v1', 'origin --force', 'origin;echo', '*', '']) {
      assert.equal(runCheck({ ...base(), branch: name }).ok, false, name);
      assert.equal(runCheck({ ...base(), remote: name }).ok, false, name);
    }
  });

  test('a named remote still uses the explicit checked-out branch destination', () => {
    const result = runCheck({ ...base(), remote: 'team-fork' });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.pushRef, 'team-fork HEAD:refs/heads/feat/x');
  });

  test('B2: a pointer count that differs from the result file is not a match', () => {
    const r = runCheck({ ...base(), pointer: pointer(4, 8) });
    assert.equal(r.value.pointerMatchesFile, false);
    assert.match(r.value.pointerProblem, /counts differ/);
    assert.equal(r.value.ready, false);
  });

  test('B3: a claimed path absent from the commit is listed, and an unclaimed changed path too', () => {
    const r = runCheck({ ...base(), claimedPaths: ['a.txt', 'CHANGELOG.md'] });
    assert.deepEqual(r.value.pathsClaimedNotInCommit, ['CHANGELOG.md']);
    assert.equal(r.value.ready, false);
    const s = runCheck({ ...base(), claimedPaths: [] });
    assert.deepEqual(s.value.pathsInCommitNotClaimed, ['a.txt']);
    assert.equal(s.value.ready, false);
  });

  test('a dirty tree is not clean', () => {
    write(path.join(repo, 'stray.txt'), 's');
    const r = runCheck(base());
    fs.rmSync(path.join(repo, 'stray.txt'));
    assert.equal(r.value.clean, false);
    assert.equal(r.value.ready, false);
  });

  test('B1: a head past the reviewed head is not ready', () => {
    write(path.join(repo, 'b.txt'), 'b');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'b');
    try {
      const r = runCheck({ ...base(), claimedPaths: ['a.txt', 'b.txt'] });
      assert.equal(r.value.reviewedHeadMatches, false);
      assert.equal(r.value.aheadOfReviewed, 1);
      assert.equal(r.value.ready, false);
    } finally {
      git(repo, 'reset', '-q', '--hard', reviewed);
    }
  });

  test('PR body fields are checked when a body file is given', () => {
    const good = path.join(root, 'good.md');
    const bad = path.join(root, 'bad.md');
    write(good, 'Adds a.\n\nValidation: tests pass.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n');
    write(bad, 'Adds a.\n');
    const g = runCheck({ ...base(), prBody: good });
    assert.deepEqual(g.value.prBodyFields.map((f) => f.ok), [true, true, true]);
    assert.equal(g.value.ready, true);
    const b = runCheck({ ...base(), prBody: bad });
    assert.deepEqual(b.value.prBodyFields.filter((f) => !f.ok).map((f) => f.field), ['validation', 'attribution']);
    assert.equal(b.value.ready, false);
  });

  test('errors come back as Results, not exceptions', () => {
    assert.equal(runCheck({}).ok, false);
    assert.equal(runCheck({ ...base(), branch: 'nope' }).ok, false);
    assert.equal(runCheck({ ...base(), reviewedHead: 'deadbeef' }).ok, false);
    const missing = runCheck({ ...base(), claimedResult: path.join(root, 'missing.md') });
    assert.equal(missing.value.pointerMatchesFile, false);
  });

  test('check mode never pushes', () => {
    runCheck(base());
    assert.equal(git(origin, 'branch', '--list', 'feat/x'), '');
  });

  test('CLI: parse maps flags, main returns exit codes and prints bounded JSON', () => {
    const argv = ['--repo', repo, '--branch', 'feat/x', '--reviewed-head', reviewed, '--result', resultFile, '--claimed-path', 'a.txt'];
    assert.deepEqual(parse(argv).value.claimedPaths, ['a.txt']);
    assert.equal(parse(['--bogus']).ok, false);
    const out = []; const errs = [];
    const sink = { log: (s) => out.push(s), error: (s) => errs.push(s) };
    const policy = { checkResult, attribution: new RegExp(ATTRIBUTION, 'i') };
    assert.equal(main(argv, sink, policy), 0);
    assert.equal(JSON.parse(out[0]).ready, true);
    assert.equal(main([...argv.slice(0, 8), '--claimed-path', 'zzz'], sink, policy), 1);
    assert.equal(main([], sink, policy), 2);
    assert.equal(main([...argv, '--remote=--mirror'], sink, policy), 2);
    assert.equal(out.length, 2);
  });

  test('CLI: --help prints usage and exits 0, not 2', () => {
    const out = []; const errs = [];
    const sink = { log: (s) => out.push(s), error: (s) => errs.push(s) };
    assert.deepEqual(parse(['--help']), { ok: true, help: true });
    assert.equal(main(['--help'], sink), 0);
    assert.match(out[0], /^usage: node publish-check\.mjs/);
    assert.deepEqual(errs, []);
  });

  test('a check without a PR body or pointer lists them as unchecked; a full check lists none', () => {
    const bare = runCheck(base());
    assert.deepEqual(bare.value.unchecked, ['prBody', 'pointer']);
    const bodyFile = path.join(root, 'body.md');
    write(bodyFile, 'Body.\n\nValidation: tests pass.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n');
    const full = runCheck({ ...base(), pointer: pointer(3, 8), prBody: bodyFile });
    assert.equal(full.ok, true, full.error);
    assert.equal(full.value.unchecked, undefined);
  });

  test('without a checker, a result file or pointer is refused and never silently skipped', () => {
    const bare = { repo, branch: 'feat/x', reviewedHead: reviewed, claimedPaths: ['a.txt'] };
    for (const extra of [{ claimedResult: resultFile }, { pointer: pointer(3, 8) }]) {
      const r = runCheck({ ...bare, ...extra });
      assert.equal(r.ok, false);
      assert.match(r.error, /no result-file checker/);
    }
    const errs = [];
    const argv = ['--repo', repo, '--branch', 'feat/x', '--reviewed-head', reviewed, '--claimed-path', 'a.txt'];
    assert.equal(main([...argv, '--result', resultFile], { log: () => {}, error: (s) => errs.push(s) }), 2);
    assert.match(errs[0], /no result-file checker/);
  });

  test('without a checker the report has no pointer fields, and attribution is checked only when asked for', () => {
    const body = path.join(root, 'plain.md');
    write(body, 'Adds a.\n\nValidation: tests pass.\n');
    const bare = { repo, branch: 'feat/x', reviewedHead: reviewed, claimedPaths: ['a.txt'], prBody: body };
    const r = runCheck(bare);
    assert.equal(r.value.ready, true);
    assert.equal('pointerMatchesFile' in r.value, false);
    assert.deepEqual(r.value.prBodyFields.map((f) => f.field), ['body', 'validation']);
    const out = [];
    const argv = ['--repo', repo, '--branch', 'feat/x', '--reviewed-head', reviewed, '--claimed-path', 'a.txt', '--pr-body', body];
    assert.equal(main([...argv, '--attribution', ATTRIBUTION], { log: (s) => out.push(s), error: () => {} }), 1);
    assert.equal(main([...argv, '--attribution', '('], { log: () => {}, error: () => {} }), 2);
  });
});


describe('publish-check with an explicit first-push base', () => {
  const branch = 'feat/train-check';
  const integration = 'release/train';
  const integrationRef = 'refs/remotes/origin/release/train';
  const topicRef = 'refs/remotes/origin/feat/train-check';
  const paths = ['topic-first.txt', 'topic-second.txt'];
  let upstream;
  let checkout;
  let releaseCommit;
  let head;

  function commitFile(folder, name) {
    write(path.join(folder, name), name);
    git(folder, 'add', '--', name);
    git(folder, 'commit', '-q', '-m', name);
    return git(folder, 'rev-parse', 'HEAD');
  }

  const options = () => ({ repo: checkout, branch, reviewedHead: head, claimedPaths: paths, base: integration });
  const cli = fileURLToPath(new URL('../../plugins/imperium-tools/tools/publish-check.mjs', import.meta.url));
  const cliArgs = (target = integration) => ['--repo', checkout, '--branch', branch, '--reviewed-head', head,
    ...(target ? ['--base', target] : []),
    ...paths.flatMap((name) => ['--claimed-path', name])];

  before(() => {
    upstream = path.join(root, 'upstream');
    checkout = path.join(root, 'train-checkout');
    git(root, 'init', '-q', upstream);
    commitFile(upstream, 'main.txt');
    git(upstream, 'checkout', '-q', '-b', integration);
    releaseCommit = commitFile(upstream, 'release-only.txt');
    git(upstream, 'checkout', '-q', 'main');
    git(root, 'clone', '-q', upstream, checkout);
    git(checkout, 'checkout', '-q', '-b', branch, integrationRef);
    for (const name of paths) head = commitFile(checkout, name);
  });

  test('implicit comparison overcounts release paths while explicit comparison checks both topic commits', () => {
    const implicit = runCheck({ ...options(), base: undefined });
    assert.equal(implicit.ok, true, implicit.error);
    assert.equal(implicit.value.ready, false);
    assert.deepEqual(implicit.value.pathsInCommitNotClaimed, ['release-only.txt']);
    assert.equal('comparisonRef' in implicit.value, false);

    const exact = runCheck(options());
    assert.equal(exact.ok, true, exact.error);
    assert.equal(exact.value.ready, true);
    assert.equal(exact.value.comparisonRef, integrationRef);
    assert.equal(exact.value.comparisonCommit, releaseCommit);
    assert.equal(exact.value.pushRef, `origin HEAD:refs/heads/${branch}`);

    for (const claimed of paths) {
      const partial = runCheck({ ...options(), claimedPaths: [claimed, 'release-only.txt'] });
      assert.equal(partial.value.ready, false);
      assert.deepEqual(partial.value.pathsInCommitNotClaimed, paths.filter((name) => name !== claimed));
      assert.deepEqual(partial.value.pathsClaimedNotInCommit, ['release-only.txt']);
    }
    assert.equal(git(upstream, 'branch', '--list', branch), '');
  });

  test('uses the unique common ancestor when the release branch has advanced', (t) => {
    const advanced = git(checkout, 'commit-tree', `${releaseCommit}^{tree}`, '-p', releaseCommit, '-m', 'Advance release');
    git(checkout, 'update-ref', integrationRef, advanced);
    t.after(() => git(checkout, 'update-ref', integrationRef, releaseCommit));
    const result = runCheck(options());
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.ready, true);
    assert.equal(result.value.comparisonCommit, releaseCommit);
  });

  test('the path claims must cover both sides of a rename', (t) => {
    t.after(() => git(checkout, 'reset', '--hard', head));
    git(checkout, 'mv', 'release-only.txt', 'renamed-release.txt');
    git(checkout, 'commit', '-q', '-m', 'Rename inherited file');
    const reviewedHead = git(checkout, 'rev-parse', 'HEAD');
    const claimedPaths = [...paths, 'renamed-release.txt'];
    const partial = runCheck({ ...options(), reviewedHead, claimedPaths });
    assert.equal(partial.ok, true, partial.error);
    assert.equal(partial.value.ready, false);
    assert.deepEqual(partial.value.pathsInCommitNotClaimed, ['release-only.txt']);
    const exact = runCheck({ ...options(), reviewedHead, claimedPaths: [...claimedPaths, 'release-only.txt'] });
    assert.equal(exact.value.ready, true);
  });

  test('both comparison modes preserve leading whitespace in tracked paths', (t) => {
    t.after(() => git(checkout, 'reset', '--hard', head));
    const spaced = ' leading space.txt';
    const reviewedHead = commitFile(checkout, spaced);
    for (const target of [undefined, integration]) {
      const expected = target ? paths : [...paths, 'release-only.txt'];
      const exact = runCheck({ ...options(), base: target, reviewedHead, claimedPaths: [...expected, spaced] });
      assert.equal(exact.ok, true, exact.error);
      assert.equal(exact.value.ready, true);
      const trimmed = runCheck({ ...options(), base: target, reviewedHead, claimedPaths: [...expected, spaced.trim()] });
      assert.equal(trimmed.ok, true, trimmed.error);
      assert.equal(trimmed.value.ready, false);
      assert.deepEqual(trimmed.value.pathsInCommitNotClaimed, [spaced]);
    }
  });

  test('path claims preserve literal POSIX backslashes and support native Windows separators', (t) => {
    t.after(() => git(checkout, 'reset', '--hard', head));
    const nested = 'topic/nested.txt';
    const backslash = 'topic\\nested.txt';
    const withNested = commitFile(checkout, nested);
    const opts = { ...options(), reviewedHead: withNested, claimedPaths: [...paths, backslash] };
    const single = runCheck(opts);
    assert.equal(single.ok, true, single.error);
    if (process.platform === 'win32') {
      assert.equal(single.value.ready, true);
      return;
    }
    assert.equal(single.value.ready, false);
    assert.deepEqual(single.value.pathsClaimedNotInCommit, [backslash]);
    assert.deepEqual(single.value.pathsInCommitNotClaimed, [nested]);

    const withBoth = commitFile(checkout, backslash);
    const full = runCheck({ ...options(), reviewedHead: withBoth, claimedPaths: [...paths, backslash, nested] });
    assert.equal(full.ok, true, full.error);
    assert.equal(full.value.ready, true);
  });

  test('the existing destination topic requires the ordinary update check', (t) => {
    git(checkout, 'update-ref', topicRef, `${head}^`);
    t.after(() => git(checkout, 'update-ref', '-d', topicRef));
    const explicit = runCheck(options());
    assert.equal(explicit.ok, false);
    assert.match(explicit.error, /already exists.*Omit --base/);

    const update = runCheck({ ...options(), base: undefined, claimedPaths: [paths[1]] });
    assert.equal(update.ok, true, update.error);
    assert.equal(update.value.ready, true);
  });

  test('an invalid destination topic ref cannot be treated as absent', (t) => {
    const file = path.resolve(checkout, git(checkout, 'rev-parse', '--git-path', topicRef));
    write(file, 'invalid ref\n');
    t.after(() => fs.rmSync(file));
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /already exists|cannot verify absence/);
  });

  test('rejects revisions, symbolic refs and names from a different ref namespace', (t) => {
    const alias = 'refs/remotes/origin/release/alias';
    git(checkout, 'symbolic-ref', alias, integrationRef);
    git(checkout, 'branch', 'local-only', releaseCommit);
    git(checkout, 'tag', 'tag-only', releaseCommit);
    t.after(() => git(checkout, 'symbolic-ref', '-d', alias));
    for (const input of ['HEAD', 'ORIG_HEAD', '@{-1}', '--all', 'refs/heads/release/train', 'origin/release/train',
      'release/train~0', 'release/..', '', head, null, branch]) {
      const result = runCheck({ ...options(), base: input });
      assert.equal(result.ok, false, String(input));
      assert.match(result.error, /branch suffix|distinct from the topic/, String(input));
    }
    assert.match(runCheck({ ...options(), base: 'release/alias' }).error, /symbolic ref/);
    for (const input of ['not-fetched', 'local-only', 'tag-only']) {
      assert.match(runCheck({ ...options(), base: input }).error, /explicit base .* is missing/);
    }
  });

  test('a non-commit tracking ref is refused without falling back', (t) => {
    const occupied = 'refs/remotes/origin/release/invalid';
    const tree = git(checkout, 'rev-parse', `${releaseCommit}^{tree}`);
    git(checkout, 'update-ref', occupied, tree);
    t.after(() => git(checkout, 'update-ref', '-d', occupied));
    const result = runCheck({ ...options(), base: 'release/invalid' });
    assert.equal(result.ok, false);
    assert.match(result.error, /point directly to a commit/);
  });

  test('disconnected history and multiple merge bases are errors', (t) => {
    t.after(() => {
      git(checkout, 'update-ref', integrationRef, releaseCommit);
      git(checkout, 'update-ref', `refs/heads/${branch}`, head);
    });

    const tree = `${head}^{tree}`;
    const unrelated = git(checkout, 'commit-tree', tree, '-m', 'Unrelated history');
    git(checkout, 'update-ref', integrationRef, unrelated);
    assert.match(runCheck(options()).error, /must have one common merge base/);

    const sibling = git(checkout, 'commit-tree', tree, '-p', 'refs/remotes/origin/main', '-m', 'Parallel history');
    const baseMerge = git(checkout, 'commit-tree', tree, '-p', releaseCommit, '-p', sibling, '-m', 'Merge sibling into release');
    const topicMerge = git(checkout, 'commit-tree', tree, '-p', head, '-p', sibling, '-m', 'Merge sibling into topic');
    git(checkout, 'update-ref', integrationRef, baseMerge);
    git(checkout, 'update-ref', `refs/heads/${branch}`, topicMerge);
    assert.equal(git(checkout, 'merge-base', '--all', baseMerge, topicMerge).split('\n').length, 2);
    assert.match(runCheck({ ...options(), reviewedHead: topicMerge }).error, /must have one common merge base/);
  });

  test('grafts cannot supply a different merge base', (t) => {
    const main = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    const graft = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'info/grafts');
    write(graft, `${head} ${main}\n`);
    t.after(() => fs.rmSync(graft));
    assert.equal(git(checkout, 'merge-base', releaseCommit, head), main);
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /requires a repository without info\/grafts/);
  });

  test('a shallow boundary is refused even when the local merge base is available', (t) => {
    const main = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    const shallow = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'shallow');
    write(shallow, `${main}\n`);
    t.after(() => fs.rmSync(shallow));
    assert.equal(git(checkout, 'merge-base', releaseCommit, head), releaseCommit);
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /requires a complete, non-shallow repository/);
  });

  test('replacement refs are ignored when validating the original commit ancestry', (t) => {
    const main = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    git(checkout, 'replace', '--graft', head, main);
    t.after(() => git(checkout, 'replace', '-d', head));
    assert.equal(git(checkout, 'merge-base', releaseCommit, head), main);
    const result = runCheck(options());
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.ready, true);
    assert.equal(result.value.comparisonCommit, releaseCommit);
  });

  test('a missing commit behind the available merge base prevents readiness', (t) => {
    const main = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    const file = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', `objects/${main.slice(0, 2)}/${main.slice(2)}`);
    const hidden = `${file}.hidden`;
    fs.renameSync(file, hidden);
    t.after(() => fs.renameSync(hidden, file));
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot verify complete commit history/);
  });

  test('a named remote uses its own configured namespace and cannot borrow another remote base', (t) => {
    const alternate = 'team';
    const alternateRef = 'refs/remotes/team/release/train';
    const opts = { ...options(), remote: alternate };
    assert.match(runCheck(opts).error, /requires a configured remote/);
    git(checkout, 'remote', 'add', alternate, upstream);
    t.after(() => git(checkout, 'remote', 'remove', alternate));
    assert.match(runCheck(opts).error, /explicit base refs\/remotes\/team\/release\/train is missing/);
    git(checkout, 'update-ref', alternateRef, releaseCommit);
    assert.match(runCheck({ ...options(), base: 'team/release/train' }).error, /without a remote name/);
    const result = runCheck(opts);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.ready, true);
    assert.equal(result.value.comparisonRef, alternateRef);
    assert.equal(result.value.pushRef, `team HEAD:refs/heads/${branch}`);
  });

  test('both tracking refs need a fetch mapping owned by the selected remote', (t) => {
    const fetch = 'remote.origin.fetch';
    const standard = git(checkout, 'config', '--get', fetch);
    t.after(() => git(checkout, 'config', '--replace-all', fetch, standard));

    git(checkout, 'config', '--replace-all', fetch, '+refs/heads/*:refs/remotes/elsewhere/*');
    assert.match(runCheck(options()).error, /origin must fetch refs\/heads\/release\/train/);
    git(checkout, 'config', '--replace-all', fetch, standard);
    git(checkout, 'config', '--add', fetch, '^refs/heads/feat/*');
    assert.match(runCheck(options()).error, /origin must fetch refs\/heads\/feat\/train-check/);
    git(checkout, 'config', '--replace-all', fetch, standard);
    git(checkout, 'config', '--add', fetch, `+refs/heads/main:${integrationRef}`);
    assert.match(runCheck(options()).error, /another fetch mapping can write/);
  });

  test('a different remote mapped into the same tracking namespace is refused', (t) => {
    git(checkout, 'remote', 'add', 'other', upstream);
    t.after(() => {
      // Restore the normal namespace before removing the test remote.
      git(checkout, 'config', '--replace-all', 'remote.other.fetch', '+refs/heads/*:refs/remotes/other/*');
      git(checkout, 'remote', 'remove', 'other');
    });
    for (const destination of [integrationRef, integrationRef.slice('refs/'.length), topicRef.slice('refs/'.length)]) {
      git(checkout, 'config', '--replace-all', 'remote.other.fetch', `+refs/heads/main:${destination}`);
      const result = runCheck(options());
      assert.equal(result.ok, false);
      assert.match(result.error, /another fetch mapping can write/, destination);
    }
  });

  test('a literal fetch refspec cannot write the base through a symbolic destination', (t) => {
    const alias = 'refs/remotes/other/alias';
    const chain = 'refs/remotes/other/chain';
    git(checkout, 'remote', 'add', 'other', upstream);
    git(checkout, 'symbolic-ref', alias, integrationRef);
    git(checkout, 'symbolic-ref', chain, alias);
    t.after(() => {
      git(checkout, 'symbolic-ref', '-d', chain);
      git(checkout, 'symbolic-ref', '-d', alias);
      git(checkout, 'remote', 'remove', 'other');
    });
    assert.equal(runCheck(options()).value.ready, true);
    git(checkout, 'config', '--add', 'remote.other.fetch', `+refs/heads/main:${chain.slice('refs/'.length)}`);
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /another fetch mapping can write/);
  });

  test('an absent literal destination is allowed and a dangling symbolic destination cannot claim the topic', (t) => {
    const destination = 'refs/remotes/other/not-yet-fetched';
    git(checkout, 'remote', 'add', 'other', upstream);
    t.after(() => {
      git(checkout, 'symbolic-ref', '-d', destination);
      git(checkout, 'remote', 'remove', 'other');
    });
    git(checkout, 'config', '--add', 'remote.other.fetch', `+refs/heads/main:${destination}`);
    assert.equal(runCheck(options()).value.ready, true);
    git(checkout, 'symbolic-ref', destination, topicRef);

    const checked = runCheck(options());
    assert.equal(checked.ok, false);
    assert.match(checked.error, /another fetch mapping can write refs\/remotes\/origin\/feat\/train-check/);
  });

  test('GIT_CONFIG cannot hide a conflicting tracking mapping from the checker', (t) => {
    const alternate = path.join(root, 'publish-config-without-collision');
    const actual = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'config');
    fs.copyFileSync(actual, alternate);
    git(checkout, 'remote', 'add', 'other', upstream);
    t.after(() => {
      git(checkout, 'config', '--replace-all', 'remote.other.fetch', '+refs/heads/*:refs/remotes/other/*');
      git(checkout, 'remote', 'remove', 'other');
    });
    git(checkout, 'config', '--add', 'remote.other.fetch', `+refs/heads/main:${integrationRef}`);

    const checked = spawnSync(process.execPath, [cli, ...cliArgs()], {
      env: { ...ENV, GIT_CONFIG: alternate }, encoding: 'utf8',
    });
    assert.equal(checked.status, 2, checked.stdout);
    assert.match(checked.stderr, /another fetch mapping can write/);
  });

  test('all configured fetch and push addresses must match after Git rewrites', (t) => {
    const fetchKey = 'remote.origin.url';
    const pushKey = 'remote.origin.pushurl';
    const address = git(checkout, 'config', '--get', fetchKey);
    const rewrite = 'url.https://example.invalid/different.git.pushInsteadOf';
    t.after(() => git(checkout, 'config', '--replace-all', fetchKey, address));

    git(checkout, 'config', '--add', pushKey, address);
    try {
      assert.equal(runCheck(options()).value.ready, true);
      git(checkout, 'config', '--add', pushKey, 'https://example.invalid/another.git');
      assert.match(runCheck(options()).error, /effective fetch and push addresses .* must all match/);
    } finally {
      git(checkout, 'config', '--unset-all', pushKey);
    }

    git(checkout, 'config', '--add', fetchKey, 'https://example.invalid/another.git');
    assert.match(runCheck(options()).error, /effective fetch and push addresses .* must all match/);
    git(checkout, 'config', '--replace-all', fetchKey, address);

    git(checkout, 'config', '--add', rewrite, address);
    try {
      assert.match(runCheck(options()).error, /effective fetch and push addresses .* must all match/);
    } finally {
      git(checkout, 'config', '--unset-all', rewrite);
    }

    const readRewrite = `url.${address}.insteadOf`;
    git(checkout, 'config', '--replace-all', fetchKey, 'https://example.invalid/alias.git');
    git(checkout, 'config', '--add', readRewrite, 'https://example.invalid/alias.git');
    try {
      assert.equal(runCheck(options()).value.ready, true);
    } finally {
      git(checkout, 'config', '--unset-all', readRewrite);
    }
  });

  test('matching custom helper addresses do not establish a remote identity', (t) => {
    const key = 'remote.origin.url';
    const address = git(checkout, 'config', '--get', key);
    t.after(() => git(checkout, 'config', key, address));
    git(checkout, 'config', key, 'unknown-transport://example.invalid/project.git');
    const result = runCheck(options());
    assert.equal(result.ok, false);
    assert.match(result.error, /effective fetch and push addresses .* must all match/);
  });

  test('explicit scope keeps the reviewed HEAD, clean tree and result pointer checks', (t) => {
    const checked = { ...options(), claimedResult: resultFile, checkResult, pointer: pointer(3, 8) };
    assert.equal(runCheck(checked).value.ready, true);
    assert.equal(runCheck({ ...checked, pointer: pointer(4, 8) }).value.ready, false);
    const stale = runCheck({ ...checked, reviewedHead: `${head}^` });
    assert.equal(stale.value.reviewedHeadMatches, false);
    assert.equal(stale.value.ready, false);
    const stray = path.join(checkout, 'stray.txt');
    write(stray, 'dirty');
    t.after(() => fs.rmSync(stray));
    assert.equal(runCheck(checked).value.clean, false);
    assert.equal(runCheck(checked).value.ready, false);
  });

  test('checking status neither starts FSMonitor nor invokes configured monitor and diff helpers', (t) => {
    const config = 'core.fsmonitor';
    const helper = path.join(root, 'write-helper-marker.cjs');
    const marker = path.join(root, 'helper-ran');
    const trace = path.join(root, 'publish-trace.jsonl');
    const quote = (file) => `"${file.replaceAll('\\', '/')}"`;
    const externalCommand = `${quote(process.execPath)} ${quote(helper)}`;
    write(helper, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    git(checkout, 'config', 'diff.external', externalCommand);
    t.after(() => {
      git(checkout, 'config', '--unset', config);
      git(checkout, 'config', '--unset', 'diff.external');
    });

    git(checkout, 'config', config, 'true');
    const output = execFileSync(process.execPath, [cli, ...cliArgs()], {
      cwd: checkout, env: { ...ENV, GIT_TRACE2_EVENT: trace }, encoding: 'utf8',
    });
    assert.equal(JSON.parse(output).ready, true);
    const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const daemonStarts = events.filter((event) => event.event === 'child_start'
      && event.argv?.some((arg) => arg.includes('fsmonitor--daemon')));
    if (daemonStarts.length) git(checkout, 'fsmonitor--daemon', 'stop');
    assert.deepEqual(daemonStarts, []);

    git(checkout, 'config', config, externalCommand);
    const checked = runCheck(options());
    assert.equal(checked.ok, true, checked.error);
    assert.equal(checked.value.ready, true);
    assert.equal(runCheck({ ...options(), base: undefined }).ok, true);
    assert.equal(fs.existsSync(marker), false);
  });

  test('status rejects active external clean filters while allowing unused definitions', (t) => {
    const key = 'filter.publish-probe.clean';
    const marker = path.join(root, 'clean-helper-ran');
    const helper = path.join(root, 'clean-helper.cjs');
    const attr = path.join(checkout, '.gitattributes');
    const quote = (file) => `"${file.replaceAll('\\', '/')}"`;
    write(helper, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    git(checkout, 'config', key, `${quote(process.execPath)} ${quote(helper)}`);
    t.after(() => {
      fs.rmSync(attr, { force: true });
      git(checkout, 'config', '--unset', key);
    });

    const unused = runCheck(options());
    assert.equal(unused.ok, true, unused.error);
    assert.equal(unused.value.ready, true);
    write(attr, 'topic-first.txt filter=publish-probe\n');
    const used = runCheck(options());
    assert.equal(used.ok, false);
    assert.match(used.error, /external Git clean filter/);
    assert.equal(fs.existsSync(marker), false);
  });

  test('GIT_CONFIG cannot hide an active clean filter from either status mode', (t) => {
    const key = 'filter.publish-config-probe.clean';
    const alternate = path.join(root, 'publish-config-without-filter');
    const actual = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'config');
    fs.copyFileSync(actual, alternate);
    const attr = path.join(checkout, '.gitattributes');
    const tracked = path.join(checkout, paths[0]);
    const original = fs.readFileSync(tracked);
    const marker = path.join(root, 'config-filter-ran');
    const helper = path.join(root, 'config-filter.cjs');
    const quote = (file) => `"${file.replaceAll('\\', '/')}"`;
    write(helper, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    write(attr, `${paths[0]} filter=publish-config-probe\n`);
    fs.writeFileSync(tracked, Buffer.alloc(original.length, 0x78));
    git(checkout, 'config', key, `${quote(process.execPath)} ${quote(helper)}`);
    t.after(() => {
      fs.rmSync(attr);
      fs.writeFileSync(tracked, original);
      git(checkout, 'config', '--unset', key);
    });

    for (const target of [integration, null]) {
      const checked = spawnSync(process.execPath, [cli, ...cliArgs(target)], {
        env: { ...ENV, GIT_CONFIG: alternate }, encoding: 'utf8',
      });
      assert.equal(checked.status, 2, checked.stdout);
      assert.match(checked.stderr, /external Git clean filter/);
      assert.equal(fs.existsSync(marker), false);
    }
  });

  test('an undecodable POSIX filename never reaches status or its path-specific filter',
    { skip: process.platform === 'win32' }, (t) => {
      const byteOrigin = path.join(root, 'byte-path-origin');
      const byteCheckout = path.join(root, 'byte-path-checkout');
      git(root, 'init', '-q', byteOrigin);
      commitFile(byteOrigin, 'baseline.txt');
      git(root, 'clone', '-q', byteOrigin, byteCheckout);
      git(byteCheckout, 'checkout', '-qb', 'feat/byte-path');
      const name = Buffer.concat([Buffer.from('byte-'), Buffer.from([0x80]), Buffer.from('.txt')]);
      const filename = Buffer.concat([Buffer.from(byteCheckout + path.sep), name]);
      try {
        fs.writeFileSync(filename, 'base');
      } catch (error) {
        if (error.code !== 'EILSEQ' || error.syscall !== 'open') throw error;
        t.skip('The filesystem rejects undecodable filenames');
        return;
      }
      t.after(() => fs.rmSync(filename, { force: true }));
      write(path.join(byteCheckout, '.gitattributes'), '"byte-\\200.txt" filter=publish-byte-probe\n');
      git(byteCheckout, 'add', '--all');
      git(byteCheckout, 'commit', '-qm', 'Add byte path');
      const reviewedHead = git(byteCheckout, 'rev-parse', 'HEAD');
      const input = Buffer.concat([name, Buffer.from([0])]);
      const attrs = execFileSync('git', ['check-attr', '-z', '--stdin', 'filter'], {
        cwd: byteCheckout, env: ENV, input,
      });
      assert.deepEqual(attrs, Buffer.concat([input, Buffer.from('filter\0publish-byte-probe\0')]));

      const marker = path.join(root, 'byte-filter-ran');
      const helper = path.join(root, 'byte-filter.cjs');
      write(helper, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
      git(byteCheckout, 'config', 'filter.publish-byte-probe.clean', `"${process.execPath}" "${helper}"`);
      fs.writeFileSync(filename, 'edit');
      for (const target of [undefined, 'main']) {
        const checked = runCheck({ repo: byteCheckout, branch: 'feat/byte-path', reviewedHead, base: target });
        assert.equal(checked.ok, false);
        assert.match(checked.error, /non-UTF-8/);
        assert.equal(fs.existsSync(marker), false);
      }
    });

  test('status checks populated submodules for process filters and disables their monitor', () => {
    const nestedOrigin = path.join(root, 'status-submodule-remote');
    const nestedCheckout = path.join(root, 'status-submodule-checkout');
    git(root, 'init', '-q', nestedOrigin);
    commitFile(nestedOrigin, 'nested.txt');
    write(path.join(nestedOrigin, '.gitattributes'), 'nested.txt filter=publish-submodule-probe\n');
    git(nestedOrigin, 'add', '--', '.gitattributes');
    git(nestedOrigin, 'commit', '-qm', 'Set nested attributes');
    git(root, 'clone', '-q', '--branch', branch, checkout, nestedCheckout);
    git(nestedCheckout, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--', nestedOrigin, 'nested');
    git(nestedCheckout, 'commit', '-qm', 'Add nested repository');
    const review = git(nestedCheckout, 'rev-parse', 'HEAD');
    const nested = path.join(nestedCheckout, 'nested');
    const args = { repo: nestedCheckout, branch, reviewedHead: review, claimedPaths: ['.gitmodules', 'nested'] };
    const marker = path.join(root, 'nested-helper-ran');
    const helper = path.join(root, 'nested-helper.cjs');
    const quote = (file) => `"${file.replaceAll('\\', '/')}"`;
    const command = `${quote(process.execPath)} ${quote(helper)}`;
    write(helper, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    git(nested, 'config', 'core.fsmonitor', command);
    const monitor = runCheck(args);
    assert.equal(monitor.ok, true, monitor.error);
    assert.equal(monitor.value.ready, true);
    assert.equal(fs.existsSync(marker), false);

    git(nested, 'config', 'filter.publish-submodule-probe.process', command);
    const filter = runCheck(args);
    assert.equal(filter.ok, false);
    assert.match(filter.error, /external Git clean filter/);
    assert.equal(fs.existsSync(marker), false);
  });

  test('CLI checks the README attribution pattern with the shown truthful body', () => {
    const body = path.join(root, 'codex-body.md');
    const out = [];
    const errors = [];
    const sink = { log: (line) => out.push(line), error: (line) => errors.push(line) };
    const args = [...cliArgs(), '--pr-body', body];
    assert.equal(parse(args).value.base, integration);

    const readme = fs.readFileSync(new URL('../../plugins/imperium-tools/tools/publish-check/README.md', import.meta.url), 'utf8');
    const documentedPattern = readme.match(/--attribution '([^']+)'/)?.[1];
    assert.ok(documentedPattern);
    write(body, 'Description.\n\nValidation passed.\n\nGenerated with OpenAI Codex.\n');
    const output = execFileSync(process.execPath, [cli, ...args, '--attribution', documentedPattern], { encoding: 'utf8' });
    assert.equal(JSON.parse(output).prBodyFields.find(({ field }) => field === 'attribution').ok, true);
    assert.equal(main([...args, '--attribution', ATTRIBUTION], sink), 1);
    assert.equal(JSON.parse(out[0]).prBodyFields.find(({ field }) => field === 'attribution').ok, false);
    assert.equal(main([...args, '--base=missing'], sink), 2);
    assert.match(errors[0], /explicit base .* is missing/);
  });
});
