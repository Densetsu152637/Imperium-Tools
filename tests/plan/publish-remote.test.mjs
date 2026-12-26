// Where publish writes to and where it never does. The remote is a bare repository in the temporary folder, and GitHub is
// invented.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runGh } from '../../plugins/imperium-tools/tools/plan/github.mjs';
import { resolveOrigin } from '../../plugins/imperium-tools/tools/plan/origin.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';
import { filesIn, git, good, makeBystander, writeUndoJournal } from './live-helpers.mjs';
import { answerTo, BRANCH, fakeGh, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];

test('S3.7 publish leaves other worktrees and branches alone, refuses a public repository, and --no-push uses no network', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  fs.writeFileSync(path.join(w.repo, 'staged.txt'), 'x');
  git(w.repo, 'add', 'staged.txt');
  const look = () => [git(w.repo, 'status', '--porcelain'), git(w.repo, 'rev-parse', 'HEAD', 'main'), git(w.repo, 'for-each-ref', 'refs/heads'), filesIn(w.source)];
  const others = look();
  w.setGh({ visibility: 'PUBLIC' });
  const before = state(w);
  assert.match(w.publish().error, /acme\/plans is public, not private.*Nothing was published/);
  w.setGh({ visibility: 'INTERNAL' });
  assert.match(w.publish().error, /is internal, not private/);
  w.setGh({ visibility: undefined });
  assert.match(w.publish().error, /does not say who can read/);
  w.setGh({ visibility: 'PRIVATE', defaultBranch: BRANCH });
  assert.match(w.publish().error, /target or default branch.*never written/);
  assert.deepEqual(state(w), before);

  w.setGh({ calls: [], defaultBranch: 'main' });
  fs.renameSync(w.remote, `${w.remote}-away`);
  const local = w.good(['--no-push']);
  assert.deepEqual([local.pushed, w.gh().calls, refs(w).length], [false, [], 1]);
  assert.match(w.publish().error, /could not be read, so nothing was published/);
  fs.renameSync(`${w.remote}-away`, w.remote);
  w.setGh({ visibility: 'PUBLIC' });
  assert.equal(w.good(['--allow-public']).commit, local.commit); // the commit made offline is the one that is pushed
  assert.deepEqual(look(), others);
  assert.equal(git(w.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').sort().join(), `refs/heads/main,refs/heads/${BRANCH}`);
});

test('a refused push or pull request leaves the live plan usable, and the next publish goes on', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  w.good();
  note(w, 'A', 'y');
  const old = tip(w);
  fs.writeFileSync(path.join(w.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 });
  const refused = w.publish();
  assert.equal(refused.data.code, 'push-failed');
  assert.match(refused.error, /protected branch.*live plan is unharmed.*run publish again/);
  assert.equal(tip(w), old);
  fs.rmSync(path.join(w.remote, 'hooks', 'pre-receive'));
  note(w, 'B', 'goes on');
  w.setGh({ broken: ['pr edit'] });
  assert.equal(w.publish().data.code, 'pull-request-failed');
  w.setGh({ broken: [] });
  const r = w.good();
  assert.deepEqual([w.at(w.repo, tip(w)), w.gh().pulls.length, r.nodes.changed], [w.onDisk(), 1, ['A', 'B']]);
});

test('a foreign commit on the batch branch stops publish, before or during it, and is never overwritten', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  w.good();
  const foreign = () => {
    git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, git(w.remote, 'commit-tree', `${BRANCH}^{tree}`, '-p', BRANCH, '-m', 'by hand'));
    return tip(w);
  };
  note(w, 'A', 'y');
  let theirs;
  const during = w.publish([], { onStep: (name) => { if (name === 'plan released') theirs = foreign(); } });
  assert.deepEqual([during.data.code, tip(w)], ['push-failed', theirs]);
  note(w, 'B', 'usable');
  const before = state(w);
  assert.match(w.publish().error, /is no batch that this repository knows\. Either somebody else pushed to the branch, or a pull request of an older batch was opened again\. Nothing was published/);
  assert.deepEqual([state(w), tip(w)], [before, theirs]);
});

test('no push of publish is ever forced or aimed at another branch', (t) => {
  const source = fs.readFileSync(new URL('../../plugins/imperium-tools/tools/plan/publish.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/'push'/g).length, 1);
  assert.match(source, /'push', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', remote\.where\.push, `\$\{commit\}:refs\/heads\/\$\{remote\.branch\}`\)/);
  assert.doesNotMatch(source, /--force|--delete|--mirror|--all\b/);
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  git(w.repo, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*'); // a setting of the repository changes nothing
  git(w.repo, 'branch', 'private-work');
  w.good();
  assert.doesNotMatch(git(w.remote, 'for-each-ref'), /private-work/);
});

test('the addresses of origin are followed to the end, and all must be one repository on github.com', (t) => {
  const dir = makeTmp('plan-origin-');
  t.after(() => rmTmp(dir));
  const web = 'https://github.com/Acme/Plans.git';
  const hub = ['git', 'github.com'].join('@');
  const ssh = `${hub}:acme/plans.git`;
  const other = ['git', 'example.com'].join('@');
  const cases = [
    // settings -> [address for reading, for pushing], or the refusal
    [[['remote.origin.url', web]], [web, web]],
    [[['remote.origin.url', web], ['remote.origin.pushurl', ssh]], [web, ssh]],
    [[['remote.origin.url', web], [`url.${hub}:.pushInsteadOf`, 'https://github.com/']], [web, `${hub}:Acme/Plans.git`]],
    [[['remote.origin.url', 'gh:acme/plans'], ['url.https://github.com/.insteadOf', 'gh:']], ['https://github.com/acme/plans', 'https://github.com/acme/plans']],
    [[], /does not say where origin leads/],
    [[['remote.origin.url', web], ['remote.origin.pushurl', 'https://github.com/acme/open.git']], /more than one repository/],
    [[['remote.origin.url', web], ['remote.origin.pushurl', web], ['remote.origin.pushurl', '/srv/copy.git']], /no repository on github\.com/],
    [[['remote.origin.url', web], ['remote.origin.url', 'https://github.com/acme/open.git']], /more than one repository/],
    [[['remote.origin.url', web], ['url.https://github.com/acme/open.git.pushInsteadOf', web]], /more than one repository/],
    [[['remote.origin.url', web], ['url.https://example.com/.insteadOf', 'https://github.com/']], /no repository on github\.com/],
    [[['remote.origin.url', web], [`url.${hub}:.insteadOf`, 'https://github.com/'], [`url.${other}:.insteadOf`, `${hub}:`]], /on to another one/],
    [[['remote.origin.url', web], ['remote.origin.pushurl', ssh], [`url.${other}:.pushInsteadOf`, `${hub}:`]], /on to another one/],
    [[['remote.origin.url', web], [`remote.${web}.pushurl`, 'https://github.com/acme/open.git']], /on to another one/],
    ...[['https://user:word', 'github.com/acme/plans'].join('@'), 'http://github.com/acme/plans', 'file://github.com/acme/plans', 'https://github.com.example.com/acme/plans', 'https://github.com:8443/acme/plans', 'https://github.com/acme/..', '../plans']
      .map((url) => [[['remote.origin.url', url]], /no repository on github\.com/]),
  ];
  cases.forEach(([settings, want], i) => {
    const repo = path.join(dir, String(i));
    git(dir, 'init', '-q', repo);
    for (const [key, value] of settings) git(repo, 'config', '--add', key, value);
    const r = resolveOrigin(repo);
    if (Array.isArray(want)) assert.deepEqual(r.value, { repo: 'acme/plans', fetch: want[0], push: want[1] }, r.error);
    else assert.match(r.error ?? '', want, JSON.stringify(settings));
  });
});

test('visibility and address are looked at again directly before the push', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  const during = (change, opts = {}) => w.publish([], { onStep: (name) => { if (name === 'plan released') change(); }, ...opts });
  const r = during(() => w.setGh({ visibility: 'INTERNAL' }));
  assert.equal(r.data.code, 'push-failed');
  assert.match(r.error, /is internal, not private.*live plan is unharmed/);
  w.setGh({ visibility: 'PRIVATE' });
  let push = w.remote;
  const moved = during(() => { push = `${w.remote}-other`; }, { originOf: () => ({ ok: true, value: { ...w.origin, push } }) });
  assert.match(moved.error, /another address than a moment ago/);
  assert.doesNotMatch(git(w.remote, 'for-each-ref'), /batch/);
  assert.equal(w.good().pushed, true);
});

test('no test reaches the real gh: the default way is closed for all of them', (t) => {
  assert.equal(process.env.IMPERIUM_PLAN_OFFLINE, '1');
  assert.match(runGh(['--version']).error, /IMPERIUM_PLAN_OFFLINE/);
  const w = makePublishWorld(t, ABC);
  assert.match(w.publish([], { github: undefined }).error, /does not say who can read.*IMPERIUM_PLAN_OFFLINE/);
  // The same in a process of its own, with the real address of origin.
  assert.match(w.spawned(w.code, ['publish', '--plan', '@roadmap', '--as', 'root']).stderr, /IMPERIUM_PLAN_OFFLINE/);
  assert.deepEqual(fs.readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.mjs')).filter((f) => !/from '\.\/(helpers|shared-helpers|live-helpers|publish-helpers|sync-helpers)\.mjs'/.test(fs.readFileSync(new URL(f, import.meta.url), 'utf8'))), []);
});

test('publish and adopt run from a hook of another repository leave that repository alone', async (t) => {
  const w = makePublishWorld(t, ABC);
  const other = makeBystander(w.path);
  const before = other.look();
  note(w, 'A', 'x');
  w.editUp('B', { title: 'theirs' });
  const r = await w.startPublish(other.env, 0, answerTo(w.asks('B'), 'main'));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([w.at(w.remote, BRANCH), JSON.parse(w.file('B')).title], [w.onDisk(), 'theirs']);
  const root = ['--plan', '@roadmap', '--as', 'root'];
  for (const args of [['live', 'adopt', '--from', w.source, '--dry-run'], ['history', '--verify'], ['publish', '--discard', 'A', '--note', 'x']]) good(w.run(w.code, [...args, ...root], other.env));
  assert.deepEqual(other.look(), before);
});

for (const step of ['plan released', 'pushed']) {
  test(`attaching HEAD at '${step}' stops the remaining remote publication`, (t) => {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'held back');
    const before = git(w.remote, 'for-each-ref');
    const result = w.publish([], { onStep: (name) => {
      if (name === step) git(w.liveDir, 'checkout', '-qb', 'attached-during-publish');
    } });
    assert.equal(result.data?.code, 'publish-attached');
    assert.equal(result.data.pushed, step === 'pushed');
    if (step === 'plan released') assert.equal(git(w.remote, 'for-each-ref'), before);
    else assert.equal(tip(w), result.data.commit);
    assert.deepEqual(w.gh().pulls, []);
    assert.equal(w.gh().calls.some((args) => args[0] === 'pr' && ['edit', 'create'].includes(args[1])), false);
  });
}

test('attachment after fetch prevents recovery of a pending graph transaction', (t) => {
  const w = makePublishWorld(t, ABC);
  writeUndoJournal(w.plan);
  const graph = filesIn(w.plan);
  const before = git(w.remote, 'for-each-ref');
  const result = w.publish([], { onStep: (step) => {
    if (step === 'fetched') git(w.liveDir, 'checkout', '-qb', 'attached-after-fetch');
  } });
  assert.equal(result.data?.code, 'publish-attached');
  assert.deepEqual(filesIn(w.plan), graph);
  assert.equal(git(w.remote, 'for-each-ref'), before);
  assert.deepEqual(w.gh().pulls, []);
});

test('attachment while discard acquires the graph lock prevents recovery', (t) => {
  const w = makePublishWorld(t, ABC);
  writeUndoJournal(w.plan);
  const graph = filesIn(w.plan);
  const lock = path.join(w.plan, '.plan.lock');
  const write = fs.writeFileSync;
  let attached = false;
  const mock = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (file === lock && !attached) {
      attached = true;
      git(w.liveDir, 'checkout', '-qb', 'attached-at-discard');
    }
    return write(file, ...args);
  });
  try {
    assert.equal(w.publish(['--discard', 'A', '--note', 'refused']).data?.code, 'publish-attached');
  } finally {
    mock.mock.restore();
  }
  assert.equal(attached, true);
  assert.deepEqual(filesIn(w.plan), graph);
});

test('attachment during the second visibility check prevents the Git push', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'held back');
  const before = git(w.remote, 'for-each-ref');
  const gh = fakeGh(w.ghFile);
  let visibilityChecks = 0;
  const result = w.publish([], { github: (args) => {
    if (args[0] === 'repo' && args[1] === 'view' && ++visibilityChecks === 2) {
      git(w.liveDir, 'checkout', '-qb', 'attached-at-visibility');
    }
    return gh(args);
  } });
  assert.equal(visibilityChecks, 2);
  assert.equal(result.data?.code, 'publish-attached');
  assert.equal(result.data.pushed, false);
  assert.equal(git(w.remote, 'for-each-ref'), before);
  assert.deepEqual(w.gh().pulls, []);
});
