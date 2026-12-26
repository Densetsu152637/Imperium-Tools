// Invented fixtures for the forest tests (not a test file).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, TOOLS } from './helpers.mjs';

export const PLAN = path.join(TOOLS, 'plan.mjs');
export const env = { ...process.env, DOCTRINE_PLAN_DIR: '', IMPERIUM_PLAN_DIR: '' };
export const run = (dir, ...args) => spawnSync(process.execPath, [PLAN, ...args, '--plan', dir], { encoding: 'utf8', env });
export function good(dir, ...args) {
  const r = run(dir, ...args);
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}${r.stdout}`);
  return r.stdout;
}
export function bad(dir, ...args) {
  const r = run(dir, ...args);
  assert.notEqual(r.status, 0, `${args.join(' ')} should fail: ${r.stdout}`);
  return r.stderr;
}
export const revision = (dir) => good(dir, 'revision').trim().split('\n')[0];
export const edit = (dir, ...args) => good(dir, ...args, '--if-revision', revision(dir));

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const nodeOf = (dir, id) => readJson(path.join(dir, 'nodes', `${id.toLowerCase()}.json`));
/** Every file of a plan folder with its text, the lock aside. */
export function snapshot(dir) {
  const files = ['plan.json', ...fs.readdirSync(path.join(dir, 'nodes')).sort().map((f) => `nodes/${f}`)];
  return Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}

export const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
export const writeJson = (file, v) => fs.writeFileSync(file, `${JSON.stringify(stable(v), null, 2)}\n`);

export const node = (id, extra = {}) => ({
  id, title: `Task ${id}`, group: 'garden', kind: 'pr', status: 'pending', size: 'few-medium', security: false, securityReason: '', blockedReason: '',
  repos: ['example/orchard'], paths: [], depends: [], acceptance: [{ text: `${id} works`, done: false, origin: id }], aliases: [], issues: [], prs: [], notes: '', ...extra,
});

/**
 * A plan folder written directly. forests: { <forest>: [node IDs] }, each node its own tree unless the node says
 * otherwise. Without forests the plan is at schema `schema`.
 */
export function makePlan(nodes, { forests, schema = 1, gates = [], policy, pinned = {} } = {}) {
  const dir = makeTmp('forest-');
  fs.mkdirSync(path.join(dir, 'nodes'));
  const plan = { schema: forests ? 3 : schema, title: 'Orchard', groups: [{ id: 'garden', title: 'garden' }], gates, revisions: [], moves: [] };
  if (forests) {
    plan.forestBase = schema;
    plan.forests = Object.entries(forests).map(([id]) => ({ id, title: id, repo: 'example/orchard', pinned: id in pinned, ...(id in pinned ? { reason: pinned[id] } : {}) }));
  }
  writeJson(path.join(dir, 'plan.json'), plan);
  for (const n of nodes) {
    const forest = Object.entries(forests ?? {}).find(([, ids]) => ids.includes(n.id))?.[0];
    const { tree, ...plain } = n;
    writeJson(path.join(dir, 'nodes', `${n.id.toLowerCase()}.json`), forest ? { ...plain, forest, tree: tree ?? n.id } : plain);
  }
  if (policy) writeJson(path.join(dir, 'policy.json'), { schema: 1, ...policy });
  return dir;
}
