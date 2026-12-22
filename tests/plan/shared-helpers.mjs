// Real CLI processes on one shared plan folder (not a test file).
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, REPO_ROOT, rmTmp, TOOLS } from './helpers.mjs';
import { newNode } from '../../plugins/imperium-tools/tools/plan/schema.mjs';
import { nodeFile, stringify } from '../../plugins/imperium-tools/tools/plan/store.mjs';

export const NEW = path.join(TOOLS, 'plan.mjs');
export const OLD = path.join(REPO_ROOT, 'tests', 'compat', 'previous', 'plan.mjs');
/** The full size of the long tests: set IMPERIUM_PLAN_LONG_TESTS=1. */
export const LONG = process.env.IMPERIUM_PLAN_LONG_TESTS === '1';

/** Nothing of the caller's settings reaches a child, so the default lock wait applies. */
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(IMPERIUM|DOCTRINE)_PLAN_(?!OFFLINE)/.test(k)));

const reply = (code, stdout, stderr) => {
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  return { code, stdout, stderr, data: parse(stdout), error: parse(stderr.trim().split('\n').at(-1) ?? '') };
};

/** Run the tool as a process of its own. `--json` is added. */
export const cli = (dir, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [NEW, ...args, '--json', '--plan', dir], { env: { ...cleanEnv, IMPERIUM_PLAN_CACHE_DIR: `${dir}-cache` }, encoding: 'utf8', maxBuffer: 1 << 28 },
    (error, stdout, stderr) => resolve(reply(error ? error.code ?? -1 : 0, stdout, stderr)));
});
export const cliSync = (tool, dir, ...args) => {
  const r = spawnSync(process.execPath, [tool, ...args, '--json', '--plan', dir], { env: { ...cleanEnv, IMPERIUM_PLAN_CACHE_DIR: `${dir}-cache` }, encoding: 'utf8' });
  return reply(r.status, r.stdout, r.stderr);
};
export const good = (r) => { assert.equal(r.code, 0, r.stderr); return r.data; };

/** Write a plan folder with these nodes (fields of newNode; the rest is filled in) directly. */
export function plantAt(dir, nodes) {
  fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plan.json'), stringify({ schema: 1, title: 'Shared', groups: [{ id: 'default', title: 'default' }], gates: [], revisions: [], moves: [] }));
  for (const n of nodes) fs.writeFileSync(nodeFile(dir, n.id), stringify(newNode({ title: n.id, ...n })));
  return dir;
}
/** The same in a temporary folder of its own. */
export function plant(t, nodes) {
  const root = makeTmp('plan-shared-');
  t.after(() => rmTmp(root));
  return plantAt(path.join(root, 'plan'), nodes);
}
export const items = (origin, count) => Array.from({ length: count }, (_, i) => ({ text: `item ${i + 1}`, done: false, origin }));

/** A lock file whose owner has ended. */
export function deadLock(dir, ageSeconds = 0) {
  const owner = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
  const lock = path.join(dir, '.plan.lock');
  fs.writeFileSync(lock, `${owner.pid}-dead\n`);
  const at = new Date(Date.now() - ageSeconds * 1000);
  fs.utimesSync(lock, at, at);
  return owner.pid;
}
