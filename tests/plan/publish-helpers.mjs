// A live plan with a remote repository and an invented GitHub that other processes can share (not a test file).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { git, makeWorld } from './live-helpers.mjs';
import { NEW } from './shared-helpers.mjs';

export const BRANCH = 'plan/roadmap-batch';
/** The steps of publish, in order, as onStep names them. */
export const STEPS = ['publish locked', 'fetched', 'plan locked', 'merged', 'checked', 'committed', 'written', 'moved', 'plan released', 'pushed', 'pull request', 'cleaned'];

/** gh for `publish`: repo view, pr list, pr create, pr edit. Its state is a file: { visibility, pulls, calls, broken }. */
export function fakeGh(file) {
  const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return (args) => {
    const s = load();
    s.calls.push(args);
    const flag = (name) => args[args.indexOf(name) + 1];
    const done = (value) => { fs.writeFileSync(file, JSON.stringify(s)); return { ok: true, value }; };
    const kind = args.slice(0, 2).join(' ');
    if (s.broken?.includes(kind)) { done(); return { ok: false, error: 'gh: HTTP 500', stdout: '' }; }
    if (kind === 'repo view') return done(JSON.stringify({ visibility: s.visibility, defaultBranchRef: { name: s.defaultBranch ?? 'main' } }));
    if (kind === 'pr list') return done(JSON.stringify(s.pulls.filter((p) => p.state === 'open' && p.head === flag('--head')).map(({ number, url }) => ({ number, url }))));
    if (kind === 'pr edit') { Object.assign(s.pulls.find((p) => p.number === Number(args[2])), { title: flag('--title'), body: flag('--body') }); return done(''); }
    if (kind === 'pr create') {
      const number = s.pulls.length + 1;
      s.pulls.push({ number, url: `https://github.com/acme/plans/pull/${number}`, state: 'open', head: flag('--head'), base: flag('--base'), title: flag('--title'), body: flag('--body') });
      return done(`${s.pulls.at(-1).url}\n`);
    }
    throw new Error(`the fake does not know gh ${args.join(' ')}`);
  };
}

/** A world of live-helpers whose origin is a bare repository in the same temporary folder. `up` is a clone in which other people work. */
export function makePublishWorld(t, nodes) {
  const w = makeWorld(t, nodes);
  w.remote = path.join(w.path, 'remote.git');
  w.up = path.join(w.path, 'up');
  git(w.path, 'init', '-q', '--bare', '-b', 'main', w.remote);
  git(w.repo, 'config', `url.${w.remote.split(path.sep).join('/')}.insteadOf`, 'https://github.com/Acme/Plans.git');
  git(w.repo, 'config', 'user.name', 'T');
  git(w.repo, 'config', 'user.email', 't@example.com');
  git(w.repo, 'push', '-q', 'origin', 'main');
  git(w.path, 'clone', '-q', w.remote, w.up);
  w.ghFile = path.join(w.path, 'gh.json');
  fs.writeFileSync(w.ghFile, JSON.stringify({ visibility: 'PRIVATE', pulls: [], calls: [] }));
  const gh = fakeGh(w.ghFile);
  Object.assign(w, {
    gh: () => JSON.parse(fs.readFileSync(w.ghFile, 'utf8')),
    setGh: (change) => fs.writeFileSync(w.ghFile, JSON.stringify({ ...w.gh(), ...change })),
    publish: (args = [], opts = {}) => run(['publish', ...args, '--json', '--plan', '@roadmap', '--as', 'root'], { env: w.env, cwd: w.code, github: gh, ...opts }),
    good(args, opts) { const r = w.publish(args, opts); assert.ok(r.ok, r.error); return JSON.parse(r.value); },
    /** Names below the plan folder at a commit, with blob IDs. */
    at: (repo, commit) => Object.fromEntries(git(repo, 'ls-tree', '-r', commit, '--', 'docs/roadmap/').split('\n').filter(Boolean).map((l) => l.split(/\s+/)).map(([, , id, name]) => [name.slice(13), id])),
    onDisk: () => Object.fromEntries([...['plan.json', 'policy.json'].filter((f) => fs.existsSync(path.join(w.plan, f))), ...fs.readdirSync(path.join(w.plan, 'nodes')).map((f) => `nodes/${f}`)].map((f) => [f, git(w.liveDir, 'hash-object', path.join(w.plan, f))])),
    /** Somebody else changes the target branch. */
    upstream(change, message = 'theirs') {
      git(w.up, 'pull', '-q');
      change(path.join(w.up, 'docs', 'roadmap'));
      git(w.up, 'add', '-A');
      git(w.up, 'commit', '-qm', message);
      git(w.up, 'push', '-q');
    },
    /** GitHub squash-merges the open pull request, and deletes its branch unless told otherwise. */
    squash({ keepBranch = false } = {}) {
      git(w.up, 'fetch', '-q', '--prune');
      git(w.up, 'pull', '-q');
      git(w.up, 'merge', '-q', '--squash', `origin/${BRANCH}`);
      git(w.up, 'commit', '-qm', 'squashed');
      git(w.up, 'push', '-q');
      if (!keepBranch) git(w.up, 'push', '-q', 'origin', '--delete', BRANCH);
      w.setGh({ pulls: w.gh().pulls.map((p) => ({ ...p, state: 'merged' })) });
    },
    editUp: (id, fields) => w.upstream((dir) => {
      const file = path.join(dir, 'nodes', `${id.toLowerCase()}.json`);
      fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...fields }, null, 2)}\n`);
    }),
  });
  /** A publish in a process of its own. `act` is JavaScript that runs at `step`. */
  const script = (step, act) => `import { run } from ${JSON.stringify(pathToFileURL(NEW).href)};
import { fakeGh } from ${JSON.stringify(new URL('./publish-helpers.mjs', import.meta.url).href)};
const r = run(['publish', '--json', '--plan', '@roadmap', '--as', 'root'], { github: fakeGh(${JSON.stringify(w.ghFile)}), onStep: (name) => { if (name === ${JSON.stringify(step)}) { ${act} } } });
process.stdout.write(JSON.stringify({ ok: r.ok, error: r.error ?? null }));`;
  const nodeArgs = (step, act) => ['--input-type=module', '--eval', script(step, act)];
  /** Kill a publisher at a step. The locks it leaves are made older than the 30 seconds after which they are taken over. */
  w.killAt = (step) => {
    const r = spawnSync(process.execPath, nodeArgs(step, "process.kill(process.pid, 'SIGKILL'); for (;;);"), { cwd: w.code, env: w.env, encoding: 'utf8' });
    const old = new Date(Date.now() - 60000);
    const state = w.env.IMPERIUM_PLAN_STATE_DIR;
    const locks = [path.join(w.plan, '.plan.lock'), ...fs.readdirSync(state).filter((x) => x.endsWith('.lock')).map((x) => path.join(state, x))].filter((f) => fs.existsSync(f));
    for (const f of locks) fs.utimesSync(f, old, old);
    return { stdout: r.stdout, stderr: r.stderr, locks: locks.length };
  };
  w.startPublish = (more = {}, pauseMs = 4000) => new Promise((resolve) => {
    const child = spawn(process.execPath, nodeArgs('fetched', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${pauseMs});`), { cwd: w.code, env: { ...w.env, ...more } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(JSON.parse(out)));
  });
  return w;
}
