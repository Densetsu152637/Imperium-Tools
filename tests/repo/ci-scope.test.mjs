// The CI workflow's scope decision and final gate (.github/ci-scope.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOBS, SYSTEMS, checkGate, decideScope } from '../../.github/ci-scope.mjs';

const script = fileURLToPath(new URL('../../.github/ci-scope.mjs', import.meta.url));
const needsOf = (results) => Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }]));
const green = Object.fromEntries(JOBS.map((name) => [name, 'success']));
const run = (command, env) => spawnSync(process.execPath, [script, command], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '', ...env } });

test('only a pull request into release/** is cheap', () => {
  assert.equal(decideScope({ eventName: 'pull_request', baseRef: 'release/0.1.0' }), 'cheap');
  const full = [
    { eventName: 'pull_request', baseRef: 'main' },
    { eventName: 'pull_request', baseRef: '' },
    { eventName: 'pull_request' },
    { eventName: 'pull_request', baseRef: 'release/' },
    { eventName: 'pull_request', baseRef: 'releases/1' },
    { eventName: 'pull_request', baseRef: 'feature/release/1' },
    { eventName: 'push', baseRef: 'release/0.1.0' },
    { eventName: 'workflow_dispatch', baseRef: 'release/0.1.0' },
    { eventName: '', baseRef: '' },
    {},
    undefined,
  ];
  for (const input of full) assert.equal(decideScope(input), 'full', JSON.stringify(input));
  assert.deepEqual(SYSTEMS.cheap, ['ubuntu-latest']);
  assert.deepEqual(SYSTEMS.full, ['ubuntu-latest', 'windows-latest', 'macos-latest']);
});

// The gate takes no scope: the same rule holds in both lanes.
test('the gate fails on a failed, cancelled, skipped or missing job', () => {
  assert.ok(checkGate({ needs: needsOf(green) }).ok);
  for (const name of JOBS) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.ok(!checkGate({ needs: needsOf({ ...green, [name]: result }) }).ok, `${name} ${result}`);
    }
    const { [name]: _, ...rest } = green;
    assert.deepEqual(checkGate({ needs: needsOf(rest) }), { ok: false, error: [`${name}: missing`] });
  }
  assert.ok(!checkGate({ needs: needsOf({ ...green, added: 'skipped' }) }).ok);
  assert.ok(!checkGate({ needs: null }).ok);
});

test('the command line writes the outputs of both lanes and fails the gate closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  try {
    const routes = [
      ['pull_request', 'release/1.2.3', 'cheap'],
      ['pull_request', 'main', 'full'],
      ['push', '', 'full'],
    ];
    for (const [EVENT_NAME, BASE_REF, scope] of routes) {
      const output = join(dir, `${EVENT_NAME}-${scope}`);
      assert.equal(run('scope', { EVENT_NAME, BASE_REF, GITHUB_OUTPUT: output }).status, 0);
      assert.equal(readFileSync(output, 'utf8'), `scope=${scope}\nos=${JSON.stringify(SYSTEMS[scope])}\n`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(run('gate', { NEEDS: JSON.stringify(needsOf(green)) }).status, 0);
  const cancelled = run('gate', { NEEDS: JSON.stringify(needsOf({ ...green, python: 'cancelled' })) });
  assert.equal(cancelled.status, 1);
  assert.match(cancelled.stdout, /gate failed: python: cancelled/);
  for (const NEEDS of ['', 'not json', '{}', 'null']) assert.equal(run('gate', { NEEDS }).status, 1, NEEDS);
  for (const command of ['nope', 'constructor']) assert.equal(run(command, {}).status, 2, command);
});

test('the gate fails when the python job is missing or skipped', () => {
  const others = Object.fromEntries(Object.entries(green).filter(([name]) => name !== 'python'));
  assert.deepEqual(checkGate({ needs: needsOf(others) }), { ok: false, error: ['python: missing'] });
  assert.ok(!checkGate({ needs: needsOf({ ...others, python: 'skipped' }) }).ok);
});
