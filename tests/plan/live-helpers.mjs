// A plan repository, a code repository with worktrees, and real processes started in them (not a test file).
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, rmTmp } from './helpers.mjs';
import { run as runCommand } from '../../plugins/imperium-tools/tools/plan.mjs';
import { NEW, plantAt } from './shared-helpers.mjs';

export const NOW = '2026-12-01T00:00:00.000Z';
export const at = (minutes) => new Date(Date.parse(NOW) + minutes * 60000).toISOString();
export const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(IMPERIUM|DOCTRINE)_PLAN_(?!OFFLINE)|^GIT_/.test(k)));
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const reply = (code, stdout, stderr) => ({ code, stdout, stderr, data: parse(stdout), error: parse(stderr.trim().split('\n').at(-1) ?? '') });
/** The same answer as from a process of its own. */
function runHere(args, opts) {
  const r = runCommand(args, opts);
  const lines = (r.notes ?? []).map((n) => `note: ${n}`);
  return r.ok ? reply(r.code, r.value, lines.join('\n')) : reply(r.exit ?? (r.usage ? 2 : 1), '', [...lines, JSON.stringify({ ok: false, error: r.error, ...r.data })].join('\n'));
}
export const good = (r) => { assert.equal(r.code, 0, r.stderr); return r.data; };

/**
 * nodes are fields of newNode. options: { live: false } leaves out the live copy, { open: false } the reconcile;
 * { inProcess: {} } runs commands in this process, which is much faster, with these options of run.
 * Commands: w.root(...) as the coordinating session, w.in(folder, ...) from a folder, w.any(...) without a role.
 */
export function makeWorld(t, nodes, { live = true, open = true, inProcess = null } = {}) {
  const root = fs.realpathSync.native(makeTmp('plan-live-'));
  t.after(() => rmTmp(root));
  const repo = path.join(root, 'plans');
  const code = path.join(root, 'code');
  for (const r of [repo, code]) {
    fs.mkdirSync(r);
    git(r, 'init', '-q', '-b', 'main');
  }
  const source = path.join(repo, 'docs', 'roadmap');
  plantAt(source, nodes);
  fs.writeFileSync(path.join(code, 'readme.md'), 'code\n');
  for (const r of [repo, code]) { git(r, 'add', '-A'); git(r, 'commit', '-qm', 'start'); }
  git(repo, 'remote', 'add', 'origin', 'https://github.com/Acme/Plans.git');
  git(code, 'remote', 'add', 'origin', 'https://github.com/acme/api.git');
  const env = { ...cleanEnv, IMPERIUM_PLAN_STATE_DIR: path.join(root, 'state'), IMPERIUM_PLAN_CACHE_DIR: path.join(root, 'cache'), IMPERIUM_PLAN_NOW: NOW };
  const w = {
    root: null, path: root, repo, code, source, env, liveDir: path.join(root, 'live'),
    plan: path.join(root, 'live', 'docs', 'roadmap'),
    run(cwd, args, more = {}) {
      return inProcess ? runHere([...args, '--json'], { cwd, env: { ...env, ...more }, ...inProcess }) : w.spawned(cwd, args, more);
    },
    spawned(cwd, args, more = {}) {
      const r = spawnSync(process.execPath, [NEW, ...args, '--json'], { cwd, env: { ...env, ...more }, encoding: 'utf8' });
      return reply(r.status, r.stdout, r.stderr);
    },
    start: (cwd, args) => new Promise((resolve) => {
      execFile(process.execPath, [NEW, ...args, '--json'], { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28 }, (e, out, er) => resolve(reply(e ? e.code ?? -1 : 0, out, er)));
    }),
    in: (cwd, ...args) => w.run(cwd, args),
    any: (...args) => w.run(code, [...args, '--plan', '@roadmap']),
    /** A new worktree of the code repository. */
    tree(name) {
      const dir = path.join(root, 'trees', name);
      git(code, 'worktree', 'add', '-q', '-b', `node/${name}`, dir);
      return dir;
    },
    /** Claim a node for a new worktree, and return that folder. */
    claim(id, name = id.toLowerCase()) {
      const dir = w.tree(name);
      good(w.root('claim', 'take', id, '--worktree', dir, '--holder', `agent-${name}`));
      return dir;
    },
    node: (id) => good(w.any('show', id)),
    file: (id) => fs.readFileSync(path.join(w.plan, 'nodes', `${id.toLowerCase()}.json`), 'utf8'),
  };
  w.root = (...args) => w.run(code, [...args, '--plan', '@roadmap', '--as', 'root']);
  if (live) good(w.run(repo, ['live', 'init', '--plan', source, '--name', 'roadmap', '--dir', w.liveDir, '--base', 'main']));
  if (live && open) good(w.root('claim', 'reconcile', '--free', 'rest'));
  return w;
}

/** The graph is still unchanged. A normal owning read could recover by removing this journal and its temp file. */
export function writeUndoJournal(dir, node = 'nodes/a.json') {
  const temp = `${node}.12345.0.tmp`;
  const before = fs.readFileSync(path.join(dir, node));
  const after = Buffer.from(`${before.toString().trim()}\n\n`);
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(dir, temp), after);
  fs.writeFileSync(path.join(dir, '.plan.txn.json'), JSON.stringify({
    format: 1, files: [{ path: node, temp, before: digest(before), after: digest(after) }],
  }));
}

/** Every file below a folder with its bytes, for before and after comparisons. */
export const filesIn = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath, e.name)).filter((f) => !f.includes('.plan.lock')).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f).toString('base64')]));

/**
 * Another repository, and an environment that points at it in every way Git knows, as a hook of that repository would.
 * Returns { dir, env, look() }; look() is everything in it, for before and after.
 */
export function makeBystander(folder) {
  const dir = path.join(folder, 'bystander');
  fs.mkdirSync(path.join(dir, 'docs', 'roadmap'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'docs', 'roadmap', 'plan.json'), '{}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'theirs');
  const gitDir = path.join(dir, '.git');
  const env = {
    GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: dir, GIT_IMPLICIT_WORK_TREE: '1', GIT_PREFIX: 'docs/', GIT_INDEX_FILE: path.join(gitDir, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(gitDir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, 'objects'), GIT_NAMESPACE: 'theirs',
    GIT_CONFIG: path.join(gitDir, 'config'), GIT_CONFIG_PARAMETERS: "'remote.origin.url'='https://github.com/acme/other.git'",
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.url', GIT_CONFIG_VALUE_0: 'https://github.com/acme/other.git',
    GIT_SHALLOW_FILE: path.join(gitDir, 'shallow'), GIT_GRAFT_FILE: path.join(gitDir, 'grafts'), GIT_REPLACE_REF_BASE: 'refs/theirs/', GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
  };
  return { dir, env, look: () => filesIn(dir) };
}
