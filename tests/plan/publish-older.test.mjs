// Ways in which something that was thrown away once came back into the live plan, or could have: older pull requests that are
// opened again, reverts, lines and files that Git puts together, killed publishers. All with real Git, and each ends in a
// question or leaves the live plan as it is.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { filesIn, git, good } from './live-helpers.mjs';
import { BRANCH, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 4) }, { id: 'B' }, { id: 'C' }];
const live = (w) => Object.fromEntries(Object.entries(filesIn(w.plan)).filter(([name]) => !name.includes('history')));

/** Close the open pull request and delete our branch, as a person on GitHub would. Returns what brings both back. */
function abandon(w) {
  const sha = tip(w);
  const { number } = w.gh().pulls.find((p) => p.state === 'open');
  const setState = (to) => w.setGh({ pulls: w.gh().pulls.map((p) => (p.number === number ? { ...p, state: to } : p)) });
  setState('closed');
  git(w.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  return () => { git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, sha); setState('open'); };
}
/** Publish, and answer whatever it asks with what is on main. */
const pass = (w) => { const r = w.publish(); if (!r.ok) w.answer('main'); };
/** Somebody moves a node to another file and gives it that ID. */
const rename = (w) => w.upstream((dir) => {
  const [from, to] = ['a', 'd'].map((x) => path.join(dir, 'nodes', `${x}.json`));
  const node = JSON.parse(fs.readFileSync(from, 'utf8'));
  fs.rmSync(from);
  fs.writeFileSync(to, `${JSON.stringify({ ...node, id: 'D' }, null, 2)}\n`);
});

/** Each starts with A: one in pull request 1. The IDs are what publish has to ask about at the end; none: it goes on. */
const WAYS = {
  // Pull request 1 is closed, its branch deleted, and somebody opens and merges it later.
  'two later batches have arrived': [['A'], (w, discard) => { const again = abandon(w); discard(); note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); again(); w.squash(); }],
  'the discard has arrived, and publish has seen that': [['A'], (w, discard) => { const again = abandon(w); note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); w.good(); again(); w.squash(); }],
  'the discard came only after the later batch': [['A'], (w, discard) => { const again = abandon(w); note(w, 'A', 'two'); w.good(); w.squash(); discard(); w.good(); w.squash(); again(); w.squash(); }],
  'the later batch was seen, and somebody changed the node back': [['A'], (w, discard) => { const again = abandon(w); discard(); note(w, 'A', 'two'); w.good(); w.squash(); w.good(); note(w, 'A', 'three'); discard(); w.editUp('A', { notes: '' }); again(); w.squash(); }],
  'publish ran in between, without the discard': [['A'], (w, discard) => { const again = abandon(w); discard(); for (const x of ['x', 'y']) { note(w, 'B', x); w.good(); } w.squash(); again(); w.squash(); }],
  'the discard was seen while a later batch arrived': [['A'], (w, discard) => { const again = abandon(w); note(w, 'A', 'two'); w.good(); discard(); w.squash(); w.good(); w.squash(); again(); w.squash(); }],
  'somebody reverted the target branch before': [['A'], (w, discard) => { const again = abandon(w); discard(); note(w, 'A', 'two'); w.good(); w.squash(); note(w, 'A', 'three'); discard(); w.editUp('A', { notes: '' }); again(); w.squash(); }],
  'the target branch was rewritten': [['A', 'B'], (w, discard) => { const again = abandon(w); discard(); note(w, 'B', 'x'); w.good(); w.squash(); w.good(); git(w.remote, 'update-ref', 'refs/heads/main', 'main~1'); again(); w.squash(); }],
  'the record of the batches is gone': [['A'], (w, discard) => { const again = abandon(w); discard(); note(w, 'B', 'x'); w.good(); for (const ref of refs(w)) git(w.repo, 'update-ref', '-d', ref); again(); w.squash(); }],
  'a publisher was killed after its push': [['A'], (w, discard) => { note(w, 'A', 'two'); w.killAt('pushed'); const again = abandon(w); discard(); note(w, 'B', 'x'); w.good(); w.squash(); again(); w.squash(); }],
  'their change was taken in before, and Git puts both together': [['A'], (w, discard) => { const again = abandon(w); discard(); w.good(); w.editUp('A', { title: 'theirs' }); pass(w); again(); w.squash(); }],
  'it was a deletion': [['A', 'B'], (w) => { good(w.root('move-to-issue', 'B', 'acme/api#1')); w.good(); const again = abandon(w); good(w.root('publish', '--discard', 'B', '--note', 'no')); note(w, 'A', 'two'); w.good(); again(); w.squash(); }],
  'Git moves our edit to a node that looks like the one that is gone': [['D'], (w, discard) => { const again = abandon(w); discard(); good(w.root('move-to-issue', 'A', 'acme/api#1')); good(w.root('add', 'D', '--title', 'D', ...['one', 'two', 'three', 'four'].flatMap((x) => ['--accept', x]))); rename(w); pass(w); again(); w.squash(); }],
  // A revert.
  'an older batch came back by hand': [['A'], (w) => { const one = w.file('A'); note(w, 'A', 'two'); w.good(); w.squash(); w.good(); w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), one)); }],
  'an older batch came back by hand, and the branch had been kept': [['A'], (w) => { const one = w.file('A'); w.squash({ keepBranch: true }); w.good(); note(w, 'A', 'two'); w.good(); w.squash(); w.good(); w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), one)); }],
  'our merged batch was reverted before the next publish': [['A'], (w) => { const before = git(w.remote, 'show', 'main:docs/roadmap/nodes/a.json'); w.squash(); w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), `${before}\n`)); }],
  'the later of two batches was reverted before the next publish': [['A'], (w) => { const one = w.file('A'); note(w, 'A', 'two'); w.good(); w.squash(); w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'a.json'), one)); note(w, 'A', 'three'); }],
  'an older batch of the same branch is merged after a later publish': [['A'], (w, discard) => { discard(); const first = tip(w); note(w, 'B', 'x'); w.good(); w.squash({ keepBranch: true }); w.good(); const tree = git(w.remote, 'merge-tree', '--write-tree', 'main', first); git(w.remote, 'update-ref', 'refs/heads/main', git(w.remote, 'commit-tree', tree, '-p', 'main', '-m', 'late')); }],
  // Pull request 1 is still open.
  'the first arrival after a discard': [[], (w, discard) => { discard(); w.squash(); }],
  'closed, discarded, opened again and merged, all before the next publish': [[], (w, discard) => { const again = abandon(w); discard(); again(); w.squash(); }],
  'Git merges the discarded field beside the change of somebody else': [['A'], (w, discard) => { discard(); w.editUp('A', { title: 'theirs' }); w.squash(); }],
  'somebody moved the node to another file, and Git takes our edit along': [['A', 'D'], (w, discard) => { discard(); rename(w); w.squash(); }],
  'somebody went on from our edit by hand': [['A'], (w, discard) => { discard(); w.editUp('A', { notes: 'one, and theirs', title: 'x' }); }],
  'Git puts the lines of a list together': [['A'], (w, discard) => {
    discard();
    good(w.root('set', 'A', '--accept', 'ours'));
    w.good();
    discard();
    w.upstream((dir) => { const file = path.join(dir, 'nodes', 'a.json'); const node = JSON.parse(fs.readFileSync(file, 'utf8')); node.acceptance[0].text = 'theirs first'; fs.writeFileSync(file, `${JSON.stringify(node, null, 2)}\n`); });
    w.squash();
  }],
};
for (const [name, [ids, way]] of Object.entries(WAYS)) {
  test(`nothing comes back into the live plan unasked: ${name}`, (t) => {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    way(w, () => good(w.root('publish', '--discard', 'A', '--note', 'no')));
    const before = live(w);
    if (ids.length === 0) w.good();
    else {
      w.asks(...ids);
      assert.deepEqual(w.answer('live').takenIn, []);
    }
    assert.deepEqual(live(w), before);
    assert.deepEqual(w.at(w.repo, tip(w)), w.onDisk()); // and the next batch says so
  });
}

test('a discarded batch stays known while GitHub can restore its deleted branch', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'discard this');
  const { commit } = w.good();
  const reopen = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  assert.equal(w.good().commit, null);
  assert.deepEqual(refs(w).map((ref) => git(w.repo, 'rev-parse', ref)), [commit]);

  reopen();
  const updated = w.good();
  assert.equal(updated.pushed, true);
  assert.equal(git(w.remote, 'rev-parse', `${updated.commit}^2`), commit);
  assert.deepEqual(w.at(w.remote, tip(w)), w.onDisk());
});

test('an older pull request that is only opened again stops publish: its commit is not known any more', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const again = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  note(w, 'B', 'x');
  w.good();
  w.squash();
  again();
  const before = state(w);
  assert.match(w.publish().error, /a pull request of an older batch was opened again\. Nothing was published\. .*When nobody needs them, delete the branch: git push origin :plan\/roadmap-batch$/);
  assert.deepEqual(state(w), before);
  w.squash();
  w.asks('A');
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
  assert.deepEqual([w.good().nodes.changed, JSON.parse(w.file('A')).title, JSON.parse(w.file('A')).notes], [['A'], 'newer', '']);
});

test('a batch branch that is merged and kept does not stop publish, however often a publisher died before its push', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  const { commit } = w.good();
  const tree = git(w.remote, 'merge-tree', '--write-tree', 'main', commit);
  git(w.remote, 'update-ref', 'refs/heads/main', git(w.remote, 'commit-tree', tree, '-p', 'main', '-p', commit, '-m', 'merge'));
  w.setGh({ pulls: w.gh().pulls.map((p) => ({ ...p, state: 'merged' })) });
  for (const text of ['two', 'three']) {
    note(w, 'A', text);
    w.killAt('moved');
    w.upstream((dir) => fs.writeFileSync(path.join(dir, 'README.md'), `${text}\n`)); // so HEAD moves each time
  }
  const r = w.good();
  assert.deepEqual([r.nodes.changed, r.commit], [['A'], tip(w)]);
});

test('a refused push: what is on our branch can still arrive without a question', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  note(w, 'A', 'two');
  const hook = path.join(w.remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(w.publish().data.code, 'push-failed');
  fs.rmSync(hook);
  w.squash();
  assert.deepEqual([w.good().nodes.changed, JSON.parse(w.file('A')).notes], [['A'], 'one\ntwo']);
});
