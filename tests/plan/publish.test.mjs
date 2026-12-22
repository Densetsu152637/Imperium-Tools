// The way of a live plan back into Git. Numbers in the names are the acceptance checks. The remote is always a bare
// repository in the temporary folder, and GitHub is invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { mergeFiles } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { pullText } from '../../plugins/imperium-tools/tools/plan/publish.mjs';
import { filesIn, git, good, makeBystander } from './live-helpers.mjs';
import { BRANCH, makePublishWorld, STEPS } from './publish-helpers.mjs';
import { cliSync, items, OLD } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];
const refs = (w) => git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/plan/').split('\n').filter(Boolean);
const tip = (w) => git(w.remote, 'rev-parse', BRANCH);
const note = (w, id, text) => good(w.root('set', id, '--note', text));
/** Everything that must not move when publish stops: files, HEAD, refs here and there. */
const state = (w) => [filesIn(w.plan), git(w.liveDir, 'rev-parse', 'HEAD'), refs(w), git(w.remote, 'for-each-ref'), w.gh().pulls];

test('a file is taken from the side that changed; our own batch coming back is no conflict', () => {
  const m = (o) => new Map(Object.entries(o).filter(([, v]) => v));
  const cases = [
    // old, live, base, batch -> merged, kind
    [['1', '1', '1'], '1'], [['1', '2', '1'], '2'], [['1', '1', '3'], '3', 'taken'], [['1', '2', '2'], '2'], [['1', '2', '3'], undefined, 'conflict'],
    [['1', '3', '2', '2'], '3'], [['1', '2', '2', '2'], '2'], [['1', '1', '2', '2'], '1'], // live went back after the batch
    [[null, '1', null], '1'], [[null, null, '1'], '1', 'taken'], [['1', null, '1'], null], [['1', '1', null], null, 'taken'], [['1', null, '2'], undefined, 'conflict'], [['1', '2', null], undefined, 'conflict'], [[null, '1', '2'], undefined, 'conflict'],
  ];
  for (const [[o, l, b, k], want, kind] of cases) {
    const r = mergeFiles({ old: m({ f: o }), live: m({ f: l }), base: m({ f: b }), batches: k ? [m({ f: k })] : [] });
    const text = JSON.stringify([o, l, b, k]);
    assert.deepEqual([r.conflicts.length, r.takenIn.length], [kind === 'conflict' ? 1 : 0, kind === 'taken' ? 1 : 0], text);
    if (kind !== 'conflict') assert.equal(r.merged.get('f') ?? null, want, text);
  }
  for (const [side, want] of [['live', '2'], ['base', '3']]) assert.equal(mergeFiles({ old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '3' }), take: new Map([['f', side]]) }).merged.get('f'), want);
});

test('S3.4 publish makes one commit on the target branch, pushes it, and opens one pull request; then it adds to it', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  const first = w.good();
  assert.deepEqual([first.nodes, first.pushed, first.pullRequest], [{ changed: ['A'], added: [], removed: [] }, true, 'https://github.com/acme/plans/pull/1']);
  assert.equal(git(w.repo, 'rev-parse', `${first.commit}^1`), git(w.remote, 'rev-parse', 'main'));
  assert.deepEqual(w.at(w.repo, first.commit), w.onDisk());
  assert.deepEqual(git(w.repo, 'diff', '--name-only', 'main', first.commit).split('\n'), ['docs/roadmap/nodes/a.json']);
  assert.equal(git(w.liveDir, 'status', '--porcelain'), 'M docs/roadmap/nodes/a.json'); // what the target branch lacks

  good(w.root('add', 'D', '--title', 'D'));
  good(w.root('move-to-issue', 'C', 'o/r#1'));
  const second = w.good();
  assert.deepEqual(second.nodes, { changed: ['A'], added: ['D'], removed: ['C'] });
  assert.deepEqual(git(w.repo, 'rev-list', '--parents', '-1', second.commit).split(' ').slice(1), [git(w.remote, 'rev-parse', 'main'), first.commit]);
  assert.equal(tip(w), second.commit);
  assert.deepEqual(w.at(w.repo, second.commit), w.onDisk());
  assert.equal(w.gh().pulls.length, 1);
  assert.match(w.gh().pulls[0].title, /^Plan update: 3 nodes$/);
  const check = path.join(w.path, 'checked');
  git(w.repo, 'worktree', 'add', '-q', '--detach', check, second.commit);
  assert.equal(good(w.in(w.code, 'check', '--plan', path.join(check, 'docs', 'roadmap'))).errors, 0);
  const again = w.good();
  assert.deepEqual([again.commit, tip(w), refs(w).length], [second.commit, second.commit, 2]); // nothing new, so no new batch
});

test('S3.1 an edit made at any step of publish is in this batch or in the next, never lost', async (t) => {
  const w = makePublishWorld(t, STEPS.map((_, i) => ({ id: `N${i}` })));
  const seen = [];
  for (const [i, step] of STEPS.entries()) {
    note(w, 'N0', `round ${i}`);
    let edit;
    const r = w.good([], { onStep: (name) => { if (name === step) edit = w.start(w.code, ['set', `N${i}`, '--note', `<at ${i}>`, '--plan', '@roadmap', '--as', 'root']); } });
    good(await edit);
    assert.match(w.file(`N${i}`), new RegExp(`<at ${i}>`), step);
    seen.push(git(w.repo, 'show', `${r.commit}:docs/roadmap/nodes/n${i}.json`).includes(`<at ${i}>`));
  }
  assert.ok(seen.slice(2).every((x) => !x), 'an edit after the comparison waits for the next batch');
  const end = w.good();
  assert.deepEqual(w.at(w.repo, end.commit), w.onDisk());
  STEPS.forEach((_, i) => assert.match(git(w.repo, 'show', `${tip(w)}:docs/roadmap/nodes/n${i}.json`), new RegExp(`<at ${i}>`)));
});

test('S3.2 edits that only together form a cycle stop publish before anything changes', (t) => {
  const w = makePublishWorld(t, ABC);
  good(w.root('dep', 'add', 'A', 'B'));
  w.editUp('B', { depends: ['A'] });
  const before = state(w);
  const r = w.publish();
  assert.match(r.error, /together with main does not pass check, so nothing was changed: .*cycle/);
  assert.equal(r.data.code, 'merged-invalid');
  assert.deepEqual(state(w), before);
  note(w, 'C', 'the live plan goes on');
  good(w.root('dep', 'rm', 'A', 'B'));
  assert.deepEqual(w.good().takenIn, ['B']);
});

test('S3.3 two publishers at once: one finishes, the other is told who is at work, and there is one batch', async (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  const results = await Promise.all([w.startPublish({ DOCTRINE_HOST: 'claude', IMPERIUM_PLAN_HOST: 'claude' }), w.startPublish({ DOCTRINE_HOST: 'codex', IMPERIUM_PLAN_HOST: 'codex' })]);
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true], JSON.stringify(results));
  assert.match(results.find((r) => !r.ok).error, /being published by process \d+/);
  assert.deepEqual([refs(w).length, w.gh().pulls.length], [1, 1]);
});

test('S3.5 after a squash merge nothing is unpublished and nothing conflicts, also with a newer batch', (t) => {
  for (const keepBranch of [false, true]) {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    w.squash({ keepBranch });
    git(w.repo, 'fetch', '-q', 'origin');
    assert.equal(w.good(['--no-push']).commit, null); // without the network it must not forget where the branch ends
    assert.deepEqual([w.good().commit, git(w.liveDir, 'status', '--porcelain')], [null, '']);
    assert.match(w.any('history').stderr, /0 plan file\(s\) are not in a published batch yet/);

    note(w, 'A', 'two');
    note(w, 'B', 'two');
    w.good();
    note(w, 'A', 'three');
    w.good(['--no-push']); // a newer batch, made before the merge was seen
    w.squash({ keepBranch });
    note(w, 'C', 'four');
    const r = w.good();
    assert.deepEqual(r.nodes, { changed: ['A', 'C'], added: [], removed: [] });
    assert.deepEqual(w.at(w.repo, tip(w)), w.onDisk());
    assert.equal(JSON.parse(w.file('A')).notes, 'one\ntwo\nthree');
    w.squash();
    assert.equal(w.good().commit, null);
    assert.ok(refs(w).length <= 1);
  }
});

test('a node set back after its batch was merged stays as it is in the live plan', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'too early');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'wrong node'));
  w.squash();
  assert.deepEqual(w.good().nodes.changed, ['A']);
  assert.equal(JSON.parse(w.file('A')).notes, '');
  assert.equal(JSON.parse(git(w.repo, 'show', `${tip(w)}:docs/roadmap/nodes/a.json`)).notes, '');
});

test('S3.6 a foreign change is taken in; one to a node also changed here stops publish until root decides', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'mine');
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'about\n'));
  w.editUp('B', { title: 'theirs' });
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes.changed, JSON.parse(w.file('B')).title], [['B'], ['A'], 'theirs']);
  assert.equal(fs.readFileSync(path.join(w.plan, 'README.md'), 'utf8').trim(), 'about');
  assert.deepEqual(good(w.any('history', 'B')).map((l) => [l.command, l.nodes[0].fields]), [['publish', ['taken in']]]);

  w.editUp('A', { title: 'theirs too' });
  note(w, 'C', 'waits');
  const before = state(w);
  const stopped = w.publish();
  assert.deepEqual([stopped.exit, stopped.data], [5, { code: 'publish-conflict', ids: ['A'] }]);
  assert.deepEqual(state(w), before);
  note(w, 'C', 'still usable');
  assert.equal(w.publish(['--take', 'A']).usage, true);
  const mine = w.good(['--take', 'live=A']);
  assert.deepEqual([mine.nodes.changed, JSON.parse(w.file('A')).title], [['A', 'C'], 'A']);
  w.editUp('A', { title: 'theirs again' });
  w.good(['--take', 'base=A']);
  assert.deepEqual([JSON.parse(w.file('A')).title, JSON.parse(w.file('A')).notes], ['theirs again', '']);
});

test('S3.7 publish leaves other worktrees and branches alone, refuses a public repository, and --no-push uses no network', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  fs.writeFileSync(path.join(w.repo, 'staged.txt'), 'x');
  git(w.repo, 'add', 'staged.txt');
  const look = () => [git(w.repo, 'status', '--porcelain'), git(w.repo, 'rev-parse', 'HEAD', 'main'), git(w.repo, 'for-each-ref', 'refs/heads'), filesIn(w.source)];
  const others = look();
  w.setGh({ visibility: 'PUBLIC' });
  const before = state(w);
  assert.match(w.publish().error, /acme\/plans is public.*Nothing was published/);
  w.setGh({ visibility: undefined });
  assert.match(w.publish().error, /does not say whether/);
  w.setGh({ visibility: 'PRIVATE', defaultBranch: BRANCH });
  assert.match(w.publish().error, /target or default branch.*never written/);
  assert.deepEqual(state(w), before);

  w.setGh({ calls: [], defaultBranch: 'main' });
  fs.renameSync(w.remote, `${w.remote}-away`);
  const local = w.good(['--no-push']);
  assert.deepEqual([local.pushed, w.gh().calls, refs(w).length], [false, [], 1]);
  assert.match(w.publish().error, /could not be fetched, so nothing was published/);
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
    git(w.up, 'fetch', '-q');
    git(w.up, 'checkout', '-q', '-B', 'x', `origin/${BRANCH}`);
    git(w.up, 'commit', '-q', '--allow-empty', '-m', 'by hand');
    git(w.up, 'push', '-q', 'origin', `HEAD:${BRANCH}`);
    return tip(w);
  };
  note(w, 'A', 'y');
  let theirs;
  const during = w.publish([], { onStep: (name) => { if (name === 'plan released') theirs = foreign(); } });
  assert.deepEqual([during.data.code, tip(w)], ['push-failed', theirs]);
  note(w, 'B', 'usable');
  const before = state(w);
  assert.match(w.publish().error, /ends in a commit that publish did not make here/);
  assert.deepEqual([state(w), tip(w)], [before, theirs]);
});

test('no push of publish is ever forced or aimed at another branch', (t) => {
  const source = fs.readFileSync(new URL('../../plugins/imperium-tools/tools/plan/publish.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/'push'/g).length, 1);
  assert.match(source, /'push', '--porcelain', '--no-follow-tags', 'origin', `\$\{commit\}:refs\/heads\/\$\{branch\}`\)/);
  assert.doesNotMatch(source, /--force|--delete|--mirror|--all\b/);
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  git(w.repo, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*'); // a setting of the repository changes nothing
  git(w.repo, 'branch', 'private-work');
  w.good();
  assert.doesNotMatch(git(w.remote, 'for-each-ref'), /private-work/);
});

test('publish pushes only to the repository whose visibility it asked for', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  const elsewhere = path.join(w.path, 'elsewhere.git');
  git(w.path, 'init', '-q', '--bare', elsewhere);
  const before = state(w);
  for (const [key, value] of [['remote.origin.pushurl', elsewhere], ['remote.origin.pushurl', 'https://github.com/acme/open.git'], ['remote.origin.url', elsewhere]]) {
    git(w.repo, 'config', '--add', key, value);
    assert.match(w.publish().error, /origin pushes to another address.*nothing was published|registered under another key/i, `${key} ${value}`);
    git(w.repo, 'config', '--unset', '--fixed-value', key, value);
  }
  assert.deepEqual([state(w), git(elsewhere, 'for-each-ref')], [before, '']);
  git(w.repo, 'config', 'remote.origin.pushurl', 'https://github.com/Acme/Plans.git');
  assert.equal(w.good().pushed, true);
});

test('publish and adopt run from a hook of another repository leave that repository alone', async (t) => {
  const w = makePublishWorld(t, ABC);
  const other = makeBystander(w.path);
  const before = other.look();
  note(w, 'A', 'x');
  w.editUp('B', { title: 'theirs' });
  const r = await w.startPublish(other.env, 0);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([w.at(w.remote, BRANCH), JSON.parse(w.file('B')).title], [w.onDisk(), 'theirs']);
  const root = ['--plan', '@roadmap', '--as', 'root'];
  for (const args of [['live', 'adopt', '--from', w.source, '--dry-run'], ['history', '--verify'], ['publish', '--discard', 'A', '--note', 'x']]) good(w.run(w.code, [...args, ...root], other.env));
  assert.deepEqual(other.look(), before);
});

test('what is no ID never gets from the target branch into a commit or a pull request', (t) => {
  const w = makePublishWorld(t, ABC);
  w.good();
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'odd `name.json'), JSON.stringify({ id: 'secret `text` @somebody', title: 'x' })));
  assert.match(w.publish().error, /does not pass check, so nothing was changed/);
  note(w, 'A', 'x');
  w.upstream((dir) => { fs.rmSync(path.join(dir, 'nodes', 'odd `name.json')); for (const f of ['b', 'c']) fs.writeFileSync(path.join(dir, 'nodes', `${f}.json`), JSON.stringify({ id: 'secret `text` @somebody', 'a private key': 1 })); });
  good(w.root('move-to-issue', 'C', 'o/r#1')); // so only the file of the target branch could name it
  w.good(['--take', 'live=B,C']);
  const { title, body } = w.gh().pulls[0];
  const message = git(w.repo, 'log', '-1', '--format=%B', tip(w));
  assert.match(body, /Changed \(2\): `A`, `B`\n- Removed \(1\): `c`/);
  assert.doesNotMatch(title + body + message, /secret|somebody|private/);
});

test('S3.8 --discard sets one node back to the target branch, with a note, and the history knows', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  note(w, 'B', 'x');
  w.good();
  assert.equal(w.root('publish', '--discard', 'A').code, 2);
  good(w.root('publish', '--discard', 'A', '--note', 'not agreed'));
  const line = good(w.any('history', 'A')).at(-1);
  assert.deepEqual([line.command, line.note, line.actor], ['publish --discard', 'not agreed', 'root']);
  assert.deepEqual(w.good().nodes.changed, ['B']);
  good(w.root('publish', '--discard', 'B', '--note', 'neither'));
  w.good(); // the open pull request must not keep the edits
  assert.deepEqual(w.at(w.repo, tip(w)), w.at(w.repo, 'main'));
  good(w.root('add', 'D', '--title', 'D'));
  good(w.root('dep', 'add', 'C', 'D'));
  assert.match(w.root('publish', '--discard', 'D', '--note', 'x').error.error, /does not pass check, so nothing was changed/);
  good(w.root('dep', 'rm', 'C', 'D'));
  good(w.root('publish', '--discard', 'D', '--note', 'x'));
  assert.notEqual(w.any('show', 'D').code, 0);
  assert.deepEqual(good(w.root('history', '--verify')).strangers, []);
});

test('S3.9 commit, pull request and history hold only counts, node IDs, names of fields and actors', (t) => {
  const w = makePublishWorld(t, ABC);
  const tree = w.claim('B');
  good(w.in(tree, 'update', '--note', 'zebra note', '--status', 'in progress'));
  good(w.root('set', 'A', 'title', 'yak title', '--if-node', w.node('A').nodeRevision));
  good(w.root('gate', 'add', 'G', '--title', 'xerus gate', '--node', 'C'));
  assert.deepEqual(good(w.root('history', '--verify')).strangers, []);
  w.good();
  const { title, body } = w.gh().pulls[0];
  const message = git(w.repo, 'log', '-1', '--format=%B', tip(w));
  assert.equal(title, 'Plan update: 2 nodes');
  assert.equal(body, ['One batch of edits from the live plan. It holds only plan files and passed `check`.', '', '- Changed (2): `A`, `B`', '- `plan.json` changed', '', 'Later batches are added to this pull request until it is merged.'].join('\n'));
  assert.equal(message, 'Plan update: 2 nodes\n\nA: title (root)\nB: notes, status (agent-b)\nplan.json changed');
  for (const text of [title, body, message, fs.readFileSync(path.join(w.plan, '.plan.history.jsonl'), 'utf8'), JSON.stringify(w.gh().calls)]) assert.doesNotMatch(text, /zebra|yak|xerus/);
});

test('S3.9 history --verify, and publish, name files changed by hand or by an older copy of the tool', (t) => {
  const w = makePublishWorld(t, [...ABC, { id: 'D' }]);
  note(w, 'A', 'x');
  good(cliSync(OLD, w.plan, 'set', 'B', '--note', 'older tool'));
  const file = path.join(w.plan, 'nodes', 'c.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"title": "C"', '"title": "by hand"'));
  good(w.root('gate', 'add', 'G', '--title', 'gate', '--node', 'C'));
  const plan = path.join(w.plan, 'plan.json');
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('"gate"', '"door"'));
  const want = [{ id: 'B', why: 'it was changed without a recorded edit' }, { id: 'C', why: 'it was changed without a recorded edit' }, { id: 'plan.json', why: 'its file differs from the last recorded edit' }];
  assert.deepEqual(w.good(['--no-push']).strangers, want);
  fs.rmSync(path.join(w.plan, 'nodes', 'a.json'));
  fs.appendFileSync(path.join(w.plan, '.plan.history.jsonl'), '{"v":1,"at":"20');
  const r = w.root('history', '--verify');
  assert.equal(r.code, 1);
  assert.deepEqual(r.data, { strangers: [{ id: 'A', why: 'its file is gone' }, ...want], unreadable: 1 });
});

test('the pull request text keeps to IDs and counts, however many there are', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `NODE-${i}`);
  const { title, body } = pullText({ changed: ids, added: [], removed: ['X/1'], files: ['plan.json'] });
  assert.equal(title, 'Plan update: 1001 nodes');
  const [, shown, more] = /Changed \(1000\): (.*) and (\d+) more\n- Removed \(1\): `X\/1`/.exec(body);
  assert.equal(shown.split(', ').length + Number(more), 1000);
  const long = pullText({ changed: ids.map((id) => id.padEnd(60, 'x')), added: ids, removed: ids, files: [] });
  assert.ok(long.body.length < 20000);
});

test('S3.10 live adopt --dry-run lists what another copy holds, field by field, and writes nothing', (t) => {
  const w = makePublishWorld(t, ABC);
  const other = path.join(w.path, 'other');
  fs.cpSync(w.source, other, { recursive: true });
  for (const args of [['set', 'A', '--note', 'only there'], ['add', 'E', '--title', 'E']]) assert.ok(run([...args, '--plan', other], { env: { ...w.env, IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'none') } }).ok);
  good(w.root('set', 'A', '--pr', 'o/r#1'));
  const before = [filesIn(w.plan), filesIn(other), refs(w)];
  assert.equal(w.root('live', 'adopt', '--from', other).code, 2);
  const r = good(w.root('live', 'adopt', '--from', other, '--dry-run'));
  assert.deepEqual(r.nodes, [{ id: 'A', fields: [{ field: 'notes', other: 'only there', live: '' }, { field: 'prs', other: [], live: ['o/r#1'] }] }, { id: 'E', only: 'other' }]);
  assert.deepEqual([filesIn(w.plan), filesIn(other), refs(w)], before);
});
