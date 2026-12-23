import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture } from '../../plugins/imperium-tools/tools/context/core.mjs';
import { openScope } from '../../plugins/imperium-tools/tools/context/policy.mjs';
import { openStore } from '../../plugins/imperium-tools/tools/context/store.mjs';
import { REPO_ROOT, rmTmp } from './helpers.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const PADDING_LINES = 320;
const PADDING = 'trace scheduler tick completed without a state transition\n'.repeat(PADDING_LINES);
const ANSWER_LINE = PADDING_LINES + 1;
const PREVIEW_LIMIT_BYTES = 4_600;
const SEARCH_LIMIT = 5;

function fixtureEnv(t) {
  const temp = makeContextTmp('doctrine-context-quality-');
  t.after(() => rmTmp(temp));
  return { CODEX_HOME: temp };
}

function paddedLog(line) {
  return `${PADDING}${line}\n${PADDING}`;
}

function captureSource(env, toolUseId, text) {
  const saved = capture({
    cwd: REPO_ROOT,
    session_id: 'context-quality',
    tool_use_id: toolUseId,
    tool_name: 'Bash',
  }, text, env, 'codex');
  assert.ok(saved, `expected capture for ${toolUseId}`);
  return saved;
}

function withEvidence(env, key, useEvidence) {
  const scope = openScope(key, env, 'codex');
  assert.ok(scope, 'expected retrieval scope from capture');
  const evidence = openStore(scope);
  assert.ok(evidence, 'expected durable evidence store');
  try {
    useEvidence(evidence);
  } finally {
    evidence.close();
  }
}

function assertSourceLine(hit, expectedId, expectedLine) {
  assert.ok(hit, 'expected cited evidence');
  assert.equal(hit.id, expectedId);
  assert.ok(hit.start <= ANSWER_LINE && hit.end >= ANSWER_LINE, 'expected source line in the cited range');
  assert.equal(hit.text.split('\n')[ANSWER_LINE - hit.start], expectedLine);
}

test('retrieval recovers the hidden mid-log fact at its original line', (t) => {
  const env = fixtureEnv(t);
  const fact = 'Deployment handover: cedar-west was the selected recovery region.';
  const saved = captureSource(env, 'handover-log', paddedLog(fact));
  assert.doesNotMatch(saved.preview, /cedar-west/u);

  withEvidence(env, saved.key, (evidence) => {
    const [hit] = evidence.search('handover', SEARCH_LIMIT);
    assertSourceLine(hit, saved.id, fact);
    assertSourceLine(evidence.read(hit.id, hit.part), saved.id, fact);
    assert.deepEqual(evidence.search('unseen narwhal telescope', SEARCH_LIMIT), []);
  });
});

test('an exact identifier ranks above a substring hit while both remain retrievable', (t) => {
  const env = fixtureEnv(t);
  const related = 'export function oldcheckpointHydratorAdapter() { return null; }';
  const definition = 'export function checkpointHydrator() { return "resume"; }';
  const decoy = captureSource(env, 'related-code', paddedLog(related));
  const source = captureSource(env, 'current-code', paddedLog(definition));
  assert.equal(decoy.key, source.key);

  withEvidence(env, source.key, (evidence) => {
    const hits = evidence.search('checkpointHydrator', SEARCH_LIMIT);
    assertSourceLine(hits[0], source.id, definition);
    assertSourceLine(hits.find((hit) => hit.id === decoy.id), decoy.id, related);
  });
});

test('retrieval preserves an obsolete answer and the decision that explicitly supersedes it', (t) => {
  const env = fixtureEnv(t);
  const old = 'Decision R17: rollout ceiling 30 percent, approved in initial review.';
  const current = 'Decision R18: rollout ceiling 12 percent, supersedes R17 after capacity review.';
  const original = captureSource(env, 'rollout-initial', paddedLog(old));
  const revision = captureSource(env, 'rollout-revision', paddedLog(current));

  withEvidence(env, revision.key, (evidence) => {
    const hits = evidence.search('rollout ceiling', SEARCH_LIMIT);
    assertSourceLine(hits.find((hit) => hit.id === original.id), original.id, old);
    assertSourceLine(hits.find((hit) => hit.id === revision.id), revision.id, current);
  });
});

test('preview reports retained UTF-8 bytes and the framed output stays within its byte budget', (t) => {
  const env = fixtureEnv(t);
  const source = '台🌘'.repeat(3_000) + '段🙂'.repeat(3_000) + '継🔥'.repeat(3_000);
  const saved = captureSource(env, 'multibyte-log', source);
  // The fixture's characters are distinct from the framing. No preview syntax needs parsing.
  const excerpt = saved.preview.replace(/[^台🌘段🙂継🔥]/gu, '');
  const deliveredBytes = Buffer.byteLength(saved.preview, 'utf8');

  assert.match(excerpt, /台🌘/u);
  assert.match(excerpt, /継🔥/u);
  assert.doesNotMatch(saved.preview, /\uFFFD/u);
  assert.equal(saved.bytes, Buffer.byteLength(source, 'utf8'));
  assert.equal(saved.shownBytes, Buffer.byteLength(excerpt, 'utf8'));
  assert.ok(saved.shownBytes < deliveredBytes, 'expected framing to count in delivered bytes');
  assert.ok(deliveredBytes <= PREVIEW_LIMIT_BYTES);
  assert.ok(deliveredBytes < saved.bytes, 'expected this fixture to use fewer bytes after framing');
});
