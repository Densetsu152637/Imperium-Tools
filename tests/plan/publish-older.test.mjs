// A content of ours that was replaced or thrown away never comes back by itself, also not with an older pull request that
// somebody opens again. All with real Git.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readMemory, refsNow } from '../../plugins/imperium-tools/tools/plan/memory.mjs';
import { git, good } from './live-helpers.mjs';
import { BRANCH, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';

const ABC = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
const EARLIER = /^main brings back A: this is an earlier version of ours that was replaced or discarded\. Nothing was changed\./;
const memoryOf = (w) => JSON.parse(git(w.repo, 'cat-file', 'blob', 'refs/plan/batch-memory/roadmap'));
const notes = (w) => JSON.parse(w.file('A')).notes;

/** Close the open pull request and delete our branch, as a person on GitHub would. Returns what brings both back. */
function abandon(w) {
  const sha = tip(w);
  const { number } = w.gh().pulls.find((p) => p.state === 'open');
  const setState = (to) => w.setGh({ pulls: w.gh().pulls.map((p) => (p.number === number ? { ...p, state: to } : p)) });
  setState('closed');
  git(w.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  return () => { git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, sha); setState('open'); };
}

/** Each starts with A: one in pull request 1, closed, and its branch deleted. `again` opens it again. */
const WAYS = {
  'two later batches have arrived': (w, again, discard) => { discard(); note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); again(); w.squash(); },
  'the discard has arrived, and publish has seen that': (w, again, discard) => { note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); w.good(); again(); w.squash(); },
  'the discard came only after the later batch, and publish has not seen it arrive': (w, again, discard) => { note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); again(); w.squash(); },
  'the later batch was seen, and somebody changed the node back': (w, again, discard) => { discard(); note(w, 'A', 'two'); w.good(); w.squash(); w.good(); note(w, 'A', 'three'); discard(); w.editUp('A', { notes: '' }); again(); w.squash(); },
  'publish ran in between, without the discard': (w, again, discard) => { discard(); for (const x of ['x', 'y']) { note(w, 'B', x); w.good(); } w.squash(); again(); w.squash(); },
  'the discard was seen while a later batch arrived': (w, again, discard) => { note(w, 'A', 'two'); w.good(); discard(); w.squash(); w.good(); w.squash(); again(); w.squash(); },
  'somebody reverted the target branch before': (w, again, discard) => { discard(); note(w, 'A', 'two'); w.good(); w.squash(); note(w, 'A', 'three'); discard(); w.editUp('A', { notes: '' }); again(); w.squash(); },
  'the target branch went away and came back': (w, again, discard) => { discard(); w.editUp('A', { title: 'theirs' }); w.editUp('A', { title: 'A' }); w.good(); again(); w.squash(); },
  'the target branch was rewritten': (w, again, discard) => { discard(); note(w, 'B', 'x'); w.good(); w.squash(); w.good(); git(w.remote, 'update-ref', 'refs/heads/main', 'main~1'); again(); w.squash(); },
};
for (const [name, way] of Object.entries(WAYS)) {
  test(`an older pull request is merged after all, and publish asks: ${name}`, (t) => {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    way(w, abandon(w), () => good(w.root('publish', '--discard', 'A', '--note', 'no')));
    const before = [notes(w), state(w)];
    assert.notEqual(before[0], 'one');
    const stopped = w.publish();
    assert.deepEqual([stopped.exit, stopped.data], [5, { code: 'publish-conflict', ids: ['A'] }]);
    assert.match(stopped.error, EARLIER);
    assert.deepEqual([notes(w), state(w)], before);
    assert.deepEqual([w.good(['--take', 'live=A']).nodes.changed.includes('A'), notes(w)], [true, before[0]]);
  });
}

test('an older pull request is opened again before the next publish: the batch without the edit goes on top of it', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'A', 'two');
  w.good();
  w.squash();
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  w.good();
  w.squash();
  w.good();
  again();
  // The commit of that pull request is gone here, as after git gc.
  git(w.repo, 'reflog', 'expire', '--expire=now', '--all');
  git(w.repo, 'gc', '-q', '--prune=now');
  assert.throws(() => git(w.repo, 'cat-file', '-e', tip(w)));
  assert.deepEqual([w.good().nodes.changed, notes(w)], [[], '']);
  assert.deepEqual(w.at(w.repo, tip(w)), w.onDisk());
  assert.equal(w.gh().pulls.filter((p) => p.state === 'open').length, 1);
  w.squash();
  assert.deepEqual([w.good().commit, notes(w)], [null, '']);
});

test('an older pull request is only opened again, and the batch that was thrown away later arrives as expected', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const again = abandon(w);
  note(w, 'A', 'two');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  w.squash();
  again();
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes.changed, notes(w)], [[], ['A'], '']);
});

test('a publisher was killed after its push, and that pull request is merged later', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  note(w, 'A', 'two');
  w.killAt('pushed');
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'B', 'x');
  w.good();
  w.squash();
  again();
  w.squash();
  assert.match(w.publish().error, EARLIER);
  assert.equal(notes(w), '');
});

test('root takes such a content back once, and is not asked about it again', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  w.good();
  again();
  w.squash();
  assert.match(w.publish().error, EARLIER);
  const kept = memoryOf(w).files['nodes/a.json'].length;
  assert.deepEqual([w.good(['--take', 'base=A']).takenIn, notes(w), memoryOf(w).files['nodes/a.json']?.length ?? 0], [['A'], 'one', kept - 1]);
  w.editUp('A', { notes: '' });
  w.good();
  w.editUp('A', { notes: 'one' });
  assert.deepEqual([w.good().takenIn, notes(w)], [['A'], 'one']);
});

test('after a rewrite the question about it is asked once, and later conflicts are ordinary ones', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.squash({ keepBranch: true });
  w.good();
  note(w, 'A', 'more');
  w.good();
  git(w.remote, 'update-ref', 'refs/heads/main', 'main~1');
  assert.match(w.publish().error, /^main was rewritten/);
  w.good(['--take', 'live=A']);
  w.editUp('A', { title: 'theirs' });
  const stopped = w.publish();
  assert.match(stopped.error, /^changed both in the live plan and on main: A\./);
  assert.doesNotMatch(stopped.error, /rewritten/);
});

for (const isLocal of [false, true]) test(`the memory of release 0.2.0 is taken over${isLocal ? ', also with --no-push' : ''}: its batches are known, and its refs go away`, (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  const first = w.good().commit;
  note(w, 'A', 'two');
  const second = w.good().commit;
  const again = abandon(w);
  const set = (name, sha) => git(w.repo, 'update-ref', `refs/plan/${name}/roadmap${sha === second ? '/2' : ''}`, sha);
  for (const ref of refs(w)) git(w.repo, 'update-ref', '-d', ref);
  git(w.repo, 'update-ref', '-d', 'refs/plan/batch-memory/roadmap');
  set('batch-ends', first);
  set('batch-unclear', first);
  set('batches', second);
  set('batch-begun', second);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'B', 'x');
  if (isLocal) w.good(['--no-push']); // makes the memory as well
  const third = w.good().commit;
  assert.deepEqual(git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/plan/').split('\n').map((x) => x.split('/')[2]), ['batch-memory', 'batches']);
  const { commits, files } = memoryOf(w);
  assert.deepEqual([commits, files['nodes/a.json'].length, files['nodes/b.json'].length], [[first, second, third], 2, 1]);
  w.squash();
  again();
  w.squash();
  assert.match(w.publish().error, EARLIER);
});

test('the memory made from release 0.2.0 knows which batches have had their time', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  const first = w.good().commit;
  const one = w.file('A');
  note(w, 'A', 'two');
  const second = w.good().commit;
  w.squash();
  w.good();
  git(w.repo, 'update-ref', '-d', 'refs/plan/batch-memory/roadmap');
  git(w.repo, 'update-ref', 'refs/plan/batch-ends/roadmap', first);
  git(w.repo, 'update-ref', 'refs/plan/batches/roadmap/2', second);
  git(w.repo, 'update-ref', 'refs/plan/batch-begun/roadmap/2', second);
  // The second one is what the live plan took in, so neither can arrive any more.
  const [worktree, plan] = [w.liveDir, w.plan].map((x) => x.split(path.sep).join('/'));
  const live = { worktree, plan, name: 'roadmap', base: 'main' };
  assert.deepEqual(readMemory(live, refsNow(live).value).value.ours.get('nodes/a.json').map((x) => x.out), [null, null]);
  note(w, 'A', 'three');
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), one)); // somebody goes back to the first batch
  assert.match(w.publish().error, EARLIER);
});

test('a killed publisher had made the same content on a newer target branch: only what our branch changes is expected', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const ours = w.file('A');
  w.editUp('A', { title: 'theirs' });
  w.publish(['--take', 'live=A'], { onStep: (name) => { if (name === 'plan released') throw new Error('killed'); } });
  note(w, 'A', 'two');
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), ours)); // that takes their title away again
  assert.match(w.publish().error, EARLIER);
});

test('two batches of ours arrive one after the other with merge commits, and the second takes back the first: no question', (t) => {
  const w = makePublishWorld(t, ABC);
  const merge = (sha) => {
    const tree = git(w.remote, 'merge-tree', '--write-tree', 'main', sha);
    git(w.remote, 'update-ref', 'refs/heads/main', git(w.remote, 'commit-tree', tree, '-p', 'main', '-p', sha, '-m', 'merged'));
  };
  const title = (text) => good(w.root('set', 'A', 'title', text, '--if-node', w.node('A').nodeRevision));
  note(w, 'A', 'one');
  const first = w.good().commit;
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  title('new');
  const second = w.good().commit;
  merge(first);
  merge(second);
  title('newer');
  assert.deepEqual([w.good().nodes.changed, JSON.parse(w.file('A')).title, notes(w)], [['A'], 'newer', '']);
});

test('a refused push: the version is known but not expected, and what is on our branch can still arrive', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  note(w, 'A', 'two');
  const hook = path.join(w.remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(w.publish().data.code, 'push-failed');
  fs.rmSync(hook);
  assert.deepEqual(memoryOf(w).files['nodes/a.json'].map(([, , out]) => (out ? 1 : 0)), [1, 0]);
  w.squash();
  assert.deepEqual([w.good().nodes.changed, notes(w)], [['A'], 'one\ntwo']);
});

test('a deletion of ours that was thrown away counts like any other version', (t) => {
  const w = makePublishWorld(t, ABC);
  good(w.root('move-to-issue', 'A', 'acme/api#1'));
  w.good();
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  w.good();
  again();
  w.squash();
  assert.match(w.publish().error, EARLIER);
  assert.equal(JSON.parse(w.file('A')).id, 'A');
});

test('a discarded field that Git merged beside the change of somebody else is not taken in unasked', (t) => {
  // Through the pull request that is still open, and through an older one after that change was taken in.
  for (const isOld of [false, true]) {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    const again = isOld ? abandon(w) : () => {};
    good(w.root('publish', '--discard', 'A', '--note', 'no'));
    if (isOld) w.good();
    w.editUp('A', { title: 'theirs' });
    if (isOld) assert.deepEqual(w.good().takenIn, ['A']); // only their field, which no version of ours had changed
    again();
    w.squash();
    const before = [notes(w), state(w)];
    const stopped = w.publish();
    assert.deepEqual([stopped.exit, stopped.data, notes(w), state(w)], [5, { code: 'publish-conflict', ids: ['A'] }, '', before[1]]);
    assert.match(stopped.error, /^main changed A in a field that an earlier version of ours had changed too, and that version was replaced or discarded\. .*\n {2}A notes: on main "one" \| live ""$/);
    w.good(['--take', isOld ? 'live=A' : 'base=A']);
    assert.deepEqual([JSON.parse(w.file('A')).title, notes(w)], isOld ? ['theirs', ''] : ['theirs', 'one']);
  }
});

test('the values in the question start shortly before their difference, on one line and without control characters', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', `${'same '.repeat(60)}ours`);
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'A', `${'same '.repeat(60)}\u001b[31mlive`);
  w.editUp('A', { title: 'theirs' });
  w.squash();
  const line = w.publish().error.split('\n').find((l) => l.startsWith('  A notes:'));
  assert.match(line, /^ {2}A notes: on main \.\.\.[same ]+ours" \| live \.\.\.[same ]+(\\u001b)?\[31mlive"$/);
});

const MEMORY = 'refs/plan/batch-memory/roadmap';
const refFile = (w, ref) => path.join(git(w.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), ref);
const LOSSES = {
  'the ref is gone': [/is missing/, (w) => git(w.repo, 'update-ref', '-d', MEMORY)],
  'the ref is empty, as after a power cut': [/is damaged/, (w) => fs.writeFileSync(refFile(w, MEMORY), '')],
  'the ref of the batch is empty too': [/is damaged/, (w) => { for (const ref of [MEMORY, ...refs(w)]) fs.writeFileSync(refFile(w, ref), ''); }, 0],
  'the content is gone': [/cannot be read/, (w) => { const id = git(w.repo, 'rev-parse', MEMORY); fs.rmSync(refFile(w, `objects/${id.slice(0, 2)}/${id.slice(2)}`), { force: true }); }],
  'the content is no memory': [/cannot be read/, (w) => { const file = path.join(w.path, 'blob'); fs.writeFileSync(file, '{"format":2}'); git(w.repo, 'update-ref', MEMORY, git(w.repo, 'hash-object', '-w', file)); }],
  'it is older than the newest batch': [/does not know the newest batch/, (w, first) => git(w.repo, 'update-ref', MEMORY, first)],
};
for (const [name, [reason, lose, versions = 2]] of Object.entries(LOSSES)) {
  test(`publish stops when its memory is lost, and root has it made again: ${name}`, (t) => {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    const first = git(w.repo, 'rev-parse', MEMORY);
    note(w, 'A', 'two');
    w.good(); // in the same pull request, so the batch before can still be found
    good(w.root('publish', '--discard', 'A', '--note', 'no'));
    lose(w, first);
    const before = state(w);
    for (const args of [[], ['--no-push']]) {
      const { error, data } = w.publish(args);
      assert.match(error, reason);
      assert.match(error, /nothing was changed\. "publish --rebuild-memory" makes it again/);
      assert.deepEqual([data.code, state(w)], ['memory-lost', before]);
    }
    assert.equal(w.good(['--rebuild-memory']).versions, versions);
    if (versions === 0) return; // nothing is left to make it of, and the command says so
    assert.deepEqual(memoryOf(w).files['nodes/a.json'].map((v) => v.slice(1)), [[['notes']], [['notes']]]);
    w.squash();
    assert.match(w.publish().error, EARLIER); // it is not expected any more, so publish asks
    assert.equal(notes(w), '');
    w.good(['--take', 'live=A']);
    w.good();
  });
}

test('--rebuild-memory keeps what a readable memory knows, and stands alone', (t) => {
  const w = makePublishWorld(t, ABC);
  assert.equal(w.good(['--rebuild-memory']).versions, 0);
  note(w, 'A', 'one');
  w.good();
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'B', 'x');
  w.good();
  assert.equal(w.good(['--rebuild-memory']).versions, 2);
  assert.deepEqual(['a', 'b'].map((x) => memoryOf(w).files[`nodes/${x}.json`].map((v) => v.slice(1))), [[[['notes']]], [[['notes']]]]); // none is expected
  for (const more of [['--no-push'], ['--take', 'live=A'], ['--discard', 'A', '--note', 'x']]) assert.equal(w.publish(['--rebuild-memory', ...more]).usage, true);
  assert.equal(w.good().commit, tip(w));
  w.squash();
  again();
  w.squash();
  assert.match(w.publish().error, EARLIER);
});
