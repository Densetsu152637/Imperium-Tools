// A content of ours that was replaced or thrown away never comes back by itself, also not with an older pull request that
// somebody opens again. All with real Git.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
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

test('a commit on our branch that is no batch stops publish, and the message knows both reasons', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, git(w.remote, 'commit-tree', `${BRANCH}^{tree}`, '-p', BRANCH, '-m', 'by hand'));
  const { error } = w.publish();
  assert.match(error, /Either somebody else pushed to the branch, or a pull request of an older batch was reopened\. Nothing was published/);
});

test('the memory of release 0.2.0 is taken over: its batches are known, and its refs go away', (t) => {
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
  w.good(['--no-push']); // needs no memory, and must not take away what it is made of
  assert.ok(refs(w).includes('refs/plan/batches/roadmap/2'));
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
  note(w, 'A', 'three');
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), one)); // somebody goes back to the first batch
  assert.match(w.publish().error, EARLIER);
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
  assert.deepEqual(memoryOf(w).files['nodes/a.json'].map(([, isOut]) => isOut), [1, 0]);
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

test('a memory that cannot be read stops publish and names the ref', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  for (const text of ['{"format":2}', 'no JSON']) {
    const file = path.join(w.path, 'blob');
    fs.writeFileSync(file, text);
    git(w.repo, 'update-ref', 'refs/plan/batch-memory/roadmap', git(w.repo, 'hash-object', '-w', file));
    const before = state(w);
    assert.match(w.publish().error, /^refs\/plan\/batch-memory\/roadmap, which holds what publish remembers .* cannot be read, so nothing was published/);
    assert.deepEqual(state(w), before);
  }
});
