// The two workflows, read as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { JOBS } from '../../.github/ci-scope.mjs';

const folder = new URL('../../.github/workflows/', import.meta.url);
const read = (name) => readFileSync(new URL(name, folder), 'utf8').replace(/\r\n/g, '\n');
const ci = read('ci.yml');
const release = read('release-check.yml');
const jobsOf = (workflow) => workflow.slice(workflow.indexOf('\njobs:\n'));
const jobBlock = (name) => jobsOf(ci).split(/\n(?=  [\w-]+:\n)/).find((block) => block.startsWith(`  ${name}:\n`)) ?? '';
const withoutComments = (workflow) => workflow.replace(/(^|\s)#.*$/gm, '$1');
/** The script of every `run:` step, on one line or in a block. */
const runScripts = (workflow) =>
  [...workflow.matchAll(/^( *)(?:- )?run:[ \t]*(\|\n(?:(?:\1 .*)?\n)+|.*\n)/gm)].map((match) => match[2]);

test('there are exactly the two workflows', () => {
  assert.deepEqual(readdirSync(folder).sort(), ['ci.yml', 'release-check.yml']);
});

test('every action is pinned to a full commit SHA', () => {
  for (const workflow of [ci, release]) {
    const uses = [...workflow.matchAll(/\buses:\s*(\S+)/g)].map((match) => match[1]);
    assert.ok(uses.length > 0);
    // One action from outside actions/: setup-uv, for the python job, at this commit only.
    for (const action of uses) assert.match(action, /^(actions\/[\w-]+@[0-9a-f]{40}|astral-sh\/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951)$/);
  }
});

test('the only permission is contents: read, and no secret is used', () => {
  for (const workflow of [ci, release]) {
    assert.match(workflow, /\npermissions:\n  contents: read\n(?=\S)/);
    assert.equal(workflow.match(/permissions:/g).length, 1);
    assert.doesNotMatch(workflow, /secrets\b|github\.token|GITHUB_TOKEN|:\s*write\b/);
  }
});

test('no expression is pasted into a script', () => {
  for (const workflow of [ci, release]) {
    const scripts = runScripts(workflow);
    assert.equal(scripts.length, workflow.match(/\brun:/g).length);
    for (const script of scripts) assert.ok(!script.includes('${{'), script);
  }
});

test('checkouts keep no credentials and every job has a time limit', () => {
  for (const workflow of [ci, release]) {
    assert.equal(workflow.match(/actions\/checkout@/g).length, workflow.match(/persist-credentials: false/g).length);
    const jobs = jobsOf(workflow).match(/^  [\w-]+:$/gm).length;
    const fixedLimits = workflow.match(/\n    timeout-minutes: \d+\n/g).length;
    assert.equal(fixedLimits, jobs - (workflow === ci ? 1 : 0));
  }
  assert.match(jobBlock('python'), /\n    timeout-minutes: \$\{\{ matrix\.os == 'windows-latest' && 60 \|\| 35 \}\}\n/);
});

test('the only push trigger is the temporary train branch filter', () => {
  assert.match(ci, /\n  workflow_dispatch:\n  push:\n    branches: \['train\/\*\*'\]\npermissions:/);
  assert.equal(ci.match(/^  push:/gm).length, 1);
});

test('the gate needs exactly the listed jobs and always runs', () => {
  const names = [...jobsOf(ci).matchAll(/^  ([\w-]+):$/gm)].map((match) => match[1]);
  assert.deepEqual(names, [...JOBS, 'gate']);
  assert.ok(jobBlock('gate').includes(`\n    needs: [${JOBS.join(', ')}]\n`));
  assert.match(jobBlock('gate'), /\n    if: \$\{\{ always\(\) \}\}\n/);
});

test('each job runs its check', () => {
  const lines = (block) => runScripts(`${block}\n`).flatMap((script) => script.split('\n').map((line) => line.trim())).filter((line) => line && line !== '|');
  assert.deepEqual(lines(jobBlock('scope')), ['node .github/ci-scope.mjs scope']);
  assert.deepEqual(lines(jobBlock('gate')), ['node .github/ci-scope.mjs gate']);
  assert.deepEqual(lines(jobBlock('repo')), [
    'if [[ -n "$RELEASE_REF" ]]; then',
    'node scripts/check-repo.mjs --release "${RELEASE_REF#release/}"',
    'else',
    'node scripts/check-repo.mjs',
    'fi',
  ]);
  for (const command of [
    'node scripts/check-repo.mjs --release "$VERSION"',
    'node --test "tests/**/*.test.mjs"',
    'node scripts/check-repo/release.mjs "$VERSION" > "$out/release-notes.md"',
  ]) {
    assert.ok(lines(release).includes(command), command);
  }
  assert.deepEqual(lines(jobBlock('node')), ['node .github/fetch-ast-grep.mjs', 'node --test "tests/**/*.test.mjs"']);
  assert.match(jobBlock('node'), /\n          IMPERIUM_REQUIRE_AST_GREP: '1'\n/);
  assert.doesNotMatch(jobBlock('node'), /continue-on-error|\n {8}if:/);
});

test('the tests run on the systems the scope decides', () => {
  assert.match(jobBlock('node'), /\n      fail-fast: false\n      matrix:\n        os: \$\{\{ fromJSON\(needs\.scope\.outputs\.os\) \}\}\n/);
  assert.match(jobBlock('node'), /run: node --test "tests\/\*\*\/\*\.test\.mjs"(\n|$)/);
  assert.match(jobBlock('node'), /\n          IMPERIUM_PLAN_LONG_TESTS: \$\{\{ needs\.scope\.outputs\.scope == 'full' && '1' \|\| '' \}\}\n/);
  assert.match(jobBlock('python'), /\n        os: \[ubuntu-latest, ubuntu-24\.04-arm, windows-latest, macos-latest\]\n/);
});

test('a retargeted pull request reruns, and same-head events do not cancel', () => {
  assert.match(ci, /\n    types: \[opened, synchronize, reopened, edited\]\n/);
  assert.match(ci, /\n  cancel-in-progress: >-\n    \$\{\{ github\.event_name == 'pull_request'\n        && \(github\.event\.action == 'synchronize' \|\| github\.event\.changes\.base != null\) \}\}\n/);
});

test('a pull request into a release train starts no run, and no other base is filtered out', () => {
  assert.match(ci, /\n  pull_request:\n    types: \[[^\]]+\]\n    branches-ignore: \['release\/\*\*'\]\n  workflow_dispatch:\n/);
});

test('the release check is manual and publishes nothing', () => {
  assert.match(release, /\non:\n  workflow_dispatch:\n/);
  assert.doesNotMatch(release, /\n  (push|pull_request|pull_request_target|schedule|release|workflow_run|workflow_call):/);
  const commands = withoutComments(release);
  assert.doesNotMatch(commands, /\bgh\s|\bgit\s+(tag|push|commit|branch)\b|\bcurl\b|\bwget\b|api\.github\.com/);
  assert.deepEqual(commands.match(/\bgit\s+\S+/g), ['git ls-files']);
});
