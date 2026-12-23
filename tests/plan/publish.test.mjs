// The way of a live plan back into Git. Numbers in the names are the acceptance checks. The remote is always a bare
// repository in the temporary folder, and GitHub is invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { pullText } from '../../plugins/imperium-tools/tools/plan/publish.mjs';
import { filesIn, git, good } from './live-helpers.mjs';
import { answerTo, BRANCH, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { cliSync, items, OLD } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];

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
  assert.deepEqual([again.commit, tip(w), refs(w).length], [second.commit, second.commit, 1]); // nothing new, so no new batch
});

test('S3.2 edits that only together form a cycle stop publish before anything changes', (t) => {
  const w = makePublishWorld(t, ABC);
  good(w.root('dep', 'add', 'A', 'B'));
  w.editUp('B', { depends: ['A'] });
  const args = answerTo(w.asks('B'), 'main');
  const before = state(w);
  const r = w.publish(args);
  assert.match(r.error, /together with main does not pass check, so nothing was changed: .*cycle/);
  assert.equal(r.data.code, 'merged-invalid');
  assert.deepEqual(state(w), before);
  note(w, 'C', 'the live plan goes on');
  good(w.root('dep', 'rm', 'A', 'B'));
  assert.deepEqual(w.good(args).takenIn, ['B']); // the question is still the same one
});

test('S3.3 two publishers at once: one finishes, the other is told who is at work, and there is one batch', async (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'x');
  const results = await Promise.all([w.startPublish({ DOCTRINE_HOST: 'claude', IMPERIUM_PLAN_HOST: 'claude' }), w.startPublish({ DOCTRINE_HOST: 'codex', IMPERIUM_PLAN_HOST: 'codex' })]);
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true], JSON.stringify(results));
  assert.match(results.find((r) => !r.ok).error, /being published by process \d+/);
  assert.deepEqual([refs(w).length, w.gh().pulls.length], [1, 1]);
});

test('what is no ID never gets from the target branch into a commit or a pull request', (t) => {
  const w = makePublishWorld(t, ABC);
  w.good();
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'odd `name.json'), JSON.stringify({ id: 'secret `text` @somebody', title: 'x' })));
  assert.match(w.publish(answerTo(w.asks('odd??name'), 'main')).error, /does not pass check, so nothing was changed/);
  note(w, 'A', 'x');
  w.upstream((dir) => { fs.rmSync(path.join(dir, 'nodes', 'odd `name.json')); for (const f of ['b', 'c']) fs.writeFileSync(path.join(dir, 'nodes', `${f}.json`), JSON.stringify({ id: 'secret `text` @somebody', 'a private key': 1 })); });
  good(w.root('move-to-issue', 'C', 'o/r#1')); // so only the file of the target branch could name it
  assert.doesNotMatch(w.publish().error, /private/);
  w.answer('live');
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
  assert.match(w.root('publish', '--discard', 'a', '--note', 'x').error.error, /no node a, .*written exactly/);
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
