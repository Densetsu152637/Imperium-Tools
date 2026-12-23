// A live plan with a remote repository and an invented GitHub that other processes can share (not a test file).
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { filesIn, git, good, makeWorld } from './live-helpers.mjs';
import { NEW } from './shared-helpers.mjs';

export const BRANCH = 'plan/roadmap-batch';
/** The steps of publish, in order, as onStep names them. */
export const STEPS = ['publish locked', 'fetched', 'plan locked', 'merged', 'checked', 'committed', 'written', 'moved', 'plan released', 'pushed', 'pull request'];

/** The ID that Git gives the content of a file. Computed here, because a process for each file takes most of the time on Windows. */
function blobId(file) {
  const text = Buffer.from(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
  return createHash('sha1').update(`blob ${text.length}\0`).update(text).digest('hex');
}
let gitStarts = 0;
const { execFileSync } = childProcess;
childProcess.execFileSync = (file, ...rest) => { if (/(^|[\\/])git(\.exe)?$/i.test(file)) gitStarts += 1; return execFileSync(file, ...rest); };
syncBuiltinESMExports();
/** How many Git processes this process has started, those of the tool included. */
export const gitCount = () => gitStarts;

export const refs = (w) => git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/plan/batches/').split('\n').filter(Boolean);
export const tip = (w) => git(w.remote, 'rev-parse', BRANCH);
export const note = (w, id, text) => good(w.root('set', id, '--note', text));
/** Everything that must not move when publish stops: files, HEAD, refs here and there. */
export const state = (w) => [filesIn(w.plan), git(w.liveDir, 'rev-parse', 'HEAD'), refs(w), git(w.remote, 'for-each-ref'), w.gh().pulls];

/** The arguments that answer what publish asked. */
export const answerTo = (r, take) => [...[take].flat().flatMap((t) => ['--take', t]), '--digest', r.data.digest];

/** gh for `publish`: repo view, pr list, pr create, pr edit. Its state is a file: { visibility, pulls, calls, broken }. */
export function fakeGh(file) {
  const load = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return (args) => {
    const s = load();
    const named = args[0] === 'repo' ? args[2] : args[args.indexOf('--repo') + 1];
    if (named !== 'github.com/acme/plans') throw new Error(`gh was asked about ${named}`);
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

/** A world of live-helpers whose origin is a bare repository in the same temporary folder. `up` is where other
 * people work: a worktree of the bare repository, so that a commit there is on its main at once. */
export function makePublishWorld(t, nodes) {
  const inProcess = {};
  const w = makeWorld(t, nodes, { inProcess });
  w.remote = path.join(w.path, 'remote.git');
  w.up = path.join(w.path, 'up');
  git(w.path, 'init', '-q', '--bare', '-b', 'main', w.remote);
  git(w.repo, 'config', 'user.name', 'T');
  git(w.repo, 'config', 'user.email', 't@example.com');
  git(w.repo, 'push', '-q', w.remote, 'main:main');
  git(w.remote, 'worktree', 'add', '-q', w.up, 'main');
  w.ghFile = path.join(w.path, 'gh.json');
  fs.writeFileSync(w.ghFile, JSON.stringify({ visibility: 'PRIVATE', pulls: [], calls: [] }));
  const gh = fakeGh(w.ghFile);
  // The address of origin stays https://github.com/Acme/Plans.git, but publish is told that it leads to the bare repository.
  w.origin = { repo: 'acme/plans', fetch: w.remote, push: w.remote };
  Object.assign(inProcess, { github: gh, originOf: () => ({ ok: true, value: w.origin }) });
  Object.assign(w, {
    gh: () => JSON.parse(fs.readFileSync(w.ghFile, 'utf8')),
    setGh: (change) => fs.writeFileSync(w.ghFile, JSON.stringify({ ...w.gh(), ...change })),
    publish: (args = [], opts = {}) => run(['publish', ...args, '--json', '--plan', '@roadmap', '--as', 'root'], { env: w.env, cwd: w.code, ...inProcess, ...opts }),
    good(args, opts) { const r = w.publish(args, opts); assert.ok(r.ok, r.error); return JSON.parse(r.value); },
    /** Publish has to stop with a question about exactly these IDs, and change nothing. Returns { error, data }. */
    asks(...ids) {
      const before = state(w);
      const r = w.publish();
      assert.deepEqual([r.exit, r.data?.code, r.data?.ids], [5, 'publish-conflict', ids], r.error ?? r.value);
      assert.deepEqual(state(w), before);
      return r;
    },
    /** Let publish ask, and answer: 'main', or ['main=A', 'live=B']. */
    answer: (take, opts) => w.good(answerTo(w.publish(), take), opts),
    /** Names below the plan folder at a commit, with blob IDs. */
    at: (repo, commit) => Object.fromEntries(git(repo, 'ls-tree', '-r', commit, '--', 'docs/roadmap/').split('\n').filter(Boolean).map((l) => l.split(/\s+/)).map(([, , id, name]) => [name.slice(13), id])),
    onDisk: () => Object.fromEntries([...['plan.json', 'policy.json'].filter((f) => fs.existsSync(path.join(w.plan, f))), ...fs.readdirSync(path.join(w.plan, 'nodes')).map((f) => `nodes/${f}`)].map((f) => [f, blobId(path.join(w.plan, f))])),
    /** Somebody else changes the target branch. */
    upstream(change, message = 'theirs') {
      git(w.up, 'reset', '-q', '--hard');
      change(path.join(w.up, 'docs', 'roadmap'));
      git(w.up, 'add', '-A');
      git(w.up, 'commit', '-qm', message);
    },
    /** GitHub squash-merges the open pull request, and deletes its branch unless told otherwise. */
    squash({ keepBranch = false } = {}) {
      const tree = git(w.remote, 'merge-tree', '--write-tree', 'main', BRANCH);
      git(w.remote, 'update-ref', 'refs/heads/main', git(w.remote, 'commit-tree', tree, '-p', 'main', '-m', 'squashed'));
      if (!keepBranch) git(w.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
      w.setGh({ pulls: w.gh().pulls.map((p) => (p.state === 'open' ? { ...p, state: 'merged' } : p)) });
    },
    editUp: (id, fields) => w.upstream((dir) => {
      const file = path.join(dir, 'nodes', `${id.toLowerCase()}.json`);
      fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...fields }, null, 2)}\n`);
    }),
  });
  /** A publish in a process of its own. `act` is JavaScript that runs at `step`. */
  const script = (step, act, args) => `import { run } from ${JSON.stringify(pathToFileURL(NEW).href)};
import { fakeGh } from ${JSON.stringify(new URL('./publish-helpers.mjs', import.meta.url).href)};
const r = run(${JSON.stringify(['publish', ...args, '--json', '--plan', '@roadmap', '--as', 'root'])}, { github: fakeGh(${JSON.stringify(w.ghFile)}), originOf: () => ({ ok: true, value: ${JSON.stringify(w.origin)} }), onStep: (name) => { if (name === ${JSON.stringify(step)}) { ${act} } } });
process.stdout.write(JSON.stringify({ ok: r.ok, error: r.error ?? null }));`;
  const nodeArgs = (step, act, args = []) => ['--input-type=module', '--eval', script(step, act, args)];
  /** Kill a publisher at a step. The locks it leaves are made older than the 30 seconds after which they are taken over. */
  w.killAt = (step, args) => {
    const r = spawnSync(process.execPath, nodeArgs(step, "process.kill(process.pid, 'SIGKILL'); for (;;);", args), { cwd: w.code, env: w.env, encoding: 'utf8' });
    const old = new Date(Date.now() - 60000);
    const state = w.env.IMPERIUM_PLAN_STATE_DIR;
    const locks = [path.join(w.plan, '.plan.lock'), ...fs.readdirSync(state).filter((x) => x.endsWith('.lock')).map((x) => path.join(state, x))].filter((f) => fs.existsSync(f));
    for (const f of locks) fs.utimesSync(f, old, old);
    return { stdout: r.stdout, stderr: r.stderr, locks: locks.length };
  };
  w.startPublish = (more = {}, pauseMs = 4000, args = []) => new Promise((resolve) => {
    const child = spawn(process.execPath, nodeArgs('fetched', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${pauseMs});`, args), { cwd: w.code, env: { ...w.env, ...more } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(JSON.parse(out)));
  });
  return w;
}

/**
 * Kill a publisher at each of these steps, and publish again. One world serves all of them: each round ends with a merge that
 * deletes the branch, so the next one starts afresh.
 */
export async function killRounds(t, steps) {
  const w = makePublishWorld(t, [{ id: 'A' }, { id: 'B' }, { id: 'C' }]);
  for (const [i, step] of steps.entries()) {
    await t.test(step, () => {
      note(w, 'A', `mine ${i}`);
      w.editUp('B', { title: `theirs ${i}` });
      const args = answerTo(w.asks('B'), 'main');
      const killed = w.killAt(step, args);
      assert.equal(killed.stdout, '', killed.stderr);
      assert.ok(killed.locks >= 1, 'it held its lock when it died');
      note(w, 'C', `after the crash ${i}`);
      const again = w.publish(); // if it died before HEAD had moved, but after it had written B, there is nothing left to ask
      const r = again.ok ? JSON.parse(again.value) : w.good(answerTo(again, 'main'));
      const lines = (id) => JSON.parse(w.file(id)).notes.split('\n');
      assert.deepEqual([JSON.parse(w.file('B')).title, lines('A').length, lines('A').at(-1), lines('C').length, lines('C').at(-1)], [`theirs ${i}`, i + 1, `mine ${i}`, i + 1, `after the crash ${i}`]);
      assert.deepEqual([w.at(w.repo, r.commit), tip(w), w.gh().pulls.length, r.nodes.changed], [w.onDisk(), r.commit, i + 1, ['A', 'C']]);
      assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), git(w.remote, 'rev-parse', 'main'));
      assert.deepEqual(good(w.root('history', '--verify')).strangers, []);
      assert.deepEqual(fs.readdirSync(path.join(w.plan, 'nodes')).filter((f) => f.endsWith('.tmp')), []);
      w.squash();
    });
  }
}
