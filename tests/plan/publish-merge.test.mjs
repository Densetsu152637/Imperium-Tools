// How publish brings together the live plan, the target branch and our own earlier batches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addVersion, changedFields, decide, expect, REASON, remember, versionsOf } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { git, good } from './live-helpers.mjs';
import { gitCount, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items, LONG } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];

const { both, earlier, field, unclear } = REASON;
const f = (v) => new Map([['f', v]]);
/** Contents of one field, or of two as 't/n'. */
const read = (v) => (v === undefined ? null : v.includes('/') ? { id: 'f', t: v.split('/')[0], n: v.split('/')[1] } : { id: 'f', t: v });
/** What we ever pushed of the file f: '1 2' is at the end of our branch and still expected, '(1)' is not. '1:n' changed n; without, t. */
const oursOf = (text) => f(text.split(' ').filter(Boolean).map((x) => {
  const [value, names = value === '-' ? 'id' : 't'] = x.replace(/[()]/g, '').split(':');
  return { content: value === '-' ? undefined : value, fields: names.split('+'), out: x.startsWith('(') ? null : names.split('+') };
}));
const reasonOf = (r) => r.conflicts.get('f')?.reason;

test('a file is taken from the side that changed; our own batch coming back is no conflict', () => {
  const m = (o) => new Map(Object.entries(o).filter(([, v]) => v));
  const cases = [
    // old, live, base, batch -> merged, kind
    [['1', '1', '1'], '1'], [['1', '2', '1'], '2'], [['1', '1', '3'], '3', 'taken'], [['1', '2', '2'], '2'], [['1', '2', '3'], undefined, 'conflict'],
    [['1', '3', '2', '2'], '3'], [['1', '2', '2', '2'], '2'], [['1', '1', '2', '2'], '1'], // live went back after the batch
    [[null, '1', null], '1'], [[null, null, '1'], '1', 'taken'], [['1', null, '1'], null], [['1', '1', null], null, 'taken'], [['1', null, '2'], undefined, 'conflict'], [['1', '2', null], undefined, 'conflict'], [[null, '1', '2'], undefined, 'conflict'],
  ];
  for (const [[o, l, b, k], want, kind] of cases) {
    const r = decide({ read, old: m({ f: o }), live: m({ f: l }), base: m({ f: b }), ours: oursOf(k ?? '') });
    const text = JSON.stringify([o, l, b, k]);
    assert.deepEqual([r.conflicts.size, r.takenIn.length], [kind === 'conflict' ? 1 : 0, kind === 'taken' ? 1 : 0], text);
    if (kind !== 'conflict') assert.equal(r.merged.get('f') ?? null, want, text);
  }
  assert.equal(decide({ read, old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '1' }), take: new Map([['f', 'base']]) }).merged.get('f'), '2'); // no conflict, so nothing to take; that is what --discard is for
  for (const [side, want] of [['live', '2'], ['base', '3']]) assert.equal(decide({ read, old: m({ f: '1' }), live: m({ f: '2' }), base: m({ f: '3' }), take: new Map([['f', side]]) }).merged.get('f'), want);
});

test('what the target branch went through decides whose content is the newer one', () => {
  const side = (v) => new Map(v ? [['f', v]] : []);
  const cases = [
    // old, live, contents on the target branch, ours -> merged, or the reason to ask
    ['0', '1', ['1', '0'], '1', '0'], // ours was merged and reverted, and nobody went on from it
    ['0', '2', ['1', '0'], '1', field], // the same, but the live plan went on
    ['0', '2', ['1', '2'], '1 2', '2'], ['0', '3', ['1', '2'], '1 2', '3'], ['0', '0', ['1', '2'], '1 2', '0'], // all ours, one after the other
    ['0', '2', ['2', '1'], '1 2', earlier], ['0', '3', ['2', '1'], '1 2', earlier], // back to an earlier batch
    ['0', '1', ['1', null], '1', null], ['1', null, [null], '-', null], ['1', null, [null, '1'], '-', '1'], // deletions
    ['0', '1', ['5', '0'], '', both], ['0', '0', ['5', '0'], '', '0'],
    ['0', '1', ['1', '2', '1', '5'], '2', field], ['0', '1', ['1', '2', '1', '5'], '', '5'], // the target branch came back to the content of the live plan and went on
    ['0', '1', ['1', '0', '2', '5'], '2', field], ['0', '1', ['2', '1', '5'], '2', field], // ours came after the content of the live plan, or before it
    ['0', '0', ['1', '5'], '1', field], // ours was discarded here, merged there, and changed there by somebody
    // An earlier content of ours that is not expected any more is never taken in, whatever happened around it.
    ['0', '0', ['1'], '(1)', earlier], ['2', '2', ['1'], '(1) (2)', earlier], ['2', '3', ['1'], '(1) (2)', earlier], ['0', '0', ['5', '0', '1'], '(1)', earlier],
    ['0', '3', ['3', '1'], '(1) 3', earlier], ['0', '0', [null], '(-)', earlier], ['0', '3', ['1', '2'], '(1) 2', earlier], ['0', '1', ['1'], '(1)', '1'],
    // Git merges line by line: a field of an earlier version comes back beside a change of somebody else.
    ['0/a', '0/a', ['5/a', '5/b'], '0/b:n', field], ['5/a', '5/a', ['5/b'], '(0/b:n)', field], ['0/a', '0/a', ['5/a'], '(0/b:n)', '5/a'], ['0/b', '0/b', ['0/c'], '0/b:n', '0/c'],
    ['0/b', '0/b', ['0/b', '5/b'], '(1/b:t)', field], ['0/a', '0/a', ['5/a', '5/b', '5/a'], '(0/b:n)', '5/a'], ['0/a', '0/a', ['0/b', '0/a', '5/a'], '(0/b:n)', '5/a'], ['0/a', '0/a', ['0/b', '5/a'], '(0/b:n)', both],
    // Only what our branch changes can arrive; whoever puts our whole file there decides about the rest of it.
    ['5/a', '5/a', ['0/b'], '0/b:n', earlier], ['0/a', '0/c', ['0/b'], '0/b:n', '0/c'], [null, '0/c', ['5/a', '0/b'], '0/b:id+t+n', earlier], ['0/a', '0/c', ['0/b', '1/a'], '0/b:n 1/a:t+n', '0/c'],
    [null, '0/c', ['0/b'], '0/b:id+t+n', '0/c'], [null, '0/c', ['0/b', '1/a'], '0/b:id+t+n 1/a:id+t+n', '0/c'], [null, '0/c', ['0/b', '1/a'], '(9/z:n) 0/b:id+t+n 1/a:id+t+n', '0/c'], ['0/a', '0/c', [null, '1/a'], '- 1/a:t+n', '0/c'], ['0/a', '0/c', ['0/b', '5/d'], '0/b:n 5/d:n', earlier],
    // What counts is the way since the target branch last had the live content, or since the old one.
    ['0/a', '0/a', ['0/a', '0/b', '0/a', '5/a'], '(0/b:n)', '5/a'], ['0/a', '0/b', ['5/a', '0/b', '0/a'], '(0/c:n)', field], ['0/a', '1/a', ['0/b'], '(2/a:t)', both],
  ];
  for (const [o, l, values, ours, want] of cases) {
    const r = decide({ read, old: side(o), live: side(l), base: side(values.at(-1)), mainline: f(values.map((v) => v ?? undefined)), ours: oursOf(ours) });
    assert.equal(reasonOf(r) ?? r.merged.get('f') ?? null, want, JSON.stringify([o, l, values, ours]));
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

test('after a rewrite of the target branch root decides wherever contents may have come and gone', () => {
  const cases = [
    // old, live, base, what the new line shows, ours -> merged, or the reason to ask
    ['0', '1', '0', [], '', '1'], ['1', '1', '0', ['0'], '', '0'], ['0', '0', '0', [], '1', '0'], ['0', '1', '1', ['1'], '1', '1'],
    ['0', '1', '0', [], '1', unclear], ['0', '0', '1', ['1'], '1', unclear], ['0', '0', '5', ['5'], '1', unclear],
    ['0', '1', '0', ['1', '0'], '', unclear], ['0', '1', '5', ['5'], '', unclear], ['0', '0', '1', ['1'], '(1)', earlier], ['0', '0', '5', ['5'], '(1)', field], ['1', '2', '0', [], '(1)', unclear],
  ];
  for (const [o, l, b, line, ours, want] of cases) {
    const r = decide({ read, old: f(o), live: f(l), base: f(b), mainline: line.length ? f(line) : new Map(), ours: oursOf(ours), isRewritten: true });
    assert.equal(reasonOf(r) ?? r.merged.get('f'), want, JSON.stringify([o, l, b, line, ours]));
  }
  const r = { old: f('0'), live: f('1'), base: f('0'), ours: oursOf('1'), isRewritten: true };
  assert.deepEqual(['live', 'base'].map((side) => decide({ ...r, read, take: f(side) }).merged.get('f')), ['1', '0']);
});

test('every content that was pushed stays known; it is expected as long as it ends our branch and has not arrived', () => {
  const text = (ours) => ours.get('f').map((x) => (x.out ? x.content ?? '-' : `(${x.content ?? '-'})`)).join(' ');
  const cases = [
    // ours, base, way of the target branch, end of our branch (null: gone), new batch, more -> ours
    ['1', '0', [], '1', undefined, {}, '1'], ['1', '0', [], null, undefined, {}, '(1)'], ['1', '1', ['1'], '1', undefined, {}, '(1)'], ['1', '5', ['1', '5'], '1', undefined, {}, '(1)'],
    ['1 2', '0', [], '2', '3', {}, '(1) 2 3'], ['(1)', '0', [], '1', undefined, {}, '(1)'], ['', '0', [], null, '1', {}, '1'], ['(1) (2)', '0', [], null, '1', {}, '(2) 1'],
    ['1', '0', [], '1', '2', { isRefused: true }, '1 (2)'], ['1', '0', [], '1', '1', { isRefused: true }, '1'], ['(1)', '0', [], null, '1', { isRefused: true }, '(1)'],
    ['(1) (2)', '1', ['1'], null, undefined, { takenIn: ['f'] }, '(2)'], ['(1) (2)', '1', ['1'], null, undefined, { takenIn: ['g'] }, '(1) (2)'], ['-', '0', [], '-', '1', {}, '- 1'],
  ];
  const value = (x) => (x === '-' ? undefined : x);
  const change = (x) => f({ content: value(x), fields: [x === '-' ? 'id' : 't'], out: [x === '-' ? 'id' : 't'] });
  const after = (ours, base, line, tip, more = {}) => remember({ ours: oursOf(ours), old: f('0'), read, base: f(base), mainline: line.length ? f(line) : new Map(), tip: tip && change(tip), ...more });
  for (const [ours, base, line, tip, batch, more, want] of cases) {
    assert.equal(text(after(ours, base, line, tip, { batch: batch && change(batch), ...more })), want, JSON.stringify([ours, base, line, tip, batch, more]));
  }
  // The end of our branch says nothing of a file that it does not change.
  assert.equal(text(after('-', '0', [], null, { tip: new Map() })), '(-)');
});

test('a version is expected with the fields that have not arrived, and not at all once somebody else was at them', () => {
  const cases = [
    // ours, old, way of the target branch, end of our branch -> fields that are still expected
    ['1/b:t+n', '0/a', [], '1/b', 't+n'], ['0/b:n 1/b:t+n', '0/a', ['0/b'], '1/b', 't'], ['0/b:n', '0/a', ['5/a'], '0/b', 'n'], ['0/b:n', '0/a', ['0/c'], '0/b', ''],
    ['0/b:n', '0/a', ['5/a', '5/b', '5/a'], '0/b', ''], ['0/b:n', '0/a', [undefined], '0/b', ''], ['0/b:id+t+n', undefined, ['0/b'], '0/b', ''], ['0/b:n', '0/a', ['0/c', '0/a'], '0/b', 'n'],
    ['-', '0/a', ['5/a'], undefined, ''], ['-', '0/a', [], undefined, 'id'], ['-', '0/a', ['0/c', '0/a'], undefined, 'id'], ['1/b:t+n', '0/a', ['1/a', '0/a'], '1/b', ''], ['1/b:t+n -', '0/a', ['1/b', undefined], '1/b', ''],
  ];
  for (const [ours, old, line, tip, want] of cases) {
    const next = remember({ ours: oursOf(ours), old: f(old), read, base: f(line.length ? line.at(-1) : old), mainline: line.length ? f(line) : new Map(), tip: f({ content: tip, fields: ['id', 't', 'n'] }) });
    assert.equal(next.get('f').find((x) => x.content === tip).out?.join('+') ?? '', want, JSON.stringify([ours, old, line, tip]));
  }
  // The same content was pushed, or almost, on another target branch: what the end of our branch really changes counts.
  assert.deepEqual(expect(oursOf('0/b:t+n (0/c:n)'), f({ content: '0/b', fields: ['n'] })).get('f').map((x) => x.out), [['n'], null]);
  const versions = (over) => versionsOf({ files: f('1/a'), base: f('0/a'), over: over && f(over), read }).get('f');
  assert.deepEqual([versions(null), versions('0/b')], [{ content: '1/a', fields: ['t'], out: ['t'] }, { content: '1/a', fields: ['t'], out: ['t', 'n'] }]);
  const ours = oursOf('(0/b:n)');
  addVersion(ours, 'f', { content: '0/b', fields: ['t'], out: null });
  assert.deepEqual(ours.get('f'), [{ content: '0/b', fields: ['n', 't'], out: null }]);
  assert.deepEqual([[null, null], [null, { id: 1, t: 2 }], [{ id: 1, t: 2 }, null], [{ id: 1, t: [1], n: 1 }, { id: 1, t: [1, 2] }]].map(([a, b]) => changedFields(a, b).join('+')), ['', 'id+t', 'id', 't+n']);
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
  assert.equal(refs(w).length, 1); // the last batch stays, to show that there has to be a memory
  putBack(w, before);
  remove(w, 'D');
  note(w, 'B', 'something else');
  const r = w.good();
  assert.deepEqual([r.takenIn, r.nodes, JSON.parse(w.file('A')).notes], [['A', 'D'], { changed: ['B'], added: [], removed: [] }, '']);
  assert.deepEqual([inBatch(w, 'D'), w.at(w.repo, tip(w))], [false, w.onDisk()]);

  // Reverted, and then set again by somebody: publish asks once, and root's answer is kept.
  w.editUp('A', { notes: 'ours' });
  assert.match(w.publish().error, /^main brings back A: this is an earlier version of ours that was replaced or discarded\. Nothing was changed\. Decide for each/);
  assert.deepEqual([w.good(['--take', 'base=A']).takenIn, JSON.parse(w.file('A')).notes], [['A'], 'ours']);
  putBack(w, before);
  w.good();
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
  assert.match(stopped.error, /^main changed A in a field that an earlier version of ours had changed too.*\n {2}A notes: on main "too early" \| live ""$/);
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

test('a pull request that stays open: publish does not get slower, and keeps one batch and a small memory', (t) => {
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
    Object.assign(rounds.at(-1), { processes: gitCount() - before, batches: refs(w).length, bytes: Number(git(w.repo, 'cat-file', '-s', 'refs/plan/batch-memory/roadmap')) });
  }
  t.diagnostic(`bytes of memory, Git processes, ms under the plan lock: ${rounds.map((r) => `${r.bytes}/${r.processes}/${Math.round(r.ms)}`).join(' ')}`);
  assert.equal(w.gh().pulls.length, 1);
  assert.ok(rounds.every((r) => r.batches === 1));
  assert.ok(rounds.at(-1).bytes <= 200 + 100 * rounds.length, `${rounds.at(-1).bytes} bytes`); // a commit and a content for each batch
  assert.ok(rounds.at(-1).processes <= Math.max(...rounds.slice(1, 4).map((r) => r.processes)), 'as many Git processes as at the start');
});
