import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { filesIn, git, good, makeWorld } from './live-helpers.mjs';
import { BRANCH, makePublishWorld } from './publish-helpers.mjs';
import { cliSync, OLD } from './shared-helpers.mjs';
import { makePlan, must, refused, snapshot } from './sync-helpers.mjs';

const task = (id, ...args) => ['add', id, '--title', id, '--kind', 'task', ...args];
const migrate = (p) => must(p.go('migrate', '--if-revision', p.revision()));
const typed = (p, ...args) => p.go(...args, '--if-revision', p.revision());
const replace = (p, id, rev, oldText, text, ...args) => {
  const go = args.includes('--requires') ? (...command) => typed(p, ...command) : p.go;
  return go('replace-check', id, '1', '--if-node', rev, '--expect', oldText, '--text', text, ...args);
};
const strict = (p) => p.go('check', '--strict', '--json');

test('issue #46: legacy review finds the registered producer; a declared prerequisite exposes the cycle', (t) => {
  const original = 'Test the artifact produced by BUILD.';
  const fixture = 'Test an independent fixture, as illustrated by BUILD.';
  const p = makePlan(t, [task('VERIFY', '--accept', original), task('BUILD', '--depends', 'VERIFY', '--accept', 'Produce the artifact.')]);
  const review = strict(p);
  assert.deepEqual(JSON.parse(must(review)).findings.map(({ level, id, check, path }) => ({ level, id, check, path })),
    [{ level: 'warning', id: 'VERIFY', check: 1, path: ['VERIFY', 'BUILD'] }]);
  assert.equal(review.code, 1);
  assert.deepEqual(p.ready(), ['VERIFY']);

  const beforeMigration = snapshot(p.dir);
  refused(replace(p, 'VERIFY', p.rev('VERIFY'), original, original, '--requires', 'producer:BUILD'), /run migrate/);
  assert.deepEqual(p.json('migrate', '--dry-run'), { from: 1, to: 2 });
  assert.deepEqual(snapshot(p.dir), beforeMigration);
  migrate(p);
  const beforeGraph = p.json('revision').graph;
  const beforeDeclaration = snapshot(p.dir);
  refused(replace(p, 'VERIFY', p.rev('VERIFY'), original, original, '--requires', 'producer:BUILD'), /VERIFY check 1.*cycle/);
  refused(typed(p, 'set', 'VERIFY', '--accept', original, '--requires', 'producer:BUILD'), /VERIFY check 2.*cycle/);
  assert.deepEqual(snapshot(p.dir), beforeDeclaration);
  p.addNode({ id: 'VERIFY', kind: 'task', acceptance: [{ text: original, done: false, origin: 'VERIFY', requires: [{ producer: 'BUILD' }] }] });
  assert.notEqual(p.json('revision').graph, beforeGraph);
  const failing = strict(p);
  assert.equal(failing.code, 1);
  const [cycle] = JSON.parse(must(failing)).findings;
  assert.deepEqual([cycle.code, cycle.id, cycle.check, cycle.path], ['cycle', 'VERIFY', 1, ['VERIFY', 'BUILD', 'VERIFY']]);
  assert.deepEqual(p.ready(), []);
  const offline = p.goWith(() => assert.fail('a read must not call GitHub'), 'ready', '--json');
  assert.deepEqual(JSON.parse(must(offline)), []);
  assert.match(offline.notes.join('\n'), /VERIFY check 1.*VERIFY -> BUILD -> VERIFY/);

  must(replace(p, 'VERIFY', p.rev('VERIFY'), original, fixture, '--requires', 'none'));
  assert.equal(strict(p).code, 0);
  assert.deepEqual(p.ready(), ['VERIFY']);
  assert.deepEqual(p.node('VERIFY').acceptance, [{ text: fixture, origin: 'VERIFY', done: false, requires: [] }]);
});

test('old readers and writers refuse opt-in schema data while ordinary plans stay interoperable', (t) => {
  const p = makePlan(t, [task('BUILD')]);
  assert.equal(p.doc().schema, 1);
  assert.deepEqual(cliSync(OLD, p.dir, 'ready').data, ['BUILD']);
  migrate(p);
  must(typed(p, ...task('CHECK', '--accept', 'Test output', '--requires', 'producer:BUILD')));
  const before = snapshot(p.dir);
  const oldReady = cliSync(OLD, p.dir, 'ready');
  assert.equal(oldReady.code, 1);
  assert.match(oldReady.stderr, /schema 2 is newer/);
  assert.equal(cliSync(OLD, p.dir, 'set', 'CHECK', 'title', 'unsafe edit').code, 1);
  assert.deepEqual(snapshot(p.dir), before);
  assert.deepEqual(p.ready(), ['BUILD']);
});

test('staged declarations stay blocked until their producers exist, and adding a back edge is refused', (t) => {
  const p = makePlan(t, []);
  migrate(p);
  const step = task('CHECK', '--accept', 'Test output', '--requires', 'producer:BUILD');
  must(p.go(...step));
  assert.deepEqual(p.ready(), []);
  assert.match(JSON.parse(must(strict(p))).findings[0].message, /CHECK check 1.*missing producer BUILD/);
  const before = snapshot(p.dir);
  refused(p.go(...task('BUILD', '--depends', 'CHECK')), /CHECK check 1.*cycle/);
  assert.deepEqual(snapshot(p.dir), before);
  must(p.go(...task('BUILD', '--status', 'done')));
  assert.equal(strict(p).code, 0);
  assert.deepEqual(p.ready(), ['CHECK']);
});

test('final line breaks fail exact CLI and stored references without blocking an independent node', (t) => {
  const p = makePlan(t, [task('BUILD', '--status', 'done'), task('FREE')]);
  migrate(p);
  must(p.go('artifact', 'register', 'pkg@1', '--producer', 'BUILD', '--if-revision', p.revision()));
  const old = snapshot(p.dir);
  for (const value of ['artifact:pkg@1\n', 'producer:BUILD\r\n']) {
    refused(typed(p, ...task('CHECK', '--accept', 'Check the package', '--requires', value)), /--requires takes/);
    assert.deepEqual(snapshot(p.dir), old);
  }
  p.addNode({ id: 'CHECK', kind: 'task', acceptance: [{ text: 'release', done: false, origin: 'CHECK', requires: [{ artifact: 'pkg', version: '1\n' }] }] });
  must(p.go('ready'));
  assert.deepEqual(p.ready(), ['FREE']);
  const finding = JSON.parse(must(strict(p))).findings.find(({ id }) => id === 'CHECK');
  assert.deepEqual([finding.check, finding.path], [1, ['CHECK', 'check 1', 'requires[1]']]);
  const invalid = snapshot(p.dir);
  refused(p.go('add', 'X', '--title', 'X'), /malformed requires/);
  assert.deepEqual(snapshot(p.dir), invalid);

  p.addNode({ id: 'OTHER', kind: 'task', acceptance: [{ text: 'other', done: false, origin: 'OTHER', requires: null }] });
  const other = fs.readFileSync(path.join(p.dir, 'nodes', 'other.json'));
  const rev = p.rev('CHECK');
  refused(p.go('replace-check', 'CHECK', '1', '--if-node', rev, '--expect', 'release', '--text', 'fixed'), /corrected --requires/);
  must(p.go('replace-check', 'CHECK', '1', '--if-node', rev, '--if-revision', p.revision(), '--expect', 'release', '--text', 'fixed', '--requires', 'none'));
  assert.deepEqual(fs.readFileSync(path.join(p.dir, 'nodes', 'other.json')), other);
  assert.deepEqual(p.node('CHECK').acceptance[0].requires, []);
  assert.deepEqual(p.ready(), ['CHECK', 'FREE']);
});

test('a graph guard distinguishes an omitted requirement from malformed null in a mixed checklist', (t) => {
  const p = makePlan(t, []);
  migrate(p);
  const checked = { text: 'independent', origin: 'CHECK', done: false, requires: [] };
  const previous = { text: 'legacy', origin: 'CHECK', done: false };
  p.addNode({ id: 'CHECK', kind: 'task', acceptance: [checked, previous] });
  const read = p.json('revision').graph;
  assert.deepEqual(p.ready(), ['CHECK']);

  p.addNode({ id: 'CHECK', kind: 'task', acceptance: [checked, { ...previous, requires: null }] });
  const malformed = p.json('revision').graph;
  assert.notEqual(malformed, read);
  assert.deepEqual(p.ready(), []);
  const args = ['replace-check', 'CHECK', '2', '--if-node', p.rev('CHECK'), '--expect', 'legacy', '--text', 'corrected', '--requires', 'none'];
  const before = snapshot(p.dir);
  assert.equal(p.go(...args, '--if-graph', read).exit, 5);
  assert.deepEqual(snapshot(p.dir), before);
  must(p.go(...args, '--if-graph', malformed));
  assert.notEqual(p.json('revision').graph, malformed);
  assert.deepEqual(p.ready(), ['CHECK']);
});

test('exact artifact versions distinguish active, missing, retired and ambiguous references', (t) => {
  const p = makePlan(t, [task('BUILD', '--status', 'done'), task('OTHER')]);
  migrate(p);
  const graph = p.json('revision').graph;
  must(p.go('artifact', 'register', 'pkg@1.0.0', '--producer', 'BUILD', '--if-revision', p.revision()));
  assert.notEqual(p.json('revision').graph, graph);
  must(typed(p, ...task('CHECK', '--accept', 'Check the released package', '--requires', 'artifact:pkg@1.0.0')));
  assert.equal(strict(p).code, 0);
  assert.deepEqual(p.ready(), ['CHECK', 'OTHER']);
  must(typed(p, ...task('FUTURE', '--accept', 'Check the next package', '--requires', 'artifact:pkg@2.0.0')));
  const missing = JSON.parse(must(strict(p))).findings.find(({ id }) => id === 'FUTURE');
  assert.deepEqual([missing.check, missing.path], [1, ['FUTURE', 'pkg@2.0.0']]);
  assert.match(missing.message, /missing artifact pkg@2\.0\.0/);
  assert.deepEqual(p.ready(), ['CHECK', 'OTHER']);

  must(p.go('artifact', 'retire', 'pkg@1.0.0', '--if-revision', p.revision()));
  const retired = JSON.parse(must(strict(p))).findings.find(({ id }) => id === 'CHECK');
  assert.match(retired.message, /retired artifact pkg@1\.0\.0/);
  assert.deepEqual(p.ready(), ['OTHER']);
  const doc = p.doc();
  p.writeDoc({ ...doc, artifacts: [...doc.artifacts, { artifact: 'pkg', version: '1.0.0', producer: 'OTHER' }] });
  const ambiguous = JSON.parse(must(strict(p))).findings.find(({ id }) => id === 'CHECK');
  assert.match(ambiguous.message, /ambiguous artifact pkg@1\.0\.0/);
  assert.deepEqual(p.ready(), ['OTHER']);
});

test('legacy exact matches are warnings and explicit non-requirements are independent', (t) => {
  const p = makePlan(t, [task('BUILD'), task('UNRELATED', '--accept', 'BUILD is an example; use an independent fixture.')]);
  migrate(p);
  must(p.go('artifact', 'register', 'pkg@1', '--producer', 'BUILD', '--if-revision', p.revision()));
  must(typed(p, ...task('LEGACY', '--accept', 'Try pkg@1.')));
  must(typed(p, ...task('FIXTURE', '--accept', 'Use pkg@1 as an example; optional comparison with `BUILD`', '--requires', 'none')));
  const findings = JSON.parse(must(strict(p))).findings;
  assert.deepEqual(findings.map(({ id, check, level }) => [id, check, level]), [['LEGACY', 1, 'warning']]);
  assert.deepEqual(p.ready(), ['BUILD', 'FIXTURE', 'LEGACY', 'UNRELATED']);
});

test('strict and ready find a closed-gate cycle despite an earlier ordinary cycle and a done producer', (t) => {
  const p = makePlan(t, []);
  migrate(p);
  p.addNode({ id: 'A', kind: 'task', depends: ['Z'] });
  p.addNode({ id: 'Z', kind: 'task', depends: ['A'] });
  p.addNode({ id: 'BUILD', kind: 'task', status: 'done' });
  must(typed(p, ...task('VERIFY', '--accept', 'Verify the result', '--requires', 'producer:BUILD')));
  must(typed(p, ...task('DOWNSTREAM')));
  p.addNode({ id: 'DOWNSTREAM', kind: 'task', depends: ['BUILD'] });
  const doc = p.doc();
  p.writeDoc({ ...doc,
    gates: [{ id: 'RELEASE', title: 'Release', open: false, nodes: ['BUILD'], groups: [], dependsOnNodes: ['VERIFY'] }] });
  const findings = JSON.parse(must(strict(p))).findings;
  assert.deepEqual(findings.find(({ id }) => id === 'A').path, ['A', 'Z', 'A']);
  assert.deepEqual(findings.find(({ id, check }) => id === 'VERIFY' && check === 1).path, ['VERIFY', 'BUILD', 'gate RELEASE', 'VERIFY']);
  assert.deepEqual(p.ready(), []);
  const before = snapshot(p.dir);
  refused(p.go('gate', 'close', 'RELEASE'), /cycle/);
  assert.deepEqual(snapshot(p.dir), before);
});

test('typed references survive aliasing, splitting and moves without discarding requirements or evidence', (t) => {
  const p = makePlan(t, [task('BUILD', '--accept', 'binary', '--accept', 'manifest'), task('BUNDLE')]);
  migrate(p);
  must(p.go('artifact', 'register', 'pkg@1', '--producer', 'BUILD', '--if-revision', p.revision()));
  must(typed(p, ...task('CHECK', '--accept', 'Run the package', '--requires', 'artifact:pkg@1', '--requires', 'producer:BUILD')));
  must(p.go('merge', 'BUNDLE', 'BUILD', '--as', 'BUNDLE'));
  const item = p.node('CHECK').acceptance[0];
  must(p.go('split', 'BUNDLE', '--part', 'MANIFEST=2', '--if-node', p.rev('BUNDLE')));
  must(p.go('set', 'BUNDLE', 'status', 'done', '--force', '--note', 'work confirmed'));
  assert.deepEqual(p.ready(), ['MANIFEST']);
  const before = snapshot(p.dir);
  refused(p.go('move-to-issue', 'MANIFEST', 'acme/api#12'), /CHECK check 1 requires/);
  assert.deepEqual(snapshot(p.dir), before);
  assert.deepEqual(p.node('CHECK').acceptance, [item]);
  must(p.go('move-to-issue', 'CHECK', 'acme/api#11'));
  must(p.go('move-to-issue', 'MANIFEST', 'acme/api#12'));
  assert.deepEqual(p.doc().moves[0].acceptance, [item]);
  assert.equal(p.doc().moves[1].acceptance[0].origin, 'BUILD');
  assert.deepEqual(p.ready(), []);
});

test('replacement preserves order, provenance, aliases, dependencies and holds, and checks both guards', (t) => {
  const p = makePlan(t, [task('INPUT'), task('CONSUMER', '--depends', 'INPUT', '--accept', 'old'), task('JOIN', '--accept', 'second'),
    ['merge', 'CONSUMER', 'JOIN', '--as', 'CONSUMER'], ['gate', 'add', 'HOLD', '--node', 'CONSUMER']]);
  const prior = p.node('CONSUMER');
  const before = snapshot(p.dir);
  refused(replace(p, 'CONSUMER', prior.nodeRevision, 'different', 'new'), /does not match/);
  refused(p.go('replace-check', 'CONSUMER', '01', '--if-node', prior.nodeRevision, '--expect', 'old', '--text', 'new'), /usage/);
  refused(p.go('replace-check', 'CONSUMER', '1', '--expect', 'old', '--text', 'new'), /needs --if-node/);
  assert.deepEqual(snapshot(p.dir), before);
  must(replace(p, 'CONSUMER', prior.nodeRevision, 'old', 'new'));
  const after = p.node('CONSUMER');
  assert.deepEqual(after, { ...prior, nodeRevision: after.nodeRevision, acceptance: [{ ...prior.acceptance[0], text: 'new' }, prior.acceptance[1]] });
  assert.deepEqual(p.doc().gates, [{ groups: [], id: 'HOLD', nodes: ['CONSUMER'], open: true, title: 'HOLD' }]);
  const changed = snapshot(p.dir);
  assert.equal(replace(p, 'CONSUMER', prior.nodeRevision, 'old', 'other').exit, 5);
  assert.deepEqual(snapshot(p.dir), changed);
});

test('replacement refuses existing verdicts and evidence, even when unchecked or empty', (t) => {
  const p = makePlan(t, []);
  const old = { text: 'old', origin: 'X', done: false };
  const cases = [
    { done: true }, { evidence: '' }, { unmet: '' }, { reported: { text: 'from a claim', by: 'agent', at: 'today' } },
  ];
  for (const item of cases) {
    p.addNode({ id: 'X', kind: 'task', acceptance: [{ ...old, ...item }] });
    const before = snapshot(p.dir);
    refused(replace(p, 'X', p.rev('X'), 'old', 'new'), /completed or judged/);
    assert.deepEqual(snapshot(p.dir), before);
  }
  p.addNode({ id: 'X', kind: 'task', status: 'done', acceptance: [old] });
  refused(replace(p, 'X', p.rev('X'), 'old', 'new'), /completed or judged/);
});

test('a failed replacement transaction restores files and leaves no live history entry', (t) => {
  const io = {};
  const w = makeWorld(t, [{ id: 'X', acceptance: [{ text: 'old', origin: 'X', done: false }] }], { inProcess: io });
  const before = filesIn(w.plan);
  let calls = 0;
  io.io = { ...fs, renameSync(from, to) {
    if (++calls === 2) throw new Error('injected replacement failure');
    fs.renameSync(from, to);
  } };
  const failed = w.root('replace-check', 'X', '1', '--if-node', w.node('X').nodeRevision, '--expect', 'old', '--text', 'new');
  assert.equal(failed.code, 1);
  assert.match(failed.error.error, /nothing was changed.*injected replacement failure/);
  assert.deepEqual(filesIn(w.plan), before);
  delete io.io;
  good(w.root('replace-check', 'X', '1', '--if-node', w.node('X').nodeRevision, '--expect', 'old', '--text', 'new'));
  assert.equal(w.node('X').acceptance[0].text, 'new');
  assert.equal(good(w.any('history')).at(-1).command, 'replace-check');
});

test('two processes cannot both replace the same acceptance item from one revision', async (t) => {
  const w = makeWorld(t, [{ id: 'X', acceptance: [{ text: 'old', origin: 'X', done: false }] }], { inProcess: {} });
  const rev = w.node('X').nodeRevision;
  const edit = (text) => w.start(w.code, ['replace-check', 'X', '1', '--if-node', rev, '--expect', 'old', '--text', text, '--plan', '@roadmap', '--as', 'root']);
  const [first, second] = await Promise.all([edit('first'), edit('second')]);
  assert.deepEqual([first.code, second.code].sort(), [0, 5]);
  assert.equal(w.node('X').acceptance[0].text, first.code === 0 ? 'first' : 'second');
  assert.equal(good(w.any('history')).filter(({ command }) => command === 'replace-check').length, 1);
});

test('unrelated malformed node and gate checks do not prevent a guarded hand-in', (t) => {
  const check = { text: 'verify', origin: 'FREE', done: false };
  const w = makeWorld(t, [{ id: 'FREE', acceptance: [check] }, { id: 'HELD' }, { id: 'PEER' }], { inProcess: {} });
  good(w.root('migrate', '--if-revision', good(w.any('revision')).revision));
  const planFile = path.join(w.plan, 'plan.json');
  const doc = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  doc.gates.push({
    id: 'RELEASE', title: 'Release', open: true, groups: [], nodes: ['HELD'],
    acceptance: [{ ...check, origin: 'RELEASE', requires: 'malformed' }],
  });
  fs.writeFileSync(planFile, JSON.stringify(doc));
  const gateBytes = fs.readFileSync(planFile);
  const held = w.file('HELD');
  const peerFile = path.join(w.plan, 'nodes', 'peer.json');
  fs.writeFileSync(peerFile, JSON.stringify({ ...JSON.parse(w.file('PEER')), acceptance: [{ ...check, origin: 'PEER', requires: null }] }));
  const peerBytes = fs.readFileSync(peerFile);
  assert.deepEqual(good(w.any('ready')), ['FREE']);
  const tree = w.claim('FREE');
  const stale = good(w.any('revision')).revision;
  good(w.in(tree, 'update', '--evidence', '1=fixture observed', '--if-node', w.node('FREE').nodeRevision));
  const oldFiles = filesIn(w.plan);
  const claims = good(w.any('claim', 'list', '--all'));
  const end = (revision) => w.in(tree, 'claim', 'end', '--pr', 'acme/api#1', '--if-revision', revision);
  const refused = end(stale);
  assert.equal(refused.code, 1);
  assert.match(refused.error.error, /stale revision/);
  assert.deepEqual(filesIn(w.plan), oldFiles);
  assert.deepEqual(good(w.any('claim', 'list', '--all')), claims);
  good(end(good(w.any('revision')).revision));
  assert.equal(w.node('FREE').acceptance[0].reported.text, 'fixture observed');
  assert.deepEqual(w.node('FREE').prs, ['acme/api#1']);
  assert.deepEqual(fs.readFileSync(planFile), gateBytes);
  assert.equal(w.file('HELD'), held);
  assert.deepEqual(fs.readFileSync(peerFile), peerBytes);
  assert.equal(good(w.any('claim', 'list', '--all')).claims.find(({ node }) => node === 'FREE').state, 'handed-in');
});

test('a claimed node with a malformed requirement still refuses hand-in with or without a guard', (t) => {
  const check = { text: 'verify', origin: 'X', done: false };
  const w = makeWorld(t, [{ id: 'X', acceptance: [check] }], { inProcess: {} });
  good(w.root('migrate', '--if-revision', good(w.any('revision')).revision));
  const tree = w.claim('X');
  const nodeFile = path.join(w.plan, 'nodes', 'x.json');
  fs.writeFileSync(nodeFile, JSON.stringify({ ...JSON.parse(w.file('X')), acceptance: [{ ...check, requires: null }] }));
  const files = filesIn(w.plan);
  const claims = good(w.any('claim', 'list', '--all'));
  for (const guard of [[], ['--if-revision', good(w.any('revision')).revision]]) {
    const end = w.in(tree, 'claim', 'end', '--pr', 'acme/api#1', ...guard);
    assert.equal(end.code, 1);
    assert.match(end.error.error, /X.*malformed requires/);
    assert.deepEqual(filesIn(w.plan), files);
    assert.deepEqual(good(w.any('claim', 'list', '--all')), claims);
  }
});

test('a typed correction uses the latest graph after an unrelated edit', (t) => {
  const p = makePlan(t, [task('CHECK', '--accept', 'old'), task('OTHER')]);
  migrate(p);
  const nodeRev = p.rev('CHECK');
  const stale = p.revision();
  must(p.go('set', 'OTHER', '--note', 'unrelated change'));
  const args = ['replace-check', 'CHECK', '1', '--if-node', nodeRev, '--expect', 'old', '--text', 'new', '--requires', 'none'];
  const changed = snapshot(p.dir);
  refused(p.go(...args, '--if-revision', stale), /stale revision/);
  assert.deepEqual(snapshot(p.dir), changed);
  must(p.go(...args));
  assert.equal(p.node('CHECK').acceptance[0].text, 'new');
  assert.deepEqual(p.node('CHECK').acceptance[0].requires, []);
});

test('a claim report protects the exact slot even when two items have the same text', (t) => {
  const same = { text: 'same', origin: 'X', done: false };
  const w = makeWorld(t, [{ id: 'X', acceptance: [same, same] }], { inProcess: {} });
  const tree = w.claim('X');
  const previous = w.node('X').nodeRevision;
  good(w.in(tree, 'update', '--evidence', '1=observed', '--if-node', previous));
  const latest = w.node('X').nodeRevision;
  const before = filesIn(w.plan);
  const replace = (slot, revision) => w.root('replace-check', 'X', slot, '--if-node', revision, '--expect', 'same', '--text', 'corrected');
  assert.equal(replace('1', previous).code, 5);
  assert.match(replace('1', latest).error.error, /completed or judged/);
  assert.deepEqual(filesIn(w.plan), before);
  good(replace('2', latest));
  assert.equal(w.node('X').acceptance[0].reported.text, 'observed');
  assert.equal(w.node('X').acceptance[1].text, 'corrected');
});

test('description corrections retain gate state and members and write one audited revision each', (t) => {
  const w = makeWorld(t, [{ id: 'X' }], { inProcess: {} });
  good(w.root('gate', 'add', 'RELEASE', '--title', 'Old title', '--node', 'X'));
  const gate = good(w.any('gate', 'show', 'RELEASE'));
  const group = good(w.any('group', 'show', 'default'));
  const rev = good(w.any('revision')).revision;
  const gateSet = ['gate', 'set', 'RELEASE', '--expect', 'Old title', '--title', 'New title', '--if-revision', rev];
  const groupSet = ['group', 'set', 'default', '--expect', group.goal ?? '', '--goal', 'New group goal'];
  const before = filesIn(w.plan);
  assert.equal(w.any(...gateSet).code, 7);
  assert.equal(w.root(...gateSet, '--node', 'ANOTHER').code, 2);
  assert.equal(w.root(...groupSet).code, 2);
  assert.deepEqual(filesIn(w.plan), before);
  good(w.root(...gateSet));
  const changed = filesIn(w.plan);
  assert.equal(w.root(...groupSet, '--if-revision', rev).code, 1);
  assert.deepEqual(filesIn(w.plan), changed);
  good(w.root(...groupSet, '--if-revision', good(w.any('revision')).revision));
  assert.deepEqual(good(w.any('gate', 'show', 'RELEASE')), { ...gate, title: 'New title' });
  assert.deepEqual(good(w.any('group', 'show', 'default')), { ...group, goal: 'New group goal' });
  assert.deepEqual(good(w.any('history')).slice(-2).map(({ command, nodes, plan }) => [command, nodes, plan]),
    [['gate set', [], ['gates', 'revisions']], ['group set', [], ['groups', 'revisions']]]);
});

test('live claims and published plans honor the same stored prerequisites', (t) => {
  const w = makePublishWorld(t, [{ id: 'BUILD', kind: 'task' }]);
  good(w.root('migrate', '--if-revision', good(w.any('revision')).revision));
  good(w.root('artifact', 'register', 'pkg@1', '--producer', 'BUILD', '--if-revision', good(w.any('revision')).revision));
  good(w.root(...task('CHECK', '--accept', 'Test package', '--requires', 'artifact:pkg@1'), '--if-revision', good(w.any('revision')).revision));
  const worktree = w.tree('verify');
  assert.deepEqual(good(w.any('ready')), ['BUILD']);
  const failed = w.root('claim', 'take', 'CHECK', '--worktree', worktree, '--holder', 'reviewer');
  assert.equal(failed.code, 1);
  assert.match(failed.error.error, /waits for BUILD/);
  w.good();
  const doc = JSON.parse(git(w.remote, 'show', `${BRANCH}:docs/roadmap/plan.json`));
  const published = JSON.parse(git(w.remote, 'show', `${BRANCH}:docs/roadmap/nodes/check.json`));
  assert.equal(doc.schema, 2);
  assert.deepEqual(doc.artifacts, [{ artifact: 'pkg', version: '1', producer: 'BUILD' }]);
  assert.deepEqual(published.acceptance[0].requires, [{ artifact: 'pkg', version: '1' }]);
});
