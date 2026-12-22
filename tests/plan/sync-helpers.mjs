// A plan folder, its policy and an invented GitHub for the tests of sync, complete and accept (not a test file).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { newNode } from '../../plugins/imperium-tools/tools/plan/schema.mjs';
import { nodeFile, stringify } from '../../plugins/imperium-tools/tools/plan/store.mjs';
import { fakeGitHub } from './fake-github.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';

export const NOW = new Date('2026-12-01T00:00:00Z');
export const must = (r) => { assert.ok(r.ok, r.error); return r.value; };
export const refused = (r, re) => { assert.equal(r.ok, false, `expected a refusal, got: ${r.value}`); assert.match(r.error, re); };

/** Every file under a folder as { path: text }. */
export const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f, 'utf8')]));

/** A plan made by `steps` (argument lists), with its own cache and state folder. `policy` null writes no policy file. */
export function makePlan(t, steps, { policy = { schema: 1, bases: { 'acme/api': ['main'], 'acme/lib': ['main'] } }, github = fakeGitHub() } = {}) {
  const tmp = makeTmp('plan-sync-');
  t.after(() => rmTmp(tmp));
  const dir = path.join(tmp, 'plan');
  const env = { IMPERIUM_PLAN_CACHE_DIR: path.join(tmp, 'cache'), IMPERIUM_PLAN_STATE_DIR: path.join(tmp, 'state') };
  let plan = null;
  const goWith = (runner, ...args) => run([...args, '--plan', dir], { now: NOW, env, lockWaitMs: 200, github: runner, ...plan?.options });
  const go = (...args) => goWith(github.run, ...args);
  const json = (...args) => JSON.parse(must(go(...args, '--json')));
  must(go('init', '--title', 'Invented plan'));
  for (const s of steps) must(go(...s));
  if (policy) fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy));
  plan = {
    options: {},
    dir, env, github, go, goWith, json, tmp,
    node: (id) => json('show', id),
    /** The present revision of a node, for --if-node. */
    rev: (id) => json('show', id).nodeRevision,
    doc: () => JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')),
    writeDoc: (doc) => fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(doc)),
    /** Write a node file directly, for plans too large to build with commands. */
    addNode: (fields) => fs.writeFileSync(nodeFile(dir, fields.id), stringify(newNode({ title: 'x', ...fields }))),
    revision: () => must(go('revision')),
    apply: () => go('sync', '--apply'),
    /** What a dry run says about one node. */
    stage: (id) => json('sync').stages.find((s) => s.id === id),
    ready: () => json('ready'),
  };
  return plan;
}

export const add = (id, ...more) => ['add', id, '--title', `Title of ${id}`, '--repo', 'acme/api', ...more];
