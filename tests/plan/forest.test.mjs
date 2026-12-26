// Forest fields, schema 3 and the checks I1 to I8.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bad, edit, env, good, makePlan, node, readJson, run, snapshot } from './forest-helpers.mjs';
import { makeTmp, REPO_ROOT, rmTmp } from './helpers.mjs';
import { makeWorld } from './live-helpers.mjs';

const codes = (dir) => JSON.parse(run(dir, 'check', '--json').stdout).findings.map((f) => f.code);
const sound = () => [node('A', { paths: ['src/a.js'] }), node('B', { depends: ['A'], tree: 'A' }), node('C', { depends: ['B'], paths: ['src/c.js'] })];
const two = { F1: ['A', 'B'], F2: ['C'] };

test('a plan without forests keeps its schema and bytes', () => {
  for (const schema of [1, 2]) {
    const dir = makePlan(sound(), { schema });
    const before = snapshot(dir);
    good(dir, 'check');
    good(dir, 'set', 'A', 'title', 'Other');
    good(dir, 'set', 'A', 'title', 'Task A');
    const after = snapshot(dir);
    assert.equal(readJson(path.join(dir, 'plan.json')).schema, schema);
    assert.deepEqual(Object.keys(after), Object.keys(before));
    for (const file of Object.keys(before).filter((f) => f.startsWith('nodes/'))) assert.equal(after[file], before[file]);
    assert.ok(!after['plan.json'].includes('forest'));
    rmTmp(dir);
  }
});

const cases = {
  none: [sound(), { forests: two }],
  'forest-member': [[...sound(), node('D', { kind: 'decision' })], { forests: { ...two, F2: ['C', 'D'] } }],
  'forest-missing': [[...sound(), node('D')], { forests: two }],
  'forest-cycle': [[node('A'), node('B', { depends: ['C'] }), node('C', { depends: ['A'] })], { forests: { F1: ['A', 'B'], F2: ['C'] } }],
  'forest-tree': [[node('A'), node('B', { depends: ['A'] })], { forests: { F1: ['A', 'B'] } }],
  'forest-link': [[node('A'), node('B'), node('C', { depends: ['A', 'B'] })], { forests: { F1: ['A', 'B'], F2: ['C'] } }],
  'forest-repo': [[node('A'), node('B', { repos: ['example/shed'] })], { forests: { F1: ['A', 'B'] } }],
  'forest-inputs': [[node('A'), node('B', { depends: ['D'] }), node('D', { kind: 'decision', repos: [] })], { forests: { F1: ['A', 'B'] } }],
  'forest-size': [['A', 'B', 'C', 'D', 'E'].map((id) => node(id)), { forests: { F1: ['A', 'B', 'C', 'D', 'E'] } }],
  'forest-files': [[node('A', { paths: ['src/x.js'] }), node('B', { paths: ['src/x.js'] })], { forests: { F1: ['A'], F2: ['B'] } }],
};
for (const [code, [nodes, options]] of Object.entries(cases)) {
  test(`check reports only ${code}`, () => {
    const dir = makePlan(nodes, options);
    assert.deepEqual([...new Set(codes(dir))], code === 'none' ? [] : [code]);
    rmTmp(dir);
  });
}

test('a cycle through an outside node or a gate is reported with its path', () => {
  const outside = makePlan([node('A', { depends: ['D'] }), node('D', { kind: 'task', depends: ['B'] }), node('B')], { forests: { F1: ['A', 'B'] } });
  assert.match(run(outside, 'check').stdout, /forest F1 -> D -> forest F1/);
  const gate = { id: 'G1', title: 'G1', open: true, groups: [], nodes: ['A'], dependsOnNodes: ['B'] };
  const gated = makePlan([node('A'), node('B')], { forests: { F1: ['A', 'B'] }, gates: [gate] });
  assert.match(run(gated, 'check').stdout, /forest F1 -> gate G1 -> forest F1/);
  rmTmp(outside);
  rmTmp(gated);
});

test('files where writers only append are no conflict', () => {
  const dir = makePlan([node('A', { paths: ['docs/x.md'] }), node('B', { paths: ['docs/x.md'] })], { forests: { F1: ['A'], F2: ['B'] }, policy: { forests: { appendOnly: ['docs/**'] } } });
  assert.deepEqual(codes(dir), []);
  rmTmp(dir);
});

for (const schema of [1, 2]) {
  test(`forest off returns the plan of schema ${schema} byte for byte`, () => {
    const extra = schema === 2 ? [node('R', { acceptance: [{ text: 'R works', done: false, origin: 'R', requires: [{ producer: 'A' }] }] })] : [];
    const nodes = [...sound(), ...extra];
    const plain = makePlan(nodes, { schema, policy: { priority: { A: 1 } } });
    const forests = makePlan(nodes, { schema, forests: { ...two, ...(extra.length ? { F3: ['R'] } : {}) }, policy: { priority: { A: 1 } } });
    const out = path.join(makeTmp('forest-off-'), 'plan');
    good(forests, 'forest', 'off', '--out', out);
    assert.deepEqual(snapshot(out), snapshot(plain));
    assert.equal(fs.readFileSync(path.join(out, 'policy.json'), 'utf8'), fs.readFileSync(path.join(plain, 'policy.json'), 'utf8'));
    good(out, 'check');
    assert.match(bad(plain, 'forest', 'off', '--out', `${out}-2`), /no forests/);
    for (const dir of [plain, forests, path.dirname(out)]) rmTmp(dir);
  });
}

// Release 0.4.0 comes from Git history where the clone holds it; the copy in tests/compat/previous is always run.
const RELEASE = 'b1bebae5a029fe234f44d4c4ad58b9d2e5858dbf';
const git = (...args) => spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const WRITES = [['set', 'A', 'title', 'x'], ['set', 'A', '--note', 'x'], ['add', 'Z', '--title', 'z'], ['dep', 'add', 'C', 'A'], ['merge', 'A', 'B', '--as', 'A'], ['move-to-issue', 'C', 'example/orchard#1'], ['gate', 'add', 'G9'], ['render']];
const NEWER = [['claim', 'take', 'A'], ['update', '--note', 'x'], ['accept', 'A', '--title-covered', 'yes']];

function refusesAll(t, tool, dir, commands, newer) {
  const before = snapshot(dir);
  for (const args of commands) {
    const r = spawnSync(process.execPath, [tool, ...args, '--plan', dir], { encoding: 'utf8', env, cwd: makeTmp('forest-cwd-') });
    if (args[0] === 'render') continue;
    assert.notEqual(r.status, 0, `${args.join(' ')} wrote with the old tool: ${r.stdout}`);
    if (newer) assert.ok(r.stderr, args.join(' '));
  }
  assert.deepEqual(snapshot(dir), before);
}

test('the previous tool writes nothing into a schema 3 plan', (t) => {
  const dir = makePlan(sound(), { forests: two });
  refusesAll(t, path.join(REPO_ROOT, 'tests', 'compat', 'previous', 'plan.mjs'), dir, WRITES.filter((a) => a[0] !== 'render'), false);
  rmTmp(dir);
});

function releaseCopy() {
  const copy = makeTmp('release-');
  const prefix = 'plugins/imperium-tools/tools/';
  for (const file of git('ls-tree', '-r', '--name-only', RELEASE, prefix).stdout.split('\n').filter(Boolean)) {
    const target = path.join(copy, file.slice(prefix.length));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, git('show', `${RELEASE}:${file}`).stdout);
  }
  return path.join(copy, 'plan.mjs');
}
const hasRelease = () => git('cat-file', '-e', `${RELEASE}^{commit}`).status === 0;

test('release 0.4.0 writes nothing into a schema 3 plan', (t) => {
  if (!hasRelease()) return t.skip('this clone does not hold the 0.4.0 commit');
  const tool = releaseCopy();
  const dir = makePlan(sound(), { forests: two });
  refusesAll(t, tool, dir, [...WRITES, ...NEWER], true);
  const seen = spawnSync(process.execPath, [tool, 'check', '--plan', dir], { encoding: 'utf8', env });
  assert.match(seen.stdout + seen.stderr, /schema 3 is newer than this tool understands/);
  rmTmp(dir);
  rmTmp(path.dirname(tool));
});

test('release 0.4.0 writes nothing into a live schema 3 plan', (t) => {
  if (!hasRelease()) return t.skip('this clone does not hold the 0.4.0 commit');
  const w = makeWorld(t, sound().map(({ tree, ...rest }) => rest));
  const tree = w.claim('A');
  const fixture = makePlan(sound(), { forests: two });
  fs.cpSync(fixture, w.plan, { recursive: true });
  good(w.plan, 'check');
  const tool = releaseCopy();
  const before = snapshot(w.plan);
  for (const args of [...WRITES.filter(([c]) => c !== 'render' && c !== 'merge'), ...NEWER]) {
    const cwd = args[0] === 'update' ? tree : w.code;
    const root = args[0] === 'update' ? [] : ['--as', 'root'];
    const extra = args[0] === 'claim' ? ['--worktree', w.tree('free')] : [];
    const r = spawnSync(process.execPath, [tool, ...args, ...extra, ...root, ...(args[0] === 'update' ? [] : ['--plan', '@roadmap'])], { cwd, env: w.env, encoding: 'utf8' });
    assert.notEqual(r.status, 0, `${args.join(' ')} wrote with release 0.4.0: ${r.stdout}`);
    if (['claim', 'update'].includes(args[0])) assert.match(r.stderr, /schema 3 is newer than this tool understands|problem\(s\)/, args.join(' '));
  }
  assert.deepEqual(snapshot(w.plan), before);
  rmTmp(fixture);
  rmTmp(path.dirname(tool));
});
