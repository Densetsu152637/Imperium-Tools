// What merge-check reads from GitHub. Every call is `gh api --method GET`; a failed or malformed answer throws.
import { execFileSync } from 'node:child_process';
import { isObject, programPath } from '../lib/helpers.mjs';
import { gitEnv } from '../plan/git.mjs';

const PAGES = 20;

/** Run gh; `{ ok, out }` with stdout on success or the error text on failure. */
export function realGh(args) {
  try {
    const out = execFileSync(programPath('gh'), args, {
      env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String(e.stderr || e.message).trim() };
  }
}

const expect = (value, good, what) => {
  if (!good(value)) throw new Error(`GitHub's answer for ${what} was not understood`);
  return value;
};

/** A run is a failure or cancellation in which no runner ever took the job. Skipped jobs never need one. */
export const neverRan = (job) =>
  ['failure', 'cancelled', 'startup_failure', 'timed_out'].includes(job.conclusion) && !job.runner_id && !job.steps?.length;

export const passed = (conclusion) => ['success', 'neutral', 'skipped'].includes(conclusion);

/** Everything decide() needs about the pull request at `o.head`. */
export function collect(o, gh) {
  const call = (path) => gh(['api', '--method', 'GET', `repos/${o.repo}/${path}`]);
  const parse = (r, path) => {
    if (!r.ok) throw new Error(`GitHub did not answer for ${path}: ${r.out.split('\n')[0]}`);
    try {
      return JSON.parse(r.out);
    } catch {
      throw new Error(`GitHub's answer for ${path} was not understood`);
    }
  };
  const get = (path) => parse(call(path), path);
  const list = (path, key) => {
    const all = [];
    for (let page = 1; page <= PAGES; page++) {
      const body = get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const items = expect(key ? body?.[key] : body, Array.isArray, path);
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw new Error(`the list at ${path} is too long to read`);
  };

  const pull = expect(get(`pulls/${o.pr}`), (p) => p?.head?.sha && p?.base?.ref && p?.state, 'the pull request');
  if (pull.head.sha !== o.head) return { pull };
  const base = encodeURIComponent(pull.base.ref);

  const checks = list(`commits/${o.head}/check-runs?filter=latest`, 'check_runs');
  const statuses = list(`commits/${o.head}/status`, 'statuses');
  const runs = list(`actions/runs?head_sha=${o.head}`, 'workflow_runs');

  // Only a run that did not pass can hold a job that never got a runner.
  const stuck = runs.filter((r) => r.status === 'completed' && !passed(r.conclusion))
    .flatMap((r) => list(`actions/runs/${r.id}/jobs?filter=latest`, 'jobs'))
    .filter(neverRan)
    .map((job) => ({ ...job, notes: list(`check-runs/${job.id}/annotations`).map((a) => String(a.message ?? '')) }));

  const branch = expect(get(`branches/${base}`), isObject, 'the base branch');
  const rulesPath = `rules/branches/${base}`;
  const answered = call(rulesPath);
  // A private repository on a free plan has no rulesets, and says so with an error.
  const rules = !answered.ok && answered.out.includes('Upgrade to GitHub Pro')
    ? [] : expect(parse(answered, rulesPath), Array.isArray, rulesPath);
  const required = [
    ...(branch.protection?.required_status_checks?.contexts ?? []),
    ...rules.filter((r) => r.type === 'required_status_checks')
      .flatMap((r) => r.parameters.required_status_checks.map((c) => c.context)),
  ];

  const open = o['max-open'] ? list('pulls?state=open').length : null;
  const baseRuns = expect(get(`actions/runs?branch=${base}&per_page=100`)?.workflow_runs, Array.isArray, 'the base runs');
  return { pull, checks, statuses, runs, stuck, required: [...new Set(required)], open, baseRuns };
}
