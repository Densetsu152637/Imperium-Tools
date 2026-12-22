// Shared by the view tests: made-up plans, the command runner and the data inside a written page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, makeTmp } from './helpers.mjs';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { loadPlan } from '../../plugins/imperium-tools/tools/plan/store.mjs';

export const CLI = path.join(TOOLS, 'plan.mjs');
export const VIEW = path.join(TOOLS, 'plan', 'view');

/** Temporary folders made so far; each test file removes them at its end. */
export const tmps = [];
export const tmp = () => {
  const d = makeTmp('doctrine-plan-view-');
  tmps.push(d);
  return d;
};

export const go = (dir, ...args) => run([...args, '--plan', dir], { now: new Date('2026-12-01T00:00:00Z'), lockWaitMs: 200 });
export const must = (r) => {
  assert.ok(r.ok, r.error);
  return r;
};
export const json = (dir, ...args) => JSON.parse(must(go(dir, ...args, '--json')).value);
export const refused = (r, re) => {
  assert.equal(r.ok, false, 'expected a refusal');
  assert.match(r.error, re);
};
export const add = (id, ...more) => ['add', id, '--title', `Title ${id}`, '--group', 'g', ...more];

export function seed(steps) {
  const dir = path.join(tmp(), 'plan');
  must(go(dir, 'init', '--title', 'Made-up plan'));
  for (const s of steps) must(go(dir, ...s));
  return dir;
}
export const load = (dir) => must(loadPlan(dir)).value;

/** Write the page outside any repository: { r (the command's result), html }. */
export const page = (dir, ...args) => {
  const out = path.join(tmp(), 'page.html');
  const r = must(go(dir, 'view', '--out', out, ...args));
  return { r, html: fs.readFileSync(out, 'utf8') };
};
export const embedded = (html) => /<script type="application\/json" id="plan-data">([^<]*)<\/script>/.exec(html)[1];
export const modelOf = (dir) => JSON.parse(embedded(page(dir).html));

/**
 * app: A done, B ready, C waits for B, D waits for C and for L. lib: L under way. No repository: E blocked, waits for D.
 * B spells its repository o/app; the alias map joins the spellings.
 */
export const mixed = () => seed([
  add('A', '--repo', 'app'), ['set', 'A', 'status', 'done'], add('B', '--repo', 'o/app', '--depends', 'A'),
  add('L', '--repo', 'lib'), ['set', 'L', 'status', 'in progress'],
  add('C', '--repo', 'app', '--depends', 'B'), add('D', '--repo', 'app', '--depends', 'C,L'),
  add('E', '--depends', 'D'), ['set', 'E', 'status', 'blocked', 'blocked-reason', 'no key'],
  ['repo', 'alias', 'o/app', 'app'], ['repo', 'alias', 'o/lib', 'lib'],
]);
