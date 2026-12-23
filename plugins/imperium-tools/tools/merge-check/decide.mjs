// The merge rules, from facts already read: `{ reasons, warnings }`, and any reason refuses.
import { passed } from './github.mjs';

/** The newest entry of each key; GitHub ids grow, so the highest id is the newest. */
const newest = (items, key) => {
  const byKey = new Map();
  for (const item of items) if (!(byKey.get(key(item))?.id > item.id)) byKey.set(key(item), item);
  return [...byKey.values()];
};

/**
 * The newest check runs, statuses and workflow runs of the head, each `{ name, done, result, id?, kind }`.
 * A newer run of a workflow and event replaces all of the older run's checks, including ones it has not created yet.
 */
function current({ checks, statuses, runs }) {
  const latest = newest(runs, (r) => `${r.workflow_id}/${r.event}`);
  const suites = new Map(runs.map((r) => [r.check_suite_id, `${r.workflow_id}/${r.event}`]));
  const replaced = new Set(runs.filter((r) => !latest.includes(r)).map((r) => r.check_suite_id));
  const live = checks.filter((c) => !replaced.has(c.check_suite?.id));
  const entry = (kind) => (c) => ({ kind, id: c.id, name: c.name, done: c.status === 'completed', result: c.conclusion });
  return [
    ...newest(live, (c) => `${suites.get(c.check_suite?.id) ?? `app ${c.app?.id}`}/${c.name}`).map(entry('check')),
    ...statuses.map((s) => ({ kind: 'status', name: s.context, done: s.state !== 'pending', result: s.state })),
    ...latest.map(entry('workflow')),
  ];
}

export function decide(o, facts, receipt) {
  const reasons = [];
  const warnings = [];
  const { pull } = facts;
  if (pull.state !== 'open') reasons.push('the pull request is not open');
  if (pull.draft) reasons.push('the pull request is a draft');
  if (pull.mergeable === false) reasons.push('the pull request has conflicts with its base');
  if (pull.head.sha !== o.head) return { reasons: [...reasons, `the head is ${pull.head.sha}, not ${o.head}`], warnings };

  const all = current(facts);
  const reported = all.filter((e) => e.kind !== 'workflow');
  if (!reported.length) reasons.push('no checks are reported for this head; an empty list is not green');

  // A job that never got a runner says nothing about the code.
  const stuck = new Set(facts.stuck.map((job) => job.id));
  const newestStuck = facts.stuck.filter((job) => reported.some((e) => e.id === job.id));
  for (const job of newestStuck) {
    const billing = job.notes.some((note) => /billing|spending limit|payments? (?:have )?failed/i.test(note));
    reasons.push(`cannot run here: ${billing ? 'billing block' : 'no runner'}: ${job.name}`);
  }
  if (newestStuck.length >= 2) reasons.push(`${newestStuck.length} jobs got no runner: stop and ask the owner`);
  for (const e of all) {
    // A workflow run that failed only because of such jobs is already explained.
    const explained = (e.kind === 'check' && stuck.has(e.id)) || (e.kind === 'workflow' && newestStuck.length && e.result === 'failure'
      && !reported.some((c) => c.done && !passed(c.result) && !stuck.has(c.id)));
    if (e.done && !passed(e.result) && !explained) reasons.push(`${e.result}: ${e.name}`);
  }

  const named = (name) => reported.filter((e) => e.name === name);
  const succeeded = (e) => e.done && e.result === 'success';
  for (const context of facts.required) {
    const found = named(context);
    if (!found.length || !found.every((e) => e.done && passed(e.result))) reasons.push(`required by the base branch: ${context}`);
  }

  // A gate the caller names is required whatever the class and evidence.
  for (const gate of o.gate) {
    const found = named(gate);
    if (!found.length) reasons.push(`gate not reported: ${gate}`);
    else if (found.some((e) => !e.done)) reasons.push(`not finished: ${gate}`);
    else if (!found.every(succeeded)) reasons.push(`gate did not succeed: ${gate}`);
  }

  const strict = o.class !== 'ordinary';
  if (strict || o.evidence === 'hosted-ci') {
    if (strict && !o.gate.length) reasons.push(`a ${o.class} pull request needs --gate <check name>`);
    // An ordinary pull request with a named gate waits for that gate only.
    if (strict || !o.gate.length) {
      for (const e of all) if (!e.done) reasons.push(`not finished: ${e.name}`);
      if (reported.length && reported.every((e) => e.done) && !reported.some(succeeded)) reasons.push('no check succeeded');
    }
  } else {
    if (!/^release\//.test(pull.base.ref)) {
      reasons.push(`local-proof covers an ordinary pull request into a release train, and the base is ${pull.base.ref}`);
    }
    if (!receipt) reasons.push('local-proof needs --proof-script and --receipt');
    else if (receipt.problem) reasons.push(`receipt not accepted: ${receipt.problem}`);
  }

  if (o['max-open'] && facts.open > Number(o['max-open'])) {
    warnings.push(`${facts.open} open pull requests, over the limit of ${o['max-open']}`);
  }
  const busy = facts.baseRuns.filter((r) => r.status !== 'completed' && r.head_sha !== o.head);
  if (busy.length) {
    warnings.push(`a run is in progress on ${pull.base.ref}: ${[...new Set(busy.map((r) => r.name))].join(', ')}; merging moves that branch`);
  }
  return { reasons: [...new Set(reasons)], warnings };
}
