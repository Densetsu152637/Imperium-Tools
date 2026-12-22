import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { readyNodes } from '../../plugins/imperium-tools/tools/plan/graph.mjs';
import { parseEcosystemRoadmap } from '../../plugins/imperium-tools/tools/plan/roadmap-import.mjs';
import { newNode } from '../../plugins/imperium-tools/tools/plan/schema.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';

const fixture = fileURLToPath(new URL('fixture/ecosystem-roadmap.md', import.meta.url));
const source = 'https://github.com/owner/repo/blob/revision/docs/plans/roadmap.md';
const aliasMap = [
  '| Old ID | Revision 11.0 target | Group | Revision 10.17 status | Revision 10.17 depends on |',
  '| --- | --- | --- | --- | --- |',
  '| ai#902 | [ai#901](ecosystem-roadmap.md#pr-node-ai901) | build | done | none |',
  '| J1 | gate J1 (group build) | build | pending | ai#902 |',
  '| BUG/ALIAS | issue Imperium-AI#23 | build | pending | none |',
].join('\n');

test('roadmap import preserves aliases, issue moves, hard edges and operational gates', (t) => {
  const dir = makeTmp('doctrine-roadmap-');
  t.after(() => rmTmp(dir));
  const aliases = path.join(dir, 'aliases.md');
  fs.writeFileSync(aliases, aliasMap);
  const command = (...args) => run([...args, '--plan', dir, '--json']);
  const result = (...args) => {
    const r = command(...args);
    assert.ok(r.ok, r.error);
    assert.equal(r.code, 0, r.value);
    return JSON.parse(r.value);
  };
  const imported = result('import-md', fixture, '--source-ref', source, '--alias-map', aliases);
  assert.deepEqual([imported.imported, imported.edges, imported.gates, imported.moves, imported.source.historicalIdsVerified], [2, 1, 2, 1, 3]);
  const node = result('show', 'ai#902');
  assert.equal(node.id, 'ai#901');
  assert.equal(node.size, 'minor-set');
  assert.equal(node.owner, 'leaf');
  assert.deepEqual(node.prs, ['Densetsu152637/Imperium-App#901', 'Densetsu152637/Imperium-Research#905']);
  assert.deepEqual(node.acceptance, [{ done: true, origin: 'ai#902', text: 'Verify [the original checks](#original-checks).\nA continuation.' }]);
  assert.equal(result('show', 'BUG/ALIAS').ref, 'Densetsu152637/Imperium-App#23');
  assert.deepEqual(result('show', 'BUILD/2').depends, ['ai#901']);
  assert.deepEqual(result('gate', 'show', 'J2').dependsOnGates, ['J1']);
  assert.deepEqual(result('ready'), []);
  assert.match(command('gate', 'close', 'J2').error, /still needs gate J1/);
  result('gate', 'close', 'J1');
  result('gate', 'close', 'J2');
  assert.deepEqual(result('ready'), ['BUILD/2']);

  result('render');
  const rendered = fs.readFileSync(path.join(dir, 'render', 'plan.md'), 'utf8');
  assert.ok(rendered.includes(source + '#original-checks'));
  assert.ok(rendered.includes('https://github.com/owner/repo/blob/revision/docs/design/sample.md#entry'));
  assert.ok(rendered.includes('A former acceptance check.'));
  assert.equal(result('check').errors, 0);
});

test('roadmap import rejects mismatches in declared counts, gate syntax and historical aliases', () => {
  const text = fs.readFileSync(fixture, 'utf8');
  assert.match(parseEcosystemRoadmap(text.replace('2 nodes, 1 edges', '2 nodes, 2 edges')).error, /declares/);
  assert.match(parseEcosystemRoadmap(text.replace(/every input is done: gate J1/, 'every input is done: gate GHOST')).error, /invalid input/);
  assert.match(parseEcosystemRoadmap(text, { sourceRef: source, aliasMap: aliasMap.replace('gate J1', 'gate J2') }).error, /alias map disagrees/);
});

const roadmapReadyIds = (rows, gates = []) => {
  const nodes = rows.map(([id, importedStatus, fields]) => newNode({ id, source: { status: importedStatus }, ...fields }));
  const plan = { source: { ref: source, revision: '11.7' }, gates };
  return readyNodes(plan, new Map(nodes.map((node) => [node.id, node]))).map(({ id }) => id);
};

test('roadmap ready excludes stand-alone qualified and external input nodes', () => {
  const rows = [
    ['optional', 'pending (optional)'], ['deferred', 'pending (deferred, security-critical)'],
    ['candidate', 'pending (candidate)'], ['measured', 'pending (only when measured)'],
    ['input', 'pending', { kind: 'input' }], ['unrefined', 'pending', { kind: 'unrefined' }],
    ['security', 'pending (security-critical)'], ['pilot', 'pending (pilot, REVIEW-2 waived)'],
    ['live', 'pending'], ['done', 'pending', { status: 'done' }],
  ];
  assert.deepEqual(roadmapReadyIds(rows), ['live', 'pilot', 'security']);
});

test('roadmap ready follows demand through qualified inputs after side prerequisites finish', () => {
  const rows = (sideStatus, leafStatus = 'pending') => [
    ['root', 'pending', { depends: ['bridge', 'side'] }],
    ['bridge', 'pending (optional)', { depends: ['leaf', 'side'] }],
    ['leaf', 'pending (candidate)', { status: leafStatus }],
    ['side', 'pending', { status: sideStatus }],
  ];
  assert.deepEqual(roadmapReadyIds(rows('in progress')), []);
  assert.deepEqual(roadmapReadyIds(rows('done')), ['leaf']);
  assert.deepEqual(roadmapReadyIds(rows('done', 'done')), ['bridge']);
  assert.deepEqual(roadmapReadyIds(rows('done', 'blocked')), []);
  assert.deepEqual(roadmapReadyIds(rows('done', 'owner-deferred')), []);
  assert.deepEqual(roadmapReadyIds(rows('done'), [{ open: true, nodes: ['bridge'], groups: [] }]), []);
});

test('a plan mixing Imperium-AI and Imperium-App keeps one copy of each reference', (t) => {
  const dir = makeTmp('doctrine-rename-');
  t.after(() => rmTmp(dir));
  const mixed = path.join(dir, 'roadmap.md');
  const text = fs.readFileSync(fixture, 'utf8');
  const changed = text.replace('PR: ai#901, research#905.', 'PR: ai#901, research#905, Imperium-AI#901, Imperium-App#901, Densetsu152637/Imperium-AI#903.');
  assert.notEqual(changed, text);
  fs.writeFileSync(mixed, changed.replaceAll('ai#901, research#905 |', 'ai#901, research#905, Imperium-AI#901, Imperium-App#901, Densetsu152637/Imperium-AI#903 |'));
  const plan = path.join(dir, 'plan');
  const command = (...args) => {
    const r = run([...args, '--plan', plan, '--json']);
    assert.ok(r.ok, r.error);
    return JSON.parse(r.value);
  };
  command('import-md', mixed, '--source-ref', source);
  assert.deepEqual(command('show', 'ai#901').prs, ['Densetsu152637/Imperium-App#901', 'Densetsu152637/Imperium-App#903', 'Densetsu152637/Imperium-Research#905']);

  // Files written before the rename are read under the new name, and adding the new spelling does not duplicate them.
  const file = path.join(plan, 'nodes', 'ai-901.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({
    ...stored,
    prs: ['Densetsu152637/Imperium-AI#901', 'Densetsu152637/Imperium-App#901', 'example-owner/Imperium-AI#5'],
    issues: ['Densetsu152637/Imperium-AI#23'],
    repos: ['Imperium-AI', 'Imperium-App', 'Densetsu152637/imperium-ai'],
    paths: ['Imperium-AI:src/', 'Imperium-App:src/', 'docs/Imperium-AI.md'],
  }));
  const planFile = path.join(plan, 'plan.json');
  fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replaceAll('Imperium-App#23', 'Imperium-AI#23'));
  const read = command('show', 'ai#901');
  assert.deepEqual(read.prs, ['Densetsu152637/Imperium-App#901', 'example-owner/Imperium-AI#5']);
  assert.deepEqual(read.issues, ['Densetsu152637/Imperium-App#23']);
  assert.deepEqual(read.repos, ['Imperium-App', 'Densetsu152637/Imperium-App']);
  assert.deepEqual(read.paths, ['Imperium-App:src/', 'docs/Imperium-AI.md']);
  assert.equal(command('show', 'BUG').ref, 'Densetsu152637/Imperium-App#23');

  command('set', 'ai#901', '--pr', 'Densetsu152637/Imperium-AI#901', '--pr', 'Densetsu152637/Imperium-App#904');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).prs,
    ['Densetsu152637/Imperium-App#901', 'Densetsu152637/Imperium-App#904', 'example-owner/Imperium-AI#5']);
  assert.equal(command('check').errors, 0);
});
