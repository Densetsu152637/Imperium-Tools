import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateOf, median } from '../../plugins/imperium-tools/tools/usage-report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, '../../plugins/imperium-tools/tools/usage-report.mjs');
const session = join(here, 'fixtures', 'session.jsonl');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const json = (...args) => { const r = run(...args, '--json'); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };

test('cutoff keeps root records and subagents that start before it', () => {
  const r = json(session, '--before', '2026-01-01T00:30:00Z');
  // Root: m1 deduplicated to its last streamed record, sidechain and post-cutoff m3 dropped.
  assert.deepEqual(
    { turns: r.root.turns, input: r.root.input, cacheRead: r.root.cacheRead, cacheWrite: r.root.cacheWrite, output: r.root.output, units: r.root.units },
    { turns: 2, input: 10, cacheRead: 3000, cacheWrite: 100, output: 40, units: 635 });
  assert.equal(r.root.compactions, 1);
  assert.equal(r.root.medianContext, 1555);
  assert.equal(r.root.maxContext, 2000);
  assert.equal(r.root.toolResultChars.Bash, 5);
  assert.equal(r.subagents.agents, 1);
  assert.equal(r.subagents.units, 1698.5);
  assert.equal(r.total.units, 2333.5);
});

test('subagent first turn, tags, entrance opens and hand-back', () => {
  const [a] = json(session, '--before', '2026-01-01T00:30:00.000Z').agents;
  assert.equal(a.file, 'agent-a1.jsonl');
  assert.equal(a.profile, 'implementer');
  assert.equal(a.taskId, 'N1/gate-impl-r1');
  assert.deepEqual(a.firstTurn, { skillListing: 50, deferredTools: 6, instructions: 8 });
  assert.equal(a.firstContext, 601);
  assert.equal(a.finalContext, 10000);
  assert.equal(a.entranceOpens, 1);
  assert.equal(a.handback, 5);
  assert.equal(a.model, 'model-b');
  assert.equal(a.turns, 3, 'a subagent that started before the cutoff counts whole');
});

test('the cutoff selects subagents by first record and counts them whole', () => {
  const r = json(session, '--before', '2026-01-01T00:30:00Z');
  const [a] = r.agents;
  assert.equal(a.turns, 3);
  assert.equal(a.cacheRead, 11000, 'includes the record written after the cutoff');
  assert.equal(a.finalContext, 10000);
  assert.ok(!r.agents.some((x) => x.file === 'agent-a2.jsonl'), 'a subagent starting after the cutoff is excluded');
});

test('null and non-object lines and non-numeric usage count as unknown shapes', () => {
  const r = json(join(here, 'fixtures', 'odd.jsonl'), '--before', '2026-01-02T00:00:00Z');
  assert.equal(r.unknownShapes.notRecord, 3);
  assert.equal(r.unknownShapes.missingTimestamp, 1, 'an untimed assistant record is counted and skipped under a cutoff');
  assert.equal(r.unknownShapes.badUsageField, 1);
  assert.equal(r.root.turns, 1);
  assert.equal(r.root.input, 0);
  assert.equal(r.root.units, 20);
});

test('without a cutoff every record and agent counts; gates roll up', () => {
  const r = json(session);
  assert.equal(r.root.turns, 3);
  assert.equal(r.subagents.agents, 2);
  assert.equal(r.byGate['N1/gate-impl'].agents, 2);
  assert.equal(r.byProfile.critic.agents, 1);
  assert.equal(r.leaves.handbacks.count, 2);
  assert.equal(r.leaves.handbacks.chars, 14);
  assert.equal(r.unknownShapes.unparsable, 1);
});

test('text report and argument errors', () => {
  const ok = run(session, '--before', '2026-01-01T00:30:00Z', '--agents');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Root: turns 2;/);
  assert.match(ok.stdout, /agent-a1\.jsonl implementer N1\/gate-impl-r1/);
  assert.match(ok.stdout, /Unknown shapes: 1 /);
  assert.equal(run(session, '--before', 'yesterday').status, 2);
  const local = run(session, '--before', '2026-01-01T00:30:00');
  assert.equal(local.status, 2, 'offset-less time is refused');
  assert.match(local.stderr, /Z or an offset[\s\S]*usage:/);
  assert.equal(run(session, '--before', '2026-01-01T01:30:00+01:00', '--json').status, 0);
  assert.equal(run(join(here, 'missing.jsonl')).status, 2);
  assert.equal(run().status, 2);
  for (const args of [[session, '--before'], [session, '--before', '--json'], [session, '--subagents']]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /needs a value[\s\S]*usage:/);
  }
});

test('helpers', () => {
  assert.equal(gateOf('X/1/gate-plan-r3'), 'X/1/gate-plan');
  assert.equal(gateOf('X/1/fix-r2'), 'X/1/fix');
  assert.equal(gateOf('X/1'), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([]), 0);
});
