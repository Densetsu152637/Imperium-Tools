// Tests for the repository alias map, --repo, --holds, and what the page works out (`node --test tests/plan`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { rmTmp } from './helpers.mjs';
import { holdCounts, openWaits, readyNodes } from '../../plugins/imperium-tools/tools/plan/graph.mjs';
import { newNode } from '../../plugins/imperium-tools/tools/plan/schema.mjs';
import { DEFAULTS, NO_REPO, OPEN_STATES, STATE_KEYS, countByRepo, filterItems, formatHash, parseHash, toggleState } from '../../plugins/imperium-tools/tools/plan/view/client/filters.mjs';
import { NODE, layoutGraph } from '../../plugins/imperium-tools/tools/plan/view/client/layout.mjs';
import { waitsText } from '../../plugins/imperium-tools/tools/plan/view/client/list.mjs';
import { buildIndex, chainSteps, linksAmong, neighbourhood, waitsElsewhere, waitsUnplaced } from '../../plugins/imperium-tools/tools/plan/view/client/relations.mjs';
import { buildModel } from '../../plugins/imperium-tools/tools/plan/view/model.mjs';
import { CLI, add, embedded, go, json, load, mixed, modelOf, must, page, refused, seed, tmps } from './view-helpers.mjs';

after(() => tmps.forEach(rmTmp));
const ids = (list) => list.map((i) => i.id);

describe('repository aliases', () => {
  test('list and ready filter by any spelling of a repository, and the page counts it once', () => {
    const dir = mixed();
    for (const name of ['app', 'o/app']) {
      assert.deepEqual(ids(json(dir, 'list', '--repo', name)), ['A', 'B', 'C', 'D']);
      assert.deepEqual(json(dir, 'ready', '--repo', name), ['B']);
    }
    assert.equal(json(dir, 'list', '--repo', 'lib', '--repo', 'app').length, 5);
    assert.deepEqual(modelOf(dir).repos, [{ id: 'o/app', label: 'app' }, { id: 'o/lib', label: 'lib' }]);
  });

  test('a name outside the map stays as written and is reported by list, view, check and repo show', () => {
    const dir = mixed();
    must(go(dir, ...add('X', '--repo', 'aap')));
    const note = /1 repository name\(s\) not in the alias map: aap/;
    assert.match(must(go(dir, 'list')).notes.join(), note);
    const { r, html } = page(dir);
    assert.match(r.notes.join(), note);
    assert.match(JSON.parse(embedded(html)).notices.join(), note);
    assert.deepEqual(json(dir, 'repo', 'show').unknown, ['aap']);
    assert.match(must(go(dir, 'check')).value, /unknown-repo +repository aap is not in the alias map \(used by X\)/);
  });

  test('without a map nothing is reported and nothing is merged', () => {
    const dir = seed([add('A', '--repo', 'app'), add('B', '--repo', 'o/app')]);
    assert.deepEqual(must(go(dir, 'list')).notes, []);
    assert.deepEqual(ids(modelOf(dir).repos), ['app', 'o/app']);
  });

  test('a filter for a repository that no node uses says so', () => {
    const r = must(go(mixed(), 'list', '--repo', 'typo'));
    assert.equal(r.value, 'no matching nodes');
    assert.match(r.notes.join(), /no node uses repository typo/);
  });

  test('notes go to stderr, so --json output stays parseable', () => {
    const dir = mixed();
    must(go(dir, ...add('X', '--repo', 'aap')));
    const r = spawnSync(process.execPath, [CLI, 'list', '--json', '--plan', dir], { encoding: 'utf8' });
    assert.equal(JSON.parse(r.stdout).length, 7);
    assert.match(r.stderr, /^plan: note: .*aap/);
  });

  test('conflicting, orphaning and unknown changes are refused, and removal works', () => {
    const dir = mixed();
    refused(go(dir, 'repo', 'alias', 'o/lib', 'app'), /app already stands for o\/app/);
    refused(go(dir, 'repo', 'rm', 'o/app'), /app still stands for o\/app/);
    refused(go(dir, 'repo', 'rm', 'nope'), /nope is not in the alias map/);
    must(go(dir, 'repo', 'rm', 'app', 'o/app', 'lib', 'o/lib'));
    assert.equal('repoAliases' in load(dir).plan, false);
  });

  test('a broken map in plan.json is a schema error, and __proto__ is an ordinary name', () => {
    const dir = mixed();
    must(go(dir, 'repo', 'alias', '__proto__'));
    assert.ok(Object.hasOwn(load(dir).plan.repoAliases, '__proto__'));
    const file = path.join(dir, 'plan.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), repoAliases: { app: 'o/app' } }));
    refused(go(dir, 'list'), /app points at o\/app, which does not map to itself/);
  });
});

describe('--holds', () => {
  test('counts open dependents, directly and through others, and sorts by them', () => {
    const dir = mixed();
    assert.deepEqual(json(dir, 'list', '--holds').map((n) => [n.id, n.holds]), [['B', 3], ['C', 2], ['L', 2], ['D', 1], ['A', 0], ['E', 0]]);
    assert.match(must(go(dir, 'list', '--holds')).value.split('\n')[0], /^holds 3 +B +pending/);
    assert.equal('holds' in json(dir, 'list')[0], false);
  });

  test('sorts ready nodes and keeps the shape of the output', () => {
    const dir = seed([add('A'), add('B'), add('C', '--depends', 'B')]);
    assert.deepEqual(json(dir, 'ready'), ['A', 'B']);
    assert.deepEqual(json(dir, 'ready', '--holds'), ['B', 'A']);
  });

  test('an open gate passes on what it needs, also through a prerequisite gate; a closed one does not', () => {
    const { plan, nodes } = load(seed([add('IN'), add('DEEP'), add('OUT')]));
    const gate = (id, fields) => ({ id, title: id, open: true, groups: [], nodes: [], ...fields });
    const gates = [gate('G', { nodes: ['OUT'], dependsOnNodes: ['IN'], dependsOnGates: ['H'] }), gate('H', { dependsOnNodes: ['DEEP'] })];
    assert.deepEqual(openWaits({ ...plan, gates }, nodes).get('OUT'), [{ id: 'DEEP', gate: 'G' }, { id: 'IN', gate: 'G' }]);
    assert.deepEqual([...holdCounts({ ...plan, gates }, nodes)], [['DEEP', 1], ['IN', 1], ['OUT', 0]]);
    const closed = [gates[0], { ...gates[1], open: false }];
    assert.deepEqual(ids(openWaits({ ...plan, gates: closed }, nodes).get('OUT')), ['IN']);
  });
});

const requiredNode = (id, requirement) => newNode({
  id, title: id, group: 'g', kind: 'task', acceptance: [{ text: 'Verify the input', done: false, origin: id, requires: [requirement] }],
});

describe('the page data', () => {
  test('states, waits and hold counts agree with graph.mjs', () => {
    const dir = mixed();
    const { plan, nodes } = load(dir);
    const { items } = modelOf(dir);
    assert.deepEqual(ids(items.filter((i) => i.state === 'ready')), ids(readyNodes(plan, nodes)));
    assert.deepEqual(Object.fromEntries(items.map((i) => [i.id, i.state])), { A: 'done', B: 'ready', C: 'waiting', D: 'waiting', E: 'blocked', L: 'active' });
    const holds = holdCounts(plan, nodes);
    const waits = openWaits(plan, nodes);
    const index = buildIndex(items);
    for (const i of items) {
      assert.equal(i.holds, holds.get(i.id));
      assert.equal(index.allHolders(i.id).length, i.holds);
      assert.deepEqual(i.waits, waits.get(i.id) ?? []);
    }
  });

  test('a pending item that waits for nothing says why it cannot start', () => {
    assert.match(modelOf(seed([add('U', '--kind', 'unrefined')])).items[0].reason, /refined/);
  });

  test('an item that depends on something the plan does not have says so', () => {
    const { plan } = load(seed([add('A')]));
    const nodes = new Map([['A', newNode({ id: 'A', title: 'A', group: 'g', depends: ['GONE'] })]]);
    for (const p of [plan, { ...plan, source: { ref: 'x', revision: '1' } }]) {
      const { items } = buildModel({ plan: p, nodes });
      assert.equal(items[0].reason, 'It depends on GONE, which this plan does not have.');
      assert.equal(waitsText({ index: buildIndex(items) }, items[0]), 'an item that is not in this plan');
    }
  });

  test('two repositories with the same short name keep their full names', () => {
    const dir = seed([add('A', '--repo', 'x/app'), add('B', '--repo', 'y/app'), add('C', '--repo', 'y/lib')]);
    assert.deepEqual(modelOf(dir).repos.map((r) => r.label), ['x/app', 'y/app', 'lib']);
  });

  test('the overview shows missing, retired and cyclic requirements together with check paths', () => {
    const dir = seed([add('CYCLEB', '--kind', 'task')]);
    const { plan } = load(dir);
    const nodes = new Map([
      ['CYCLEA', requiredNode('CYCLEA', { producer: 'CYCLEB' })],
      ['CYCLEB', newNode({ id: 'CYCLEB', title: 'CYCLEB', group: 'g', kind: 'task', depends: ['CYCLEA'] })],
      ['MISSING', requiredNode('MISSING', { producer: 'ABSENT' })],
      ['MISSING2', requiredNode('MISSING2', { producer: 'ABSENT2' })],
      ['PLAIN', newNode({ id: 'PLAIN', title: 'PLAIN', group: 'g', kind: 'task', depends: ['GONE'] })],
      ['RETIRED', requiredNode('RETIRED', { artifact: 'pkg', version: '1' })],
    ]);
    const artifacts = [{ artifact: 'pkg', version: '1', producer: 'CYCLEB', retired: true }];
    fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ ...plan, schema: 2, artifacts }));
    for (const [id, node] of nodes) fs.writeFileSync(path.join(dir, 'nodes', `${id.toLowerCase()}.json`), JSON.stringify(node));
    const { html, r } = page(dir);
    const model = JSON.parse(embedded(html));
    assert.deepEqual(r.notes, model.notices);
    assert.equal(json(dir, 'check', '--strict').errors, 5);
    const notice = model.notices.join('\n');
    assert.match(notice, /The plan has 5 error\(s\).*Showing 3 of 5.*Run check for full diagnostics/);
    assert.match(notice, /CYCLEA check 1.*CYCLEA -> CYCLEB -> CYCLEA/);
    assert.match(notice, /MISSING check 1.*MISSING -> ABSENT/);
    assert.match(notice, /RETIRED check 1.*retired artifact pkg@1/);
    assert.doesNotMatch(notice, /MISSING2|GONE/);
    assert.ok(model.items.every(({ state }) => state === 'waiting'));
    assert.match(model.items.find(({ id }) => id === 'MISSING').reason, /MISSING -> ABSENT/);
  });

  test('the overview bounds both the number and length of previews, and retains the full item path', () => {
    const { plan } = load(seed([add('A')]));
    const chain = Array.from({ length: 9 }, (_, index) => `CYCLE-${index}-${'x'.repeat(44)}`);
    const [start, next] = chain;
    const loop = chain.slice(1).map((id, index) => newNode({ id, title: id, group: 'g', kind: 'task', depends: [chain[index + 2] ?? start] }));
    const missing = Array.from({ length: 8 }, (_, index) => requiredNode(`MISSING-${index}`, { producer: 'ABSENT' }));
    const nodes = new Map([requiredNode(start, { producer: next }), ...loop, ...missing].map((node) => [node.id, node]));
    const model = buildModel({ plan: { ...plan, schema: 2 }, nodes });
    const path = [...chain, start].join(' -> ');
    assert.equal(model.notices.length, 3);
    assert.match(model.notices[0], /9 error\(s\).*Showing 3 of 9.*Run check for full diagnostics/);
    assert.ok(model.notices.some((notice) => notice.endsWith('...')));
    assert.ok(model.notices.join('').length < 650);
    assert.ok(model.items.find(({ id }) => id === start).reason.includes(path));
    assert.ok(model.items.every(({ state }) => state === 'waiting'));
  });

  test('a plan with errors is shown with a warning, and a dependency cycle does not hang the page', () => {
    const { plan } = load(seed([add('A')]));
    const nodes = new Map(['A', 'B'].map((id) => [id, newNode({ id, title: id, group: 'g', depends: [id === 'A' ? 'B' : 'A'] })]));
    const model = buildModel({ plan, nodes });
    assert.match(model.notices[0], /1 error\(s\).*cycle/);
    const index = buildIndex(model.items);
    assert.ok(chainSteps(index, 'A').length > 0);
    assert.equal(layoutGraph(['A', 'B'], linksAmong(index, ['A', 'B'])).at.size, 2);
  });
});

describe('filters and address', () => {
  test('filters combine and keep the order by items held up', () => {
    const { items } = modelOf(mixed());
    const found = (change) => ids(filterItems(items, { ...DEFAULTS, ...change }));
    assert.deepEqual(found({}), ['B', 'C', 'L', 'D', 'E']);
    assert.deepEqual(found({ repo: 'o/app', states: ['waiting'] }), ['C', 'D']);
    assert.deepEqual(found({ repo: 'o/app', q: 'title d' }), ['D']);
    assert.deepEqual(found({ repo: NO_REPO }), ['E']);
    assert.deepEqual(found({ group: 'other' }), []);
  });

  test('the overview counts every status per repository', () => {
    const model = modelOf(mixed());
    const rows = Object.fromEntries(countByRepo(model.items, model.repos).map((r) => [r.id, STATE_KEYS.map((k) => r.counts[k])]));
    // under way, ready, waiting, blocked, deferred, done
    assert.deepEqual(rows, { '': [1, 1, 2, 1, 0, 1], 'o/app': [0, 1, 2, 0, 0, 1], 'o/lib': [1, 0, 0, 0, 0, 0], [NO_REPO]: [0, 0, 0, 1, 0, 0] });
  });

  test('the address round-trips, leaves defaults out and survives nonsense', () => {
    const state = { view: 'graph', states: ['ready', 'blocked'], repo: 'o/a&b=c', group: 'g 1', q: '#x %', item: 'A/1#2', depth: 3 };
    assert.deepEqual(parseHash(formatHash(state)), state);
    assert.equal(formatHash(DEFAULTS), '#');
    assert.deepEqual(parseHash('#view=evil&state=nope&depth=99'), { ...DEFAULTS, states: STATE_KEYS });
    assert.deepEqual(parseHash(formatHash({ ...DEFAULTS, states: STATE_KEYS })).states, STATE_KEYS);
  });

  test('turning the last status off shows all of them', () => {
    assert.deepEqual(toggleState(['ready'], 'ready'), STATE_KEYS);
    assert.deepEqual(toggleState(OPEN_STATES, 'done'), STATE_KEYS);
  });
});

describe('relations and drawing', () => {
  const index = () => buildIndex(modelOf(mixed()).items);

  test('the chain that must finish first comes in steps', () => {
    assert.deepEqual(chainSteps(index(), 'E').map((s) => s.toSorted()), [['B', 'L'], ['C'], ['D']]);
    assert.deepEqual(chainSteps(index(), 'B'), []);
  });

  test('what a repository waits for elsewhere names the items and leaves out unplaced ones', () => {
    assert.deepEqual(waitsElsewhere(index(), 'o/app').map((w) => [w.item.id, w.direct, w.total]), [['L', ['D'], 1]]);
    assert.deepEqual(waitsElsewhere(index(), 'o/lib'), []);
    const other = buildIndex(modelOf(seed([add('N'), add('A', '--repo', 'app', '--depends', 'N')])).items);
    assert.deepEqual([waitsElsewhere(other, 'app'), waitsUnplaced(other, 'app')], [[], ['N']]);
  });

  test('a neighbourhood grows with the depth, and links that cross repositories are marked', () => {
    assert.deepEqual(neighbourhood(index(), 'D', 1).toSorted(), ['C', 'D', 'E', 'L']);
    assert.deepEqual(neighbourhood(index(), 'D', 2).toSorted(), ['B', 'C', 'D', 'E', 'L']);
    const crossing = linksAmong(index(), ['C', 'D', 'L', 'E']).filter((l) => l.cross);
    assert.deepEqual(crossing.map((l) => [l.from, l.to]), [['L', 'D']]);
  });

  test('items never overlap, links run left to right, and a long link passes no item', () => {
    const links = [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'A', to: 'C' }, { from: 'A', to: 'D' }];
    const { at, paths } = layoutGraph(['A', 'B', 'C', 'D'], links);
    for (const l of links) assert.ok(at.get(l.from).x + NODE.width < at.get(l.to).x);
    const [b, d, lane] = [at.get('B'), at.get('D'), paths[2][1]];
    assert.ok(b.x === d.x && Math.abs(b.y - d.y) >= NODE.height);
    assert.equal(paths[2].length, 4);
    for (const box of [b, d]) assert.ok(lane[1] < box.y || lane[1] > box.y + NODE.height, 'the lane is free');
    assert.deepEqual(layoutGraph([], []).paths, []);
  });
});
