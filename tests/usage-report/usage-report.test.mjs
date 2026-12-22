import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRICES, gateOf, median, weightsFor } from '../../plugins/imperium-tools/tools/usage-report.mjs';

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
  assert.equal(a.model, 'claude-opus-4-8');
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

// Published USD per million tokens: input, output, cache read, 5-minute write, 1-hour write.
const published = {
  'fable-5.1-5.2': [['claude-fable-5-2', 'claude-fable-5-1', 'claude-mythos-5-2', 'claude-mythos-5-1'], 8, 40, 0.2, 10, 16],
  'fable-5': [['claude-fable-5', 'claude-mythos-5'], 10, 50, 1, 12.5, 20],
  'opus-5.5-5.6': [['claude-opus-5-6', 'claude-opus-5-5'], 4, 20, 0.2, 5, 8],
  'opus-4-5': [['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-opus-4-1', 'claude-opus-4'], 5, 25, 0.5, 6.25, 10],
  'sonnet-5.5-5.6': [['claude-sonnet-5-6', 'claude-sonnet-5-5'], 2, 10, 0.1, 2.5, 4],
  'sonnet-4-5': [['claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4'], 2, 10, 0.2, 2.5, 4],
  haiku: [['claude-haiku-5-5', 'claude-haiku-4-5'], 0.1, 0.5, 0.01, 0.125, 0.2],
};

test('every family in the table has a published price row here', () => {
  assert.deepEqual(Object.keys(PRICES).sort(), Object.keys(published).sort());
});

for (const [family, [models, input, output, read, write5m, write1h]] of Object.entries(published)) {
  test(`${family}: every model id belongs to it and weighs as published`, () => {
    const ratio = (usd) => Number((usd / input).toFixed(6));
    assert.deepEqual([...PRICES[family].models].sort(), [...models].sort());
    for (const model of models) {
      assert.deepEqual(weightsFor(model), { input: 1, cacheRead: ratio(read), cacheWrite5m: ratio(write5m), cacheWrite1h: ratio(write1h), output: ratio(output) }, model);
    }
  });
}

test('a release date suffix is priced; an unlisted model is not', () => {
  assert.equal(weightsFor('claude-haiku-4-5-20251001'), weightsFor('claude-haiku-4-5'));
  for (const model of ['claude-opus-6', 'claude-opus-5-6-fast', 'unknown']) assert.equal(weightsFor(model), null);
});

const transcript = (t, rows) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 's.jsonl');
  writeFileSync(path, rows.map(([id, model, usage]) => JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { id, model, usage } })).join('\n'));
  return path;
};
const split = (ephemeral_5m_input_tokens, ephemeral_1h_input_tokens) => ({ ephemeral_5m_input_tokens, ephemeral_1h_input_tokens });

test('5-minute, 1-hour and unsplit cache writes are counted and weighed apart', (t) => {
  const path = transcript(t, [
    ['a', 'claude-opus-5-6', { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300, cache_creation: split(100, 200), output_tokens: 2 }],
    ['b', 'claude-opus-5-6', { cache_creation_input_tokens: 0, cache_creation: split(0, 50) }],
    ['c', 'claude-opus-5-6', { cache_creation_input_tokens: 40 }],
  ]);
  const r = json(path);
  const { cacheWrite, cacheWrite5m, cacheWrite1h, cacheWriteUnsplit, units } = r.root;
  assert.deepEqual({ cacheWrite, cacheWrite5m, cacheWrite1h, cacheWriteUnsplit }, { cacheWrite: 390, cacheWrite5m: 100, cacheWrite1h: 250, cacheWriteUnsplit: 40 });
  // 10 + 1000 x 0.05 + (100 + 40) x 1.25 + 250 x 2 + 2 x 5
  assert.equal(units, 745);
  assert.match(run(path).stdout, /Weights: https:\/\/platform\.claude\.com\S+, checked \d{4}-\d{2}-\d{2}/);
});

test('an unknown model is listed and adds no units; an all-zero one is not listed', (t) => {
  const path = transcript(t, [
    ['a', 'claude-next-9', { input_tokens: 7, output_tokens: 3 }],
    ['b', 'claude-sonnet-5-6', { input_tokens: 100 }],
    ['c', '<synthetic>', { input_tokens: 0, output_tokens: 0 }],
  ]);
  const r = json(path);
  assert.deepEqual(Object.keys(r.unknownModels), ['claude-next-9']);
  assert.equal(r.unknownModels['claude-next-9'].input, 7);
  assert.equal(r.root.input, 107, 'its tokens still count');
  assert.equal(r.root.units, 100);
  assert.equal(r.priceTable.date.length, 10);
  assert.match(run(path).stdout, /Unknown model, not in the units: claude-next-9: 1 turns; input 7,/);
});
