// merge-check against made-up GitHub answers: what it refuses, what it prints, and that it only reads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../../plugins/imperium-tools/tools/merge-check.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const folder = mkdtempSync(join(tmpdir(), 'merge-check-'));
after(() => rmSync(folder, { recursive: true, force: true }));

// A made-up local-proof script: `verify <file> --head <sha>` accepts a file that holds that sha.
const script = join(folder, 'proof.mjs');
writeFileSync(script, `import { readFileSync } from 'node:fs';
const [mode, file, , head] = process.argv.slice(2);
const ok = mode === 'verify' && readFileSync(file, 'utf8') === head;
console.log(ok ? 'accepted' : 'not accepted: the receipt is for another commit');
process.exitCode = ok ? 0 : 1;
`);
const receipt = join(folder, 'receipt.txt');
writeFileSync(receipt, HEAD);
const stale = join(folder, 'stale.txt');
writeFileSync(stale, OTHER);

const run = (id, name, status, conclusion, suite = 1) =>
  ({ id, name, status, conclusion, check_suite: { id: suite }, app: { id: 15368, slug: 'github-actions' } });
const workflow = (id, status, conclusion, more = {}) =>
  ({ id, name: 'CI', workflow_id: 7, event: 'pull_request', check_suite_id: id, head_sha: HEAD, status, conclusion, ...more });
const green = () => [run(1, 'gate', 'completed', 'success'), run(2, 'tests', 'completed', 'success')];
const queued = () => [run(1, 'gate', 'queued', null), run(2, 'tests', 'queued', null)];
const pullRequest = (more = {}) =>
  ({ number: 5, state: 'open', draft: false, mergeable: true, head: { sha: HEAD }, base: { ref: 'release/0.2.0' }, ...more });

/** A GitHub that answers from `world` and records every command it is asked to run. */
function github(world = {}) {
  const w = {
    pull: pullRequest(), checks: green(), runs: [workflow(1, 'completed', 'success')], statuses: [], jobs: {},
    annotations: {}, required: [], rules: [], open: 1, baseRuns: [], ...world,
  };
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const url = new URL(args.at(-1), 'https://api.invalid/');
    const path = url.pathname.replace('/repos/o/r/', '');
    const page = Number(url.searchParams.get('page') ?? 1);
    const some = (list) => list.slice((page - 1) * 100, page * 100);
    const listed = (key, list) => answer({ total_count: list.length, [key]: some(list) });
    const answer = (value) => ({ ok: true, out: JSON.stringify(value) });
    let m;
    if (w.down?.test(path)) return { ok: false, out: 'error connecting to api.github.com' };
    if (path === 'pulls/5') return answer(w.pull);
    if (path === 'pulls') return answer(some(Array.from({ length: w.open }, (_, i) => ({ number: i }))));
    if (path === `commits/${HEAD}/check-runs`) return listed('check_runs', w.checks);
    if (path === `commits/${HEAD}/status`) return listed('statuses', w.statuses);
    if (path === 'actions/runs') return listed('workflow_runs', url.searchParams.has('head_sha') ? w.runs : w.baseRuns);
    if ((m = /^actions\/runs\/(\d+)\/jobs$/.exec(path))) return listed('jobs', w.jobs[m[1]] ?? []);
    if ((m = /^check-runs\/(\d+)\/annotations$/.exec(path))) return answer(w.annotations[m[1]] ?? []);
    if (path.startsWith('branches/')) return answer({ protection: { required_status_checks: { contexts: w.required } } });
    if (path.startsWith('rules/branches/')) return w.rulesError ? { ok: false, out: w.rulesError } : answer(w.rules);
    return { ok: false, out: `HTTP 404 ${path}` };
  };
  return { gh, calls };
}

const PROOF = ['--proof-script', script, '--receipt', receipt];
function check(world, { cls = 'ordinary', evidence = 'local-proof', more = [] } = {}) {
  const fake = github(world);
  const argv = ['5', '--repo', 'o/r', '--head', HEAD, '--class', cls, '--evidence', evidence,
    ...(evidence === 'local-proof' ? PROOF : []), ...more, '--json'];
  const r = main(argv, { gh: fake.gh });
  return { code: r.code, out: r.out, ...JSON.parse(r.out), calls: fake.calls };
}
const GATE = ['--gate', 'gate'];
const refusedFor = (r, pattern) => {
  assert.equal(r.code, 1, r.out);
  assert.equal(r.verdict, 'refused');
  assert.equal(r.command, null);
  assert.match(r.reasons.join('\n'), pattern);
};

test('a valid receipt and queued checks may merge under local-proof and may not under hosted-ci', () => {
  const world = { checks: queued(), runs: [workflow(1, 'queued', null)] };
  const local = check(world);
  assert.equal(local.code, 0, local.out);
  assert.equal(local.command, `gh pr merge 5 --repo o/r --merge --match-head-commit ${HEAD}`);
  refusedFor(check(world, { evidence: 'hosted-ci' }), /not finished: gate/);
  refusedFor(check(world, { evidence: 'hosted-ci', more: GATE }), /not finished: gate/);
});

test('green checks may merge under hosted-ci, with the merge method asked for', () => {
  const r = check({}, { evidence: 'hosted-ci', more: ['--method', 'squash'] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.command, /--squash --match-head-commit a{40}$/);
});

test('under hosted-ci a named gate is enough for an ordinary pull request', () => {
  const checks = [run(1, 'gate', 'completed', 'success'), run(2, 'tests', 'in_progress', null)];
  const world = { checks, runs: [workflow(1, 'in_progress', null)] };
  assert.equal(check(world, { evidence: 'hosted-ci', more: GATE }).code, 0);
  refusedFor(check(world, { evidence: 'hosted-ci' }), /not finished: tests/);
});

test('a named gate is required under every class and evidence', () => {
  const tests = run(2, 'tests', 'completed', 'success');
  const cases = [
    [[run(1, 'gate', 'queued', null), tests], /not finished: gate/],
    [[tests], /gate not reported: gate/],
    [[run(1, 'gate', 'completed', 'failure'), tests], /gate did not succeed: gate/],
    [[run(1, 'gate', 'completed', 'skipped'), tests], /gate did not succeed: gate/],
  ];
  for (const cls of ['ordinary', 'security', 'train']) {
    for (const evidence of ['local-proof', 'hosted-ci']) {
      for (const [checks, pattern] of cases) refusedFor(check({ checks }, { cls, evidence, more: GATE }), pattern);
    }
  }
  assert.equal(check({}, { more: GATE }).code, 0);
});

test('an old green gate does not stand for a newer run that has not created it yet', () => {
  const world = {
    checks: [run(1, 'gate', 'completed', 'success', 1), run(2, 'tests', 'in_progress', null, 2)],
    runs: [workflow(1, 'completed', 'success'), workflow(2, 'in_progress', null)],
    required: ['gate'],
  };
  for (const evidence of ['local-proof', 'hosted-ci']) {
    const r = check(world, { evidence, more: GATE });
    refusedFor(r, /gate not reported: gate/);
    assert.match(r.reasons.join('\n'), /required by the base branch: gate/);
  }
});

test('an old failed check absent from a newer green run does not refuse', () => {
  const world = {
    checks: [run(1, 'tests', 'completed', 'cancelled', 1), run(2, 'gate', 'completed', 'success', 2)],
    runs: [workflow(1, 'completed', 'cancelled'), workflow(2, 'completed', 'success')],
  };
  for (const cls of ['ordinary', 'security', 'train']) {
    for (const evidence of ['local-proof', 'hosted-ci']) {
      const r = check(world, { cls, evidence, more: GATE });
      assert.equal(r.code, 0, r.out);
    }
  }
});

test('checks of another workflow or event, or of another app, stay current beside a newer run', () => {
  const app = { ...run(3, 'scan', 'completed', 'failure', 99), app: { id: 2, slug: 'scanner' } };
  refusedFor(check({ checks: [...green(), app] }), /failure: scan/);
  const world = {
    checks: [run(1, 'tests', 'completed', 'failure', 1), run(2, 'gate', 'completed', 'success', 2)],
    runs: [workflow(1, 'completed', 'failure', { event: 'push' }), workflow(2, 'completed', 'success')],
  };
  refusedFor(check(world), /failure: tests/);
});

for (const evidence of ['local-proof', 'hosted-ci']) {
  test(`${evidence}: an empty check list, a wrong head and a reported failure are refused`, () => {
    refusedFor(check({ checks: [], runs: [] }, { evidence }), /no checks/);
    refusedFor(check({ pull: pullRequest({ head: { sha: OTHER } }) }, { evidence }), /head is b{40}/);
    refusedFor(check({ checks: [run(1, 'gate', 'completed', 'failure')] }, { evidence }), /failure: gate/);
    refusedFor(check({ statuses: [{ context: 'external', state: 'error' }] }, { evidence }), /error: external/);
    refusedFor(check({ runs: [workflow(1, 'completed', 'startup_failure')] }, { evidence }), /startup_failure: CI/);
  });

  test(`${evidence}: a cancelled newest run is refused, a cancelled older one is not`, () => {
    const world = (older, newer) => ({
      checks: [run(1, 'gate', 'completed', older, 1), run(2, 'gate', 'completed', newer, 2)],
      runs: [workflow(1, 'completed', older), workflow(2, 'completed', newer)],
    });
    refusedFor(check(world('success', 'cancelled'), { evidence }), /cancelled: gate/);
    const r = check(world('cancelled', 'success'), { evidence });
    assert.equal(r.code, 0, r.out);
  });

  test(`${evidence}: a billing block and a missing runner cannot run here`, () => {
    const job = (id, name) => ({ id, name, conclusion: 'failure', status: 'completed', runner_id: 0, steps: [] });
    const world = (jobs, annotations = {}) => ({
      checks: jobs.map((j) => run(j.id, j.name, 'completed', j.conclusion)),
      runs: [workflow(1, 'completed', 'failure')],
      jobs: { 1: jobs },
      annotations,
    });
    const billing = { 1: [{ message: 'The job was not started because your spending limit needs to be increased.' }] };
    refusedFor(check(world([job(1, 'gate')], billing), { evidence }), /cannot run here: billing block: gate/);
    const one = check(world([job(1, 'gate')]), { evidence });
    refusedFor(one, /cannot run here: no runner: gate/);
    assert.doesNotMatch(one.reasons.join('\n'), /ask the owner|failure: gate/);
    refusedFor(check(world([job(1, 'gate'), job(2, 'tests')]), { evidence }), /stop and ask the owner/);
  });

  test(`${evidence}: a security or train pull request needs the named gate and every run finished`, () => {
    for (const cls of ['security', 'train']) {
      const at = { cls, evidence, more: GATE };
      refusedFor(check({}, { cls, evidence }), /--gate/);
      refusedFor(check({ checks: queued() }, at), /not finished: gate/);
      refusedFor(check({ checks: [run(2, 'tests', 'completed', 'success')] }, at), /gate not reported: gate/);
      refusedFor(check({ checks: [run(1, 'gate', 'completed', 'skipped'), green()[1]] }, at), /gate did not succeed: gate/);
      refusedFor(check({ runs: [workflow(1, 'queued', null)] }, at), /not finished: CI/);
      const r = check({}, at);
      assert.equal(r.code, 0, r.out);
    }
  });
}

test('local-proof needs a receipt for the exact head, on a pull request into a train', () => {
  refusedFor(check({}, { more: ['--receipt', stale] }), /receipt not accepted: .*another commit/);
  refusedFor(check({}, { more: ['--proof-script', join(folder, 'none.mjs')] }), /receipt not accepted/);
  const fake = github();
  const none = main(['5', '--repo', 'o/r', '--head', HEAD, '--class', 'ordinary', '--evidence', 'local-proof'], { gh: fake.gh });
  assert.equal(none.code, 1);
  assert.match(none.out, /--proof-script and --receipt/);
  const intoMain = { pull: pullRequest({ base: { ref: 'main' } }) };
  refusedFor(check(intoMain), /into a release train/);
  assert.equal(check(intoMain, { evidence: 'hosted-ci' }).code, 0);
});

test('a check that branch protection or a ruleset requires is waited for under local-proof', () => {
  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'lint' }] } }];
  refusedFor(check({ required: ['gate'], checks: queued() }), /required by the base branch: gate/);
  refusedFor(check({ rules }), /required by the base branch: lint/);
  assert.equal(check({ required: ['gate'] }).code, 0);
  assert.equal(check({ rulesError: 'gh: Upgrade to GitHub Pro or make this repository public (HTTP 403)' }).code, 0);
});

test('a closed, draft or conflicting pull request is refused', () => {
  refusedFor(check({ pull: pullRequest({ state: 'closed' }) }), /not open/);
  refusedFor(check({ pull: pullRequest({ draft: true }) }), /draft/);
  refusedFor(check({ pull: pullRequest({ mergeable: false }) }), /conflicts/);
});

test('the open pull request limit and a run in progress on the base are warnings', () => {
  const r = check({ open: 120, baseRuns: [{ name: 'Full', status: 'in_progress', head_sha: OTHER }] }, { more: ['--max-open', '32'] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.warnings.join('\n'), /120 open pull requests.*limit of 32/);
  assert.match(r.warnings.join('\n'), /in progress on release\/0\.2\.0: Full/);
  assert.deepEqual(check({ open: 3 }, { more: ['--max-open', '32'] }).warnings, []);
});

test('every GitHub call is a read', () => {
  const job = { id: 1, name: 'gate', conclusion: 'failure', runner_id: 0, steps: [] };
  const calls = [
    ...check({ required: ['gate'] }, { more: ['--max-open', '1'] }).calls,
    ...check({ checks: [run(1, 'gate', 'completed', 'failure')], runs: [workflow(1, 'completed', 'failure')], jobs: { 1: [job] } }).calls,
  ];
  assert.ok(calls.length > 12);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET'], args.join(' '));
    assert.equal(args.length, 4, args.join(' '));
    assert.match(args[3], /^repos\/o\/r\//);
  }
});

test('anything GitHub does not answer is unknown, never a yes', () => {
  for (const down of [/^pulls\/5$/, /check-runs$/, /status$/, /^actions\/runs$/, /^branches\//, /^rules\//]) {
    const r = check({ down });
    assert.equal(r.code, 3, `${down} ${r.out}`);
    assert.equal(r.verdict, 'unknown');
    assert.equal(r.command, null);
  }
  const argv = ['5', '--repo', 'o/r', '--head', HEAD, '--class', 'train', '--evidence', 'hosted-ci'];
  for (const out of ['<html>', '{}']) {
    const r = main(argv, { gh: () => ({ ok: true, out }) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /^unknown/);
  }
});

test('lists longer than one page are read to the end', () => {
  const checks = Array.from({ length: 101 }, (_, i) => run(i + 1, `t${i}`, 'completed', i === 100 ? 'failure' : 'success'));
  refusedFor(check({ checks }), /failure: t100/);
});

test('names from GitHub are printed without control characters', () => {
  const r = check({ checks: [run(1, 'a\u001b[2J\nmay merge', 'completed', 'failure')] });
  assert.ok(r.reasons.length > 0 && r.reasons.every((reason) => !/[\u0000-\u001f]/.test(reason)), r.out);
});

test('wrong usage exits 2 without asking GitHub', () => {
  const good = ['5', '--repo', 'o/r', '--head', HEAD, '--class', 'ordinary', '--evidence', 'hosted-ci'];
  const change = (flag, value) => good.map((word, i) => (good[i - 1] === flag ? value : word));
  const bad = [[], good.slice(1), change('--head', 'abc123'), change('--class', 'other'), change('--evidence', 'none'),
    change('--repo', 'o/r/x'), change('--repo', '../r'), [...good, '--max-open', 'x'], [...good, '--method', 'force'], [...good, '--yes']];
  for (const argv of bad) assert.equal(main(argv, { gh: () => assert.fail('asked GitHub') }).code, 2, argv.join(' '));
});

test('run as a program: help exits 0, and with no gh the answer is unknown', () => {
  const tool = fileURLToPath(new URL('../../plugins/imperium-tools/tools/merge-check.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const cli = (args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', env: { ...env, PATH: folder } });
  assert.equal(cli(['--help']).status, 0);
  const r = cli(['5', '--repo', 'o/r', '--head', HEAD, '--class', 'ordinary', '--evidence', 'hosted-ci']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^unknown: .*gh was not found/);
});
