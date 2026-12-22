// How publish brings together the live plan, the target branch and our own earlier batches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { arrivable, decide, differing, stillNeeded } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { filesAlong, filesAt, isAncestor, readBatches } from '../../plugins/imperium-tools/tools/plan/plan-git.mjs';
import { git, good } from './live-helpers.mjs';
import { BRANCH, gitCount, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items, LONG } from './shared-helpers.mjs';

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
  assert.equal(decide({ old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '1' }), take: new Map([['f', 'base']]) }).merged.get('f'), '2'); // no conflict, so nothing to take; that is what --discard is for
  for (const [side, want] of [['live', '2'], ['base', '3']]) assert.equal(decide({ old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '3' }), take: new Map([['f', side]]) }).merged.get('f'), want);
});

test('what the target branch went through decides whose content is the newer one', () => {
  const side = (v) => new Map(v ? [['f', v]] : []);
  const cases = [
    // old, live, contents on the target branch, batches -> merged
    ['0', '1', ['1', '0'], ['1'], '0'], // ours was merged and reverted, and nobody went on from it
    ['0', '2', ['1', '0'], ['1'], 'conflict'], // the same, but the live plan went on
    ['0', '2', ['1', '2'], ['1', '2'], '2'], ['0', '3', ['1', '2'], ['1', '2'], '3'], ['0', '0', ['1', '2'], ['1', '2'], '0'], // all ours, one after the other
    ['0', '3', ['1', '2'], ['1', '2', '1'], '3'], // a content that two batches have
    ['0', '2', ['2', '1'], ['1', '2'], 'conflict'], ['0', '3', ['2', '1'], ['1', '2'], 'conflict'], // back to an earlier batch: not ours
    ['0', '1', ['1', null], ['1'], null], ['1', null, [null], [null], null], ['1', null, [null, '1'], [null], '1'], // deletions
    ['0', '1', ['5', '0'], [], 'conflict'], ['0', '0', ['5', '0'], [], '0'],
    ['0', '1', ['1', '2', '1', '5'], ['2'], '5'], // the target branch came back to the content of the live plan and went on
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

const f = (v) => new Map([['f', v]]);
/** A batch that made the file `value`; before `old` the target branch gave it the contents `before`; null: nobody can tell. */
const batch = (value, before = []) => ({ changed: f(value), since: before && (before.length ? f(before) : new Map()) });

test('what has arrived before is no work of ours that comes back', () => {
  const sides = (o, l, b) => ({ old: f(o), live: f(l), base: f(b), mainline: f([b]) });
  const result = (r) => (r.conflicts.length ? 'conflict' : r.merged.get('f'));
  // Batch 2 arrived, so batch 1 cannot any more: who puts 1 there now has decided that.
  assert.equal(result(decide({ ...sides('2', '2', '1'), batches: [batch('1', ['2']), batch('2', ['2'])] })), '1');
  assert.equal(result(decide({ ...sides('2', '3', '1'), batches: [batch('1', ['2']), batch('2', ['2'])] })), 'conflict');
  // Batch 1 arrived, and batch 2 still can.
  assert.equal(result(decide({ ...sides('1', '3', '2'), batches: [batch('1', ['1']), batch('2', ['1'])] })), '3');
  // Nobody can tell whether it had arrived.
  assert.equal(result(decide({ ...sides('0', '0', '1'), batches: [batch('1', null)] })), 'conflict');
});

test('after a rewrite of the target branch root decides wherever contents may have come and gone', () => {
  const cases = [
    // old, live, base, what the new line shows, batches -> merged
    ['0', '1', '0', [], [], '1'], ['1', '1', '0', ['0'], [], '0'], ['0', '0', '0', [], ['1'], '0'], ['0', '1', '1', ['1'], ['1'], '1'],
    ['0', '1', '0', [], ['1'], 'conflict'], ['0', '0', '1', ['1'], ['1'], 'conflict'], ['0', '0', '5', ['5'], ['1'], 'conflict'],
    ['0', '1', '0', ['1', '0'], [], 'conflict'], ['0', '1', '5', ['5'], [], 'conflict'],
  ];
  for (const [o, l, b, line, ours, want] of cases) {
    const r = decide({ old: f(o), live: f(l), base: f(b), mainline: line.length ? f(line) : new Map(), batches: ours.map((v) => batch(v)), isRewritten: true });
    assert.equal(r.conflicts.length ? 'conflict' : r.merged.get('f'), want, JSON.stringify([o, l, b, line, ours]));
  }
  // Batch 1 had arrived before the rewrite. As the last one it can arrive again, but not once a later one took its place.
  const again = (batches) => decide({ old: f('0'), live: f('0'), base: f('1'), mainline: f(['1']), batches, isRewritten: true }).conflicts;
  assert.deepEqual([again([batch('1', ['1', '0'])]), again([batch('1', ['1', '0']), { changed: new Map([['g', '1']]), since: new Map() }])], [['f'], []]);
  const r = { old: f('0'), live: f('1'), base: f('0'), batches: [batch('1')], isRewritten: true };
  assert.deepEqual(['live', 'base'].map((side) => decide({ ...r, take: f(side) }).merged.get('f')), ['1', '0']);
});

test('all that was pushed may have arrived, also what came after an older end of our branch', () => {
  const may = (tip, begun) => arrivable({ batches: ['a', 'b', 'c'], tip, isBegun: (b) => begun.includes(b) }).join('');
  assert.deepEqual([may(null, 'abc'), may(null, 'ac'), may(null, ''), may('b', 'abc'), may('b', 'ac'), may('a', 'abc'), may('c', '')], ['abc', 'ac', '', 'abc', 'abc', 'abc', 'c']);
});

test('a batch is forgotten only when nothing depends on it, and the last one never', () => {
  const two = (a, b) => ({ changed: new Map([['f', a], ['g', b]]), since: new Map() });
  const cases = [
    [[], new Map(), []], [[batch('1')], f(['1']), [0]], [[batch('1'), batch('2')], new Map(), [0, 1]],
    [[batch('1'), batch('2')], f(['1']), [1]], [[batch('1'), batch('2')], f(['2']), [1]], [[batch('1', ['1']), batch('2')], new Map(), [1]],
    // Batch 0 still claims g, and only batch 1 shows that its f is settled.
    [[two('1', '1'), { changed: new Map([['f', '2'], ['h', '2']]), since: new Map() }, batch('3')], new Map([['f', ['2']], ['h', ['2']]]), [0, 1, 2]],
    [[two('1', '1'), batch('2'), batch('3')], f(['2']), [0, 1, 2]], [[two('1', '1'), batch('2'), batch('3')], f(['1', '2']), [0, 2]],
    [[two('1', '1'), batch('2'), batch('3')], new Map([['f', ['2']], ['g', ['1']]]), [2]], [[batch('1', null), batch('2')], f(['1']), [0, 1]],
  ];
  for (const [i, [batches, mainline, want]] of cases.entries()) assert.deepEqual(stillNeeded({ batches, mainline }), want, `case ${i}`);
  // The end of our branch stays although nothing depends on it.
  assert.deepEqual([-1, 0, 1].map((tip) => stillNeeded({ batches: [batch('1', ['1']), batch('2', ['2']), batch('3')], tip }).join('')), ['2', '02', '12']);
  // What a rewritten branch shows is no proof that something arrived; what arrived before is.
  assert.deepEqual([false, true].map((isRewritten) => stillNeeded({ batches: [batch('1'), batch('2')], mainline: f(['1']), isRewritten }).join('')), ['1', '01']);
  assert.deepEqual(stillNeeded({ batches: [batch('1', ['1']), batch('2')], isRewritten: true }), [1]);
  assert.deepEqual(stillNeeded({ batches: [], isRewritten: true }), []);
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
  assert.match(stopped.error, /^changed both in the live plan and on main: A\./);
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

test('one publish for each pull request: batches and Git processes stay few, however often', (t) => {
  const w = makePublishWorld(t, ABC);
  const allRefs = () => git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/plan/').split('\n').filter(Boolean).length;
  const seen = [];
  for (let i = 0; i < (LONG ? 50 : 7); i += 1) {
    note(w, 'ABC'[i % 3], `round ${i}`);
    if (i % 5 === 1) good(w.root('publish', '--discard', 'ABC'[i % 3], '--note', 'not now'));
    if (i % 5 === 1) note(w, 'ABC'[(i + 1) % 3], `instead ${i}`);
    const before = gitCount();
    w.good();
    seen.push([gitCount() - before, allRefs()]);
    w.squash(); // and GitHub deletes the branch
  }
  const [first, ...later] = [seen.slice(1, 4), seen.slice(4)].map((part) => part.reduce((max, x) => max.map((m, i) => Math.max(m, x[i])), [0, 0]));
  assert.deepEqual(later[0].map((x, i) => x <= first[i]), [true, true], `most of rounds 2 to 4: ${first}, later: ${later[0]} (Git processes, refs)`);
  assert.ok(first[0] <= 40 && first[1] <= 6, `${first}`);
});

test('a rewritten target branch: what our batches touched is for root to decide, the rest is taken in', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.squash({ keepBranch: true });
  w.editUp('B', { title: 'theirs' });
  w.good();
  note(w, 'A', 'more');
  git(w.remote, 'update-ref', 'refs/heads/main', 'main~2'); // our merge and their change are gone
  const stopped = w.publish();
  assert.deepEqual([stopped.exit, stopped.data], [5, { code: 'publish-conflict', ids: ['A'] }]);
  assert.match(stopped.error, /^main was rewritten \(a forced push\).*: A\. .*Nothing was changed.*Look at each node by itself.*--take live=/);
  assert.doesNotMatch(stopped.error, /changed both|shallow/);
  const r = w.good(['--take', 'base=A']);
  assert.deepEqual([r.takenIn, r.commit, JSON.parse(w.file('A')).notes, JSON.parse(w.file('B')).title], [['A', 'B'], null, '', 'B']);
  assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), git(w.remote, 'rev-parse', 'main'));
  note(w, 'C', 'on');
  assert.deepEqual(w.good().nodes.changed, ['C']);
});

test('a live edit back to an older content is not lost when the target branch is rewritten', (t) => {
  const w = makePublishWorld(t, ABC);
  const before = keep(w, 'A');
  w.editUp('A', { title: 'first' });
  w.good();
  good(w.root('set', 'A', 'title', 'A', '--if-node', w.node('A').nodeRevision));
  git(w.remote, 'update-ref', 'refs/heads/main', 'main~1');
  w.editUp('A', { title: 'second' });
  putBack(w, before);
  w.editUp('A', { title: 'third' });
  assert.deepEqual(w.publish().data, { code: 'publish-conflict', ids: ['A'] });
  assert.equal(JSON.parse(w.file('A')).title, 'A');
});

test('a shallow clone is told apart from a rewritten branch, and its whole history settles the question', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.squash({ keepBranch: true });
  w.editUp('B', { title: 'one' });
  w.editUp('B', { title: 'two' });
  note(w, 'A', 'more');
  git(w.repo, 'fetch', '-q', '--depth', '1', w.remote, '+main:refs/remotes/origin/main');
  const stopped = w.publish();
  assert.deepEqual([stopped.exit, stopped.data], [5, { code: 'publish-conflict', ids: ['A'] }]);
  assert.match(stopped.error, /^this clone is shallow.*: A\. Nothing was changed\. Run "git fetch --unshallow origin"/);
  assert.doesNotMatch(stopped.error, /was rewritten|changed both/);
  git(w.repo, 'fetch', '-q', '--unshallow', w.remote);
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes.changed, JSON.parse(w.file('A')).notes], [['B'], ['A'], 'ours\nmore']);
});

/** Close the open pull request and delete our branch, as a person on GitHub would. Returns what brings both back. */
function abandon(w) {
  const sha = tip(w);
  const { number } = w.gh().pulls.find((p) => p.state === 'open');
  const setState = (state) => w.setGh({ pulls: w.gh().pulls.map((p) => (p.number === number ? { ...p, state } : p)) });
  setState('closed');
  git(w.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  return () => { git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, sha); setState('open'); };
}

test('an older pull request is opened again and merged: a discarded edit stays discarded', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const reopen = abandon(w);
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  for (const text of ['x', 'y']) { note(w, 'B', text); w.good(); }
  w.squash();
  reopen();
  w.squash();
  assert.deepEqual([w.good().nodes.changed, JSON.parse(w.file('A')).notes], [['A'], '']);
});

test('an older pull request is opened again after a later one was merged: a discarded edit stays discarded', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const reopen = abandon(w);
  note(w, 'A', 'two');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'no'));
  w.squash();
  reopen();
  assert.deepEqual([w.good().nodes.changed, JSON.parse(w.file('A')).notes], [['A'], '']);
});

test('a pull request that stays open: more batches are kept, but not more Git processes started, until it is merged', (t) => {
  const w = makePublishWorld(t, ABC);
  const rounds = [];
  let lockedAt;
  const onStep = (name) => { if (name === 'plan locked') lockedAt = performance.now(); if (name === 'plan released') rounds.at(-1).ms = performance.now() - lockedAt; };
  for (let i = 0; i < (LONG ? 30 : 6); i += 1) {
    note(w, 'A', `round ${i}`);
    w.editUp('B', { title: `theirs ${i}` }); // the target branch moves, so there is something to compare every time
    rounds.push({});
    const before = gitCount();
    w.good([], { onStep });
    Object.assign(rounds.at(-1), { processes: gitCount() - before, batches: refs(w).length });
  }
  t.diagnostic(`batches, Git processes, ms under the plan lock: ${rounds.map((r) => `${r.batches}/${r.processes}/${Math.round(r.ms)}`).join(' ')}`);
  assert.equal(w.gh().pulls.length, 1);
  assert.equal(rounds.at(-1).batches, rounds.length - 1); // and the oldest one, which has a ref of its own
  assert.ok(rounds.at(-1).processes <= Math.max(...rounds.slice(1, 4).map((r) => r.processes)), 'as many Git processes as at the start');
  w.squash();
  w.good();
  note(w, 'C', 'after the merge');
  w.good();
  assert.ok(refs(w).length <= 2, `${refs(w).length} batches are left`);
});

test('the end of our branch stays known, also when all of it has arrived and a later batch exists', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  w.good();
  const reopen = abandon(w);
  note(w, 'B', 'x');
  w.good(); // brings the edit of A as well
  w.squash();
  reopen();
  note(w, 'C', 'more');
  const hook = path.join(w.remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(w.publish().data.code, 'push-failed');
  fs.rmSync(hook);
  assert.deepEqual(w.good().nodes.changed, ['C']);
});

test('all batches are read together as one by one', (t) => {
  const w = makePublishWorld(t, ABC);
  const live = { worktree: w.up.split(path.sep).join('/'), plan: path.join(w.up, 'docs', 'roadmap').split(path.sep).join('/') };
  const write = (name, text) => (dir) => fs.writeFileSync(path.join(dir, name), text);
  const head = () => git(w.up, 'rev-parse', 'HEAD');
  const batches = [];
  /** A commit beside the target branch, as publish makes them: on the present one, and on the batch before. */
  const makeBatch = (change) => {
    const base = head();
    change(path.join(w.up, 'docs', 'roadmap'));
    git(w.up, 'add', '-A');
    const last = batches.length ? ['-p', batches.at(-1)] : [];
    batches.push(git(w.up, 'commit-tree', git(w.up, 'write-tree'), '-p', base, ...last, '-m', 'batch'));
    git(w.up, 'reset', '-q', '--hard', base);
  };
  makeBatch(write('nodes/a.json', '1'));
  w.upstream(write('nodes/b.json', '2'));
  makeBatch(write('nodes/b.json', '3'));
  w.upstream(write('../../elsewhere.txt', 'no plan file')); // a batch stands on a commit that changed nothing in the plan
  makeBatch(write('README.md', 'no plan file either'));
  makeBatch((dir) => fs.rmSync(path.join(dir, 'nodes', 'c.json')));
  git(w.up, 'merge', '-q', '--no-ff', '-m', 'merged', '-X', 'theirs', batches[1]);
  makeBatch(write('nodes/a.json', '4'));
  w.upstream(write('nodes/b.json', '5'));
  const before = head();
  git(w.up, 'reset', '-q', '--hard', 'HEAD~1');
  w.upstream(write('nodes/a.json', '6')); // a line that is given up again
  makeBatch(write('nodes/a.json', '7'));
  git(w.up, 'reset', '-q', '--hard', before);
  makeBatch(write('plan.json', '8'));
  w.upstream(write('nodes/a.json', '9'));

  const slow = batches.map((sha, i) => {
    const [files, parent] = [filesAt(live, sha).value, filesAt(live, `${sha}^1`).value];
    return { changed: new Map(differing(parent, files).map((name) => [name, files.get(name)])), since: i !== 2 && isAncestor(live, `${sha}^1`, head()) ? filesAlong(live, `${sha}^1`, head()).value : null };
  });
  const isUnclear = (sha) => sha === batches[2];
  const now = head();
  const started = gitCount();
  const together = readBatches(live, batches, now, isUnclear).value;
  assert.equal(gitCount() - started, 5); // two for the batches, two for the line of the target branch, one for the batch beside it
  assert.deepEqual(together, slow);
  assert.deepEqual(slow.map((b) => b.since === null), batches.map((_, i) => i === 2 || i === 5));
  assert.deepEqual([slow[2].changed.size, slow[3].changed.get('nodes/c.json')], [0, undefined]);
  // Also when the oldest one does not stand on the line of the target branch.
  const order = [5, 1, 0, 4, 3, 6];
  assert.deepEqual(readBatches(live, order.map((i) => batches[i]), head(), isUnclear).value, order.map((i) => slow[i]));
  assert.deepEqual(readBatches(live, [], head(), isUnclear).value, []);
});
