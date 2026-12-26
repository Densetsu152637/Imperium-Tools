// `forest group`: deterministic, stable, within the invariants, never slower than one forest per node.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { groupForests, simulate } from '../../plugins/imperium-tools/tools/plan/forest-group.mjs';
import { FOREST_DEFAULTS, forestFindings, membersOf } from '../../plugins/imperium-tools/tools/plan/forest.mjs';
import { bad, edit, good, makePlan, node, nodeOf, readJson, snapshot } from './forest-helpers.mjs';
import { rmTmp } from './helpers.mjs';

/** An invented plan of n nodes: chains, shared files, two repositories and some decisions. */
function invented(n) {
  const id = (i) => `N${String(i).padStart(4, '0')}`;
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const depends = [];
    if (i % 5 && i > 0) depends.push(id(i - 1));
    if (i % 11 === 0 && i > 20) depends.push(id(i - 17));
    if (i % 40 === 3) depends.push('ASK');
    nodes.push(node(id(i), { depends, group: `bed-${i % 7}`, size: ['minor-set', 'few-medium', 'large'][i % 3], repos: [i % 13 < 9 ? 'example/orchard' : 'example/shed'], paths: [`src/part${i % 37}.js`] }));
  }
  nodes.push(node('ASK', { kind: 'decision', repos: [] }));
  return nodes;
}
const stateOf = (nodes, forests) => ({
  plan: { schema: forests ? 3 : 1, title: 't', groups: [], gates: [], revisions: [], moves: [], ...(forests ? { forestBase: 1, forests } : {}) },
  nodes: new Map(structuredClone(nodes).map((n) => [n.id, n])),
});
const proposal = (state, config = {}, options) => {
  const made = groupForests(state, { ...FOREST_DEFAULTS, pairs: 6, ...config }, options);
  assert.ok(made.ok, made.error);
  return made.value;
};
const placement = (state) => Object.fromEntries([...state.nodes.values()].filter((n) => n.forest).map((n) => [n.id, `${n.forest}/${n.tree}`]).sort());
const hardFindings = (state) => forestFindings(state.plan, state.nodes).filter((f) => f.level === 'error' || ['forest-inputs', 'forest-size', 'forest-missing'].includes(f.code));

test('equal input gives equal output, whatever the order of the input', () => {
  const nodes = invented(120);
  const shuffled = [...nodes].sort((a, b) => ((Number(a.id.slice(1)) * 7919) % 127) - ((Number(b.id.slice(1)) * 7919) % 127));
  const [one, two, three] = [nodes, nodes, shuffled].map((list) => { const state = stateOf(list); return [proposal(state), placement(state), state.plan.forests]; });
  assert.deepEqual(two, one);
  assert.deepEqual(three, one);
});

test('the result keeps I1 to I7 and does not finish later than one forest per node', () => {
  for (const pairs of [1, 4, 40]) {
    const state = stateOf(invented(150));
    const report = proposal(state, { pairs });
    assert.deepEqual(hardFindings(state), []);
    assert.ok(report.finish <= report.ungrouped, `${report.finish} > ${report.ungrouped}`);
    assert.ok(report.pairs < 150);
  }
});

test('a changed node moves no other node unless a cycle forces it, and then only on the cycle', () => {
  const state = stateOf(invented(100));
  proposal(state);
  const before = placement(state);
  state.nodes.set('NEW', node('NEW', { depends: ['N0004'], paths: ['src/part1.js'] }));
  state.nodes.get('N0010').paths = ['src/other.js'];
  proposal(state);
  const after = placement(state);
  assert.ok(after.NEW);
  delete after.NEW;
  const forestOnly = (p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.split('/')[0]]));
  assert.deepEqual(forestOnly(after), forestOnly(before));

  const forests = ['F1', 'F2', 'F3'].map((id) => ({ id, title: id, repo: 'example/orchard', pinned: false }));
  const member = (id, forest, depends = []) => node(id, { forest, tree: id, depends });
  const cyclic = stateOf([member('A', 'F1'), member('B', 'F2', ['A']), member('C', 'F1', ['B']), member('D', 'F3')], forests);
  const report = proposal(cyclic);
  assert.deepEqual(report.dissolved, ['F1', 'F2']);
  assert.equal(cyclic.nodes.get('D').forest, 'F3');
  assert.deepEqual(hardFindings(cyclic), []);
});

test('no pinned forest changes in either mode, and pins that make a cycle are named', () => {
  for (const rebuild of [false, true]) {
    const forests = [{ id: 'KEEP', title: 'k', repo: 'example/orchard', pinned: true, reason: 'by hand' }];
    const state = stateOf([node('A', { forest: 'KEEP', tree: 'A' }), node('B', { forest: 'KEEP', tree: 'B' }), node('C', { depends: ['A', 'B'] }), node('D', { depends: ['A'] }), node('E')], forests);
    const report = proposal(state, {}, { rebuild });
    assert.deepEqual(membersOf(state.plan, state.nodes).get('KEEP').map((n) => `${n.id}/${n.tree}`), ['A/A', 'B/B']);
    assert.deepEqual(report.leftOut.map((x) => x.id), ['C']);
  }
  const pins = ['P1', 'P2'].map((id) => ({ id, title: id, repo: 'example/orchard', pinned: true, reason: 'x' }));
  const state = stateOf([node('A', { forest: 'P1', tree: 'A' }), node('B', { forest: 'P2', tree: 'B', depends: ['A'] }), node('C', { forest: 'P1', tree: 'C', depends: ['B'] })], pins);
  assert.match(groupForests(state, { ...FOREST_DEFAULTS }).error, /P1, P2/);
});

test('the share limit bounds how many running forests write one file', () => {
  const units = ['a', 'b', 'c', 'd'].map((key) => ({ key, dur: 1, files: ['orchard:src/x.js'], deps: new Set() }));
  assert.equal(simulate(units, { pairs: 4, shareLimit: 1 }), 4);
  assert.equal(simulate(units, { pairs: 4, shareLimit: 2 }), 2);
  assert.equal(simulate(units, { pairs: 4, shareLimit: 3 }), 2);
  assert.equal(simulate(units, { pairs: 1, shareLimit: 3 }), 4);
});

test('forest group writes only with --apply and a revision, and lists files to promote', () => {
  const dir = makePlan(['A', 'B', 'C', 'D', 'E'].map((id) => node(id, { paths: ['src/hot.js'] })), { policy: { forests: { maxNodes: 2, shareLimit: 1 } } });
  const before = snapshot(dir);
  assert.match(good(dir, 'forest', 'group'), /forest promote for example\/orchard:src\/hot.js/);
  assert.deepEqual(snapshot(dir), before);
  assert.match(bad(dir, 'forest', 'group', '--apply'), /--if-revision/);
  assert.match(bad(dir, 'forest', 'group', '--max', '9'), /hard limit/);
  edit(dir, 'forest', 'group', '--apply');
  assert.equal(readJson(path.join(dir, 'plan.json')).schema, 3);
  assert.ok(nodeOf(dir, 'A').forest);
  assert.equal(readJson(path.join(dir, 'plan.json')).revisions.at(-1).op, 'forest-group');
  good(dir, 'check');
  rmTmp(dir);
});

test('1000 nodes are grouped within 60 seconds', { timeout: 120000 }, () => {
  const state = stateOf(invented(1000));
  const start = Date.now();
  const report = proposal(state, { pairs: 40 });
  const seconds = (Date.now() - start) / 1000;
  assert.ok(seconds < 60, `${seconds} s`);
  assert.ok(report.finish <= report.ungrouped);
  assert.deepEqual(hardFindings(state), []);
});

// A long chain in another repository keeps the simulated finish from refusing the merge for its length alone.
const long = () => [1, 2, 3, 4].map((i) => node('L' + i, { size: 'large', repos: ['example/shed'], depends: i > 1 ? ['L' + (i - 1)] : [] }));
test('a second grouping counts done members, so it never proposes a cycle through them', () => {
  // Merging W with X would give forest F -> forest W -> forest F, the second step through the done node A.
  const nodes = () => [
    node('A', { status: 'done', forest: 'F', tree: 'A' }), node('B', { depends: ['X'], forest: 'F', tree: 'B' }),
    node('W', { depends: ['A'] }), node('X'), ...long(),
  ];
  const state = stateOf(nodes(), [{ id: 'F', title: 'F', repo: 'example/orchard', pinned: false }]);
  proposal(state);
  assert.deepEqual(hardFindings(state), []);
  // The same when every member of the forest is done and the forest has no unit of its own.
  const closed = stateOf([
    node('A', { status: 'done', forest: 'F', tree: 'A' }), node('C', { status: 'done', depends: ['X'], forest: 'F', tree: 'C' }),
    node('W', { depends: ['A'] }), node('X'), ...long(),
  ], [{ id: 'F', title: 'F', repo: 'example/orchard', pinned: false }]);
  proposal(closed);
  assert.deepEqual(hardFindings(closed), []);
});
