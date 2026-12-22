// How publish brings together the live plan, the target branch and our own earlier batches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decide } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { git, good } from './live-helpers.mjs';
import { makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];

test('a file is taken from the side that changed; our own batch coming back is no conflict', () => {
  const m = (o) => new Map(Object.entries(o).filter(([, v]) => v));
  const cases = [
    // old, live, base, batch -> merged, kind
    [['1', '1', '1'], '1'], [['1', '2', '1'], '2'], [['1', '1', '3'], '3', 'taken'], [['1', '2', '2'], '2'], [['1', '2', '3'], undefined, 'conflict'],
    [['1', '3', '2', '2'], '3'], [['1', '2', '2', '2'], '2'], [['1', '1', '2', '2'], '1'], // live went back after the batch
    [[null, '1', null], '1'], [[null, null, '1'], '1', 'taken'], [['1', null, '1'], null], [['1', '1', null], null, 'taken'], [['1', null, '2'], undefined, 'conflict'], [['1', '2', null], undefined, 'conflict'], [[null, '1', '2'], undefined, 'conflict'],
  ];
  for (const [[o, l, b, k], want, kind] of cases) {
    const r = decide({ old: m({ f: o }), live: m({ f: l }), base: m({ f: b }), batches: k ? [{ changed: m({ f: k }), since: new Map() }] : [] });
    const text = JSON.stringify([o, l, b, k]);
    assert.deepEqual([r.conflicts.length, r.takenIn.length], [kind === 'conflict' ? 1 : 0, kind === 'taken' ? 1 : 0], text);
    if (kind !== 'conflict') assert.equal(r.merged.get('f') ?? null, want, text);
  }
  for (const [side, want] of [['live', '2'], ['base', '3']]) assert.equal(decide({ old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '3' }), take: new Map([['f', side]]) }).merged.get('f'), want);
});

test('what the target branch went through decides whose content is the newer one', () => {
  const side = (v) => new Map(v ? [['f', v]] : []);
  const cases = [
    // old, live, contents on the target branch, batches -> merged
    ['0', '1', ['1', '0'], ['1'], '0'], // ours was merged and reverted, and nobody went on from it
    ['0', '2', ['1', '0'], ['1'], 'conflict'], // the same, but the live plan went on
    ['0', '2', ['1', '2'], ['1', '2'], '2'], ['0', '3', ['1', '2'], ['1', '2'], '3'], ['0', '0', ['1', '2'], ['1', '2'], '0'], // all ours, one after the other
    ['0', '2', ['2', '1'], ['1', '2'], 'conflict'], ['0', '3', ['2', '1'], ['1', '2'], 'conflict'], // back to an earlier batch: not ours
    ['0', '1', ['1', null], ['1'], null], ['1', null, [null], [null], null], ['1', null, [null, '1'], [null], '1'], // deletions
    ['0', '1', ['5', '0'], [], 'conflict'], ['0', '0', ['5', '0'], [], '0'],
    ['0', '1', ['1', '0', '2', '5'], ['2'], 'conflict'], ['0', '1', ['2', '1', '5'], ['2'], '5'], // ours came after the content of the live plan, or before it
    ['0', '0', ['1', '5'], ['1'], 'conflict'], // ours was discarded here, merged there, and changed there by somebody
  ];
  for (const [o, l, values, ours, want] of cases) {
    const r = decide({ old: side(o), live: side(l), base: side(values.at(-1)), mainline: new Map([['f', values.map((v) => v ?? undefined)]]), batches: ours.map((v) => ({ changed: new Map([['f', v ?? undefined]]), since: new Map() })) });
    assert.equal(r.conflicts.length ? 'conflict' : r.merged.get('f') ?? null, want, JSON.stringify([o, l, values, ours]));
  }
});

test('S3.5 after a squash merge nothing is unpublished and nothing conflicts, also with a newer batch', (t) => {
  for (const keepBranch of [false, true]) {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    w.squash({ keepBranch });
    git(w.repo, 'fetch', '-q', w.remote, '+main:refs/remotes/origin/main');
    assert.equal(w.good(['--no-push']).base, git(w.liveDir, 'rev-parse', 'HEAD')); // takes nothing in, and must not forget where the branch ends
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
    // The batches of a deleted branch are kept until the end of a branch is seen again.
    note(w, 'C', 'five');
    w.good();
    w.good();
    assert.equal(refs(w).length, 1);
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

/** Files of nodes as they are on the target branch now, to put them back later. */
const keep = (w, ...ids) => ids.map((id) => [`${id.toLowerCase()}.json`, git(w.remote, 'show', `main:docs/roadmap/nodes/${id.toLowerCase()}.json`)]);
const putBack = (w, files) => w.upstream((dir) => { for (const [name, text] of files) fs.writeFileSync(path.join(dir, 'nodes', name), `${text}\n`); }, 'revert');
const remove = (w, id) => w.upstream((dir) => fs.rmSync(path.join(dir, 'nodes', `${id.toLowerCase()}.json`)), 'delete');
const inBatch = (w, id) => Object.hasOwn(w.at(w.repo, tip(w)), `nodes/${id.toLowerCase()}.json`);

test('a revert and a deletion on the target branch stay, while a pull request of ours is open', (t) => {
  const w = makePublishWorld(t, ABC);
  const before = keep(w, 'B');
  note(w, 'A', 'ours');
  w.good(); // this batch holds B as it was, but did not change it
  w.upstream((dir) => {
    fs.writeFileSync(path.join(dir, 'nodes', 'b.json'), before[0][1].replace('"title": "B"', '"title": "new"'));
    fs.writeFileSync(path.join(dir, 'nodes', 'd.json'), before[0][1].replace('"id": "B"', '"id": "D"').replace('"title": "B"', '"title": "D"'));
  });
  assert.deepEqual(w.good().takenIn, ['B', 'D']);
  putBack(w, before);
  remove(w, 'D');
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes, JSON.parse(w.file('B')).title], [['B', 'D'], { changed: ['A'], added: [], removed: [] }, 'B']);
  assert.deepEqual([w.gh().pulls.length, inBatch(w, 'D'), w.at(w.repo, tip(w))], [1, false, w.onDisk()]);
});

test('a revert and a deletion on the target branch stay, after a squash merge that kept our branch', (t) => {
  const w = makePublishWorld(t, ABC);
  const before = keep(w, 'A');
  note(w, 'A', 'ours');
  good(w.root('add', 'D', '--title', 'D'));
  w.good();
  w.squash({ keepBranch: true });
  assert.equal(w.good().commit, null);
  assert.deepEqual(refs(w), []);
  putBack(w, before);
  remove(w, 'D');
  note(w, 'B', 'something else');
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes, JSON.parse(w.file('A')).notes], [['A', 'D'], { changed: ['B'], added: [], removed: [] }, '']);
  assert.deepEqual([inBatch(w, 'D'), w.at(w.repo, tip(w))], [false, w.onDisk()]);

  // Reverted, and then set again by somebody: that is taken in as well.
  w.editUp('A', { notes: 'ours' });
  assert.deepEqual([w.good().takenIn, JSON.parse(w.file('A')).notes], [['A'], 'ours']);
});

test('merged and reverted before the next publish: the revert is taken in, or root decides if the live plan went on', (t) => {
  for (const keepBranch of [false, true]) {
    const w = makePublishWorld(t, ABC);
    const before = keep(w, 'A', 'B');
    note(w, 'A', 'ours');
    note(w, 'B', 'ours');
    w.good();
    w.squash({ keepBranch });
    putBack(w, before);
    note(w, 'B', 'and more');
    assert.deepEqual(w.publish().data, { code: 'publish-conflict', ids: ['B'] });
    const r = w.good(['--take', 'live=B']);
    assert.deepEqual([r.takenIn, r.nodes.changed, JSON.parse(w.file('A')).notes, JSON.parse(w.file('B')).notes], [['A'], ['B'], '', 'ours\nand more']);
  }
});

test('--take needs the exact ID', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'mine');
  w.editUp('A', { title: 'theirs' });
  const before = state(w);
  for (const id of ['a', 'Z']) assert.match(w.publish(['--take', `base=${id}`]).error, /names no node .*written exactly/);
  assert.deepEqual(state(w), before);
  w.good(['--take', 'base=A']);
});

test('--no-push takes nothing in, so a later revert on the target branch stays', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.squash({ keepBranch: true });
  const merged = keep(w, 'A');
  w.editUp('A', { title: 'theirs' });
  git(w.repo, 'fetch', '-q', w.remote, '+main:refs/remotes/origin/main');
  const head = git(w.liveDir, 'rev-parse', 'HEAD');
  assert.deepEqual(w.good(['--no-push']).takenIn, []);
  assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), head);
  putBack(w, merged);
  assert.equal(w.good().commit, null);
  assert.equal(JSON.parse(w.file('A')).title, 'A');
  assert.doesNotMatch(git(w.remote, 'show', 'main:docs/roadmap/nodes/a.json'), /theirs/);
});

test('a discarded edit that was merged and then changed by somebody is a conflict', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'too early');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'wrong node'));
  w.squash();
  w.editUp('A', { title: 'theirs' });
  const stopped = w.publish();
  assert.deepEqual([stopped.exit, stopped.data], [5, { code: 'publish-conflict', ids: ['A'] }]);
  assert.deepEqual([JSON.parse(w.file('A')).notes, JSON.parse(w.file('A')).title], ['', 'A']);
  assert.deepEqual(w.good(['--take', 'live=A']).nodes.changed, ['A']);
});

test('a pull request merged between the comparison and the push still counts as ours the next time', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'wrong node'));
  note(w, 'B', 'more');
  w.good([], { onStep: (name) => { if (name === 'plan released') w.squash(); } });
  assert.deepEqual(w.good().nodes.changed, ['A', 'B']);
  assert.equal(JSON.parse(w.file('A')).notes, '');
});
