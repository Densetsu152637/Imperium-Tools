// Forest edit commands, and the existing edits on a plan with forests.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { bad, edit, good, makePlan, node, nodeOf, readJson, snapshot } from './forest-helpers.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';

const forestsOf = (dir) => readJson(path.join(dir, 'plan.json')).forests?.map((f) => f.id);
const ops = (dir) => readJson(path.join(dir, 'plan.json')).revisions.map((r) => r.op);
const member = (dir, id) => [nodeOf(dir, id).forest, nodeOf(dir, id).tree];

test('add, set, pin, move, join, split and rm work, need a revision and appear in history', () => {
  for (const schema of [1, 2]) {
    const dir = makePlan([node('A'), node('B', { depends: ['A'] }), node('C')], { schema });
    const start = snapshot(dir);
    assert.match(bad(dir, 'forest', 'add', 'F1', 'A'), /--if-revision/);
    assert.match(bad(dir, 'forest', 'add', 'F1', 'A', '--if-revision', '0'.repeat(64)), /revision/);
    edit(dir, 'forest', 'add', 'F1', 'A', 'B');
    assert.equal(readJson(path.join(dir, 'plan.json')).schema, 3);
    assert.deepEqual(member(dir, 'B'), ['F1', 'A']);
    edit(dir, 'forest', 'add', 'F2', 'C');
    edit(dir, 'forest', 'set', 'F1', 'title', 'Paths');
    edit(dir, 'forest', 'pin', 'F1', '--reason', 'kept together');
    edit(dir, 'forest', 'unpin', 'F1');
    edit(dir, 'forest', 'move', 'C', '--to', 'F1');
    assert.deepEqual([forestsOf(dir), member(dir, 'C')], [['F1'], ['F1', 'C']]);
    edit(dir, 'forest', 'split', 'F1', '--tree', 'C', '--as', 'F3');
    assert.deepEqual(member(dir, 'C'), ['F3', 'C']);
    edit(dir, 'forest', 'move', 'C', '--to', 'F1');
    edit(dir, 'forest', 'join', 'F1', 'A', 'C');
    assert.deepEqual(member(dir, 'C'), ['F1', 'A']);
    assert.match(good(dir, 'forest', 'show', 'F1'), /tree A/);
    assert.match(good(dir, 'forest', 'list'), /F1/);
    assert.deepEqual(ops(dir).map((op) => op.replace('forest-', '')), ['add', 'add', 'set', 'pin', 'unpin', 'move', 'split', 'move', 'join']);
    const out = path.join(makeTmp('forest-off-'), 'plan');
    good(dir, 'forest', 'off', '--out', out);
    assert.deepEqual(snapshot(out), start);
    edit(dir, 'forest', 'rm', 'F1');
    assert.equal(readJson(path.join(dir, 'plan.json')).schema, schema);
    assert.equal(nodeOf(dir, 'A').forest, undefined);
    rmTmp(dir);
    rmTmp(path.dirname(out));
  }
});

const refused = (dir, pattern, ...args) => {
  const before = snapshot(dir);
  assert.match(bad(dir, ...args), pattern);
  assert.deepEqual(snapshot(dir), before);
};

test('an edit that breaks I1, I2, I3 or I5 is refused with nothing written', () => {
  const dir = makePlan([node('A'), node('B', { depends: ['A'] }), node('C', { depends: ['B'] }), node('D'), node('E', { repos: ['example/shed'] }), node('Q', { kind: 'decision' })], { forests: { F1: ['A'], F2: ['B', 'D'] } });
  const guard = () => ['--if-revision', good(dir, 'revision').trim()];
  refused(dir, /already in forest/, 'forest', 'add', 'F9', 'A', ...guard());
  refused(dir, /only pr nodes/, 'forest', 'add', 'F9', 'Q', ...guard());
  refused(dir, /different repositories/, 'forest', 'move', 'E', '--to', 'F1', ...guard());
  refused(dir, /forest dependency cycle/, 'forest', 'move', 'C', '--to', 'F1', ...guard());
  refused(dir, /forest dependency cycle: forest F1 -> forest F2 -> forest F1/, 'dep', 'add', 'A', 'D');
  rmTmp(dir);
  const trees = makePlan([node('A'), node('B')], { forests: { F1: ['A', 'B'] } });
  refused(trees, /cannot join two trees/, 'dep', 'add', 'B', 'A');
  refused(trees, /different repositories/, 'set', 'A', 'repos', 'example/shed');
  refused(trees, /only pr nodes/, 'set', 'A', 'kind', 'task');
  rmTmp(trees);
});

test('dep add that breaks only I4 joins the trees and says so', () => {
  const dir = makePlan([node('A'), node('B'), node('C', { depends: ['A'] })], { forests: { F1: ['A', 'B'], F2: ['C'] } });
  assert.match(good(dir, 'dep', 'add', 'C', 'B'), /joined trees A and B of forest F1/);
  assert.deepEqual(member(dir, 'B'), ['F1', 'A']);
  good(dir, 'check');
  rmTmp(dir);
});

test('split, merge and move-to-issue keep the forests sound', () => {
  const two = { text: 'second', done: false, origin: 'A' };
  const dir = makePlan([node('A', { acceptance: [{ text: 'first', done: false, origin: 'A' }, two] }), node('B'), node('C')], { forests: { F1: ['A', 'B'], F2: ['C'] } });
  refused(dir, /different forests/, 'merge', 'A', 'C', '--as', 'A');
  edit(dir, 'split', 'A', '--part', 'A2=2', '--if-node', JSON.parse(good(dir, 'show', 'A', '--json')).nodeRevision);
  assert.equal(nodeOf(dir, 'A2').forest, 'F1');
  good(dir, 'merge', 'A', 'B', '--as', 'A');
  assert.equal(nodeOf(dir, 'A').forest, 'F1');
  good(dir, 'move-to-issue', 'C', 'example/orchard#1');
  assert.deepEqual(forestsOf(dir), ['F1']);
  good(dir, 'check');
  rmTmp(dir);
});

test('promote moves the named items and the file into a parent forest, losing nothing', () => {
  const items = (id) => [1, 2].map((i) => ({ text: `${id} item ${i}`, done: false, origin: id }));
  const dir = makePlan(['A', 'B'].map((id) => node(id, { paths: ['src/shared.js', `src/${id}.js`], acceptance: items(id) })), { forests: { F1: ['A'], F2: ['B'] } });
  const texts = () => ['A', 'B', 'S'].flatMap((id) => { try { return nodeOf(dir, id).acceptance.map((a) => `${a.origin}|${a.text}`); } catch { return []; } }).sort();
  const before = texts();
  edit(dir, 'forest', 'promote', 'S', '--from', 'A,B', '--path', 'src/shared.js', '--title', 'Shared part', '--part', 'A=2', '--part', 'B=1');
  assert.deepEqual(texts(), before);
  assert.deepEqual(nodeOf(dir, 'S').paths, ['src/shared.js']);
  assert.deepEqual(nodeOf(dir, 'A').paths, ['src/A.js']);
  assert.deepEqual(nodeOf(dir, 'B').depends, ['S']);
  assert.equal(nodeOf(dir, 'S').forest, 'S');
  good(dir, 'check');
  rmTmp(dir);
});
