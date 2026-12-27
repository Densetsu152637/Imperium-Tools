// One live plan for all worktrees and hosts, and who may do what there. Numbers in the names are the acceptance checks.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run, VALUE_FLAGS } from '../../plugins/imperium-tools/tools/plan.mjs';
import { gitEnv } from '../../plugins/imperium-tools/tools/plan/git.mjs';
import { isNetworkPath } from '../../plugins/imperium-tools/tools/plan/live.mjs';
import { TABLE } from '../../plugins/imperium-tools/tools/plan/rights.mjs';
import { TOOLS } from './helpers.mjs';
import { at, filesIn, git, good, makeBystander, makeWorld, NOW } from './live-helpers.mjs';
import { items, LONG } from './shared-helpers.mjs';

const AB = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C', depends: ['A'] }];
/** The text that lifts the refusals. Agents must never learn it from the tool. */
const SECRET = /--as\b|as root|branch-copy/i;

test('S2.1 @name from any folder, and the claim of the current folder, lead to the same live plan', (t) => {
  const w = makeWorld(t, AB);
  const second = path.join(w.path, 'plans-2');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'other', second);
  const tree = w.claim('A');
  good(w.in(path.join(tree), 'update', '--note', 'seen everywhere'));
  for (const folder of [w.repo, second, w.code, tree, w.path]) {
    assert.match(good(w.in(folder, 'show', 'A', '--plan', '@roadmap')).notes, /seen everywhere/);
    assert.equal(w.run(folder, ['show', 'A'], { IMPERIUM_PLAN_DIR: '@roadmap' }).data.id, 'A');
  }
  fs.mkdirSync(path.join(tree, 'deep', 'er'), { recursive: true });
  assert.equal(good(w.in(path.join(tree, 'deep', 'er'), 'claim', 'renew')).node.id, 'A');
  assert.deepEqual(good(w.in(w.path, 'live', 'list')).map((p) => p.name), ['@roadmap']);
  assert.match(w.in(w.code, 'list', '--plan', '@other').error.error, /no live plan is called @other/);
});

test('live init makes a locked, detached worktree with only the plan, and leaves the history out of Git', (t) => {
  const w = makeWorld(t, AB);
  assert.deepEqual(fs.readdirSync(w.liveDir).sort(), ['.git', 'docs']);
  assert.match(git(w.repo, 'worktree', 'list', '--porcelain'), /detached\nlocked live plan roadmap/);
  good(w.root('set', 'A', '--note', 'x'));
  assert.equal(git(w.liveDir, 'status', '--porcelain'), 'M docs/roadmap/nodes/a.json');
  const again = w.run(w.repo, ['live', 'init', '--plan', w.source, '--name', 'two', '--dir', path.join(w.path, 'live2'), '--base', 'main', '--branch-copy']);
  assert.match(again.error.error, /already has a live copy: @roadmap/);
  assert.equal(fs.existsSync(path.join(w.path, 'live2')), false);
});

test('live init refuses an existing folder, another machine, an unknown branch and a branch without the plan', (t) => {
  const w = makeWorld(t, AB, { live: false });
  git(w.repo, 'checkout', '-q', '--orphan', 'empty');
  git(w.repo, 'commit', '-qm', 'none', '--allow-empty', '--', '.');
  git(w.repo, 'rm', '-rqf', '--cached', '.');
  git(w.repo, 'commit', '-qm', 'really none', '--allow-empty');
  git(w.repo, 'checkout', '-qf', 'main');
  const init = (dir, base = 'main') => w.run(w.repo, ['live', 'init', '--plan', w.source, '--name', 'roadmap', '--dir', dir, '--base', base]).error.error;
  assert.match(init(w.code), /exists already/);
  assert.match(init('//server/share/live'), /another machine/);
  assert.match(init(path.join(w.path, 'l'), 'nope'), /no branch nope/);
  assert.match(init(path.join(w.path, 'l'), 'empty'), /has no plan/);
  assert.equal(fs.existsSync(path.join(w.path, 'l')), false);
  assert.deepEqual([isNetworkPath('\\\\srv\\x'), isNetworkPath(w.path)], [true, false]);
});

test('S2.2 a write to a branch copy exits 6 and changes nothing; reading warns', (t) => {
  const w = makeWorld(t, AB);
  const before = filesIn(w.source);
  for (const args of [['set', 'A', '--note', 'x'], ['add', 'D', '--title', 'D'], ['dep', 'add', 'B', 'A'], ['sync', '--apply'], ['claim', 'take', 'A'], ['set', 'A', '--note', 'x', '--as', 'root']]) {
    const r = w.run(w.code, [...args, '--plan', w.source]);
    assert.deepEqual([r.code, r.error.code], [6, 'not-the-live-plan'], args.join(' '));
    assert.match(r.error.error, /live plan @roadmap at /);
    if (!args.includes('--as')) assert.doesNotMatch(r.stderr, SECRET);
  }
  assert.deepEqual(filesIn(w.source), before);
  const read = w.run(w.code, ['show', 'A', '--plan', w.source]);
  assert.match(read.stderr, /branch's own copy; the live plan is @roadmap/);
  good(w.run(w.code, ['set', 'A', '--note', 'trial', '--branch-copy', '--plan', w.source]));
});

test('a registered live plan whose folder is gone is named, and nothing falls back to a copy', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  fs.renameSync(w.plan, `${w.plan}-gone`);
  for (const r of [w.any('show', 'A'), w.in(tree, 'update', '--note', 'x')]) {
    assert.equal(r.code, 1);
    assert.match(r.error.error, /registered at .*roadmap, but no plan is there/);
  }
  fs.writeFileSync(path.join(w.env.IMPERIUM_PLAN_STATE_DIR, 'live.json'), '{');
  assert.match(w.any('show', 'A').error.error, /registry of live plans .* cannot be read/);
});

test('variables with which Git points a hook at its repository never reach a git or gh of this tool', () => {
  const asked = Object.fromEntries([...git(TOOLS, 'rev-parse', '--local-env-vars').split(/\s+/), 'GIT_NAMESPACE', 'GIT_AUTHOR_DATE', 'git_dir', 'GIT_NOT_KNOWN_YET', 'GIT_TEST_ANYTHING'].map((k) => [k, 'x']));
  assert.deepEqual(gitEnv(asked), {});
  const kept = { PATH: 'p', GIT_SSH_COMMAND: 'ssh', GIT_ASKPASS: 'a', GIT_SSL_CAINFO: 'c', GIT_AUTHOR_NAME: 'n', GIT_CONFIG_GLOBAL: 'g' };
  assert.deepEqual(gitEnv(kept), kept);
  // Every place that starts one of them uses that environment.
  const calls = fs.readdirSync(TOOLS, { recursive: true }).filter((f) => f.endsWith('.mjs')).map((f) => fs.readFileSync(path.join(TOOLS, f), 'utf8')).filter((s) => s.includes('node:child_process'))
    .flatMap((s) => {
      // By absolute path only: none is started by its bare name.
      assert.doesNotMatch(s, /(?:execFileSync|spawnSync|execFile|spawn)\(['"](git|gh)['"]/);
      return s.split(/(?:execFileSync|spawnSync|execFile|spawn)\((?=programPath\('|found\.value)/).slice(1);
    });
  assert.ok(calls.length >= 4);
  for (const call of calls) assert.match(call.slice(0, 400), /^(programPath\('(git|gh)'\)|found\.value), (args|\['-C', (cwd|root), \.\.\.args\]|\['-c', 'core\.quotepath=off', \.\.\.args\]), \{[^;]*\bgitEnv\(\)/);
});

test('run from a hook of another repository, every command works on the plan it names and leaves that repository alone', (t) => {
  const plain = makeWorld(t, AB);
  const w = makeWorld(t, AB, { live: false });
  const other = makeBystander(w.path);
  const before = other.look();
  const run = (cwd, ...args) => good(w.run(cwd, args, other.env));
  run(w.repo, 'live', 'init', '--plan', w.source, '--name', 'roadmap', '--dir', w.liveDir, '--base', 'main');
  const keys = (x) => Object.keys(JSON.parse(fs.readFileSync(path.join(x.env.IMPERIUM_PLAN_STATE_DIR, 'live.json'), 'utf8')).plans);
  assert.deepEqual(keys(w), keys(plain)); // the same origin and path, so the same key
  const root = ['--plan', '@roadmap', '--as', 'root'];
  run(w.code, 'claim', 'reconcile', '--free', 'rest', ...root);
  const tree = w.tree('a');
  run(w.code, 'claim', 'take', 'A', '--worktree', tree, ...root);
  run(tree, 'update', '--note', 'from a hook');
  run(tree, 'claim', 'renew');
  run(w.code, 'set', 'B', '--note', 'x', ...root);
  assert.equal(w.run(w.code, ['set', 'B', '--note', 'x', '--plan', w.source], other.env).error.code, 'not-the-live-plan');
  run(w.code, 'view', '--out', path.join(w.path, 'page.html'), '--plan', '@roadmap');
  run(tree, 'claim', 'end', '--pr', 'acme/api#1');
  assert.match(JSON.parse(w.file('A')).notes, /from a hook$/);
  assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), git(w.repo, 'rev-parse', 'main'));
  assert.deepEqual(other.look(), before);
});

/** Two ways in which Git gives no answer although the folder is in a repository. */
const NO_GIT = {
  'git is not on PATH': { env: { PATH: '', Path: '' }, spoil: () => {} },
  // Git ends with 128 here as it does for a foreign owner, but no safe.directory of the machine can switch this off.
  'git refuses the repository': { env: {}, spoil: (repo) => git(repo, 'config', 'core.repositoryFormatVersion', '99') },
};
for (const [how, { env, spoil }] of Object.entries(NO_GIT)) {
  test(`when ${how}, a branch copy is not taken for an ordinary plan and gets no claim store of its own`, (t) => {
    const w = makeWorld(t, AB);
    const tree = w.claim('A');
    git(w.path, 'clone', '-q', w.repo, path.join(w.path, 'clone'));
    const clone = path.join(w.path, 'clone', 'docs', 'roadmap'); // no marker is near, so only Git could tell
    for (const repo of [w.repo, path.join(w.path, 'clone')]) spoil(repo);
    const before = [filesIn(w.source), filesIn(w.plan), filesIn(w.env.IMPERIUM_PLAN_STATE_DIR)];
    for (const [plan, code] of [[w.source, 'not-the-live-plan'], [clone, 'plan-unknown']]) {
      for (const args of [['set', 'A', '--note', 'x'], ['claim', 'take', 'B', '--worktree', tree], ['claim', 'reconcile', '--free', 'rest'], ['sync', '--apply']]) {
        const r = w.run(w.code, [...args, '--plan', plan], env);
        assert.deepEqual([r.code, r.error.code], [6, code], `${args.join(' ')}: ${r.stderr}`);
        if (code === 'plan-unknown') assert.match(r.error.error, /in a Git repository, but Git does not answer/);
        assert.doesNotMatch(r.stderr, SECRET);
      }
    }
    assert.notEqual(w.run(tree, ['update', '--note', 'x'], env).code, 0);
    assert.notEqual(w.run(w.code, ['set', 'A', '--note', 'x', '--plan', '@roadmap', '--as', 'root'], env).code, 0);
    assert.deepEqual([filesIn(w.source), filesIn(w.plan), filesIn(w.env.IMPERIUM_PLAN_STATE_DIR)], before);
    assert.equal(w.run(w.code, ['show', 'A', '--plan', w.source], env).data.id, 'A'); // reading goes on
    // Without any live plan or claim, editing still needs no Git, but a claim does.
    const alone = { ...env, IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'other-state') };
    const plain = makeWorld(t, AB, { live: false });
    spoil(plain.repo);
    assert.equal(plain.run(plain.code, ['set', 'A', '--note', 'x', '--plan', plain.source], alone).code, 0);
    assert.equal(plain.run(plain.code, ['claim', 'reconcile', '--free', 'rest', '--plan', plain.source], alone).code, 1);
    assert.equal(fs.existsSync(alone.IMPERIUM_PLAN_STATE_DIR), false);
  });
}

test('without its registry a live plan keeps its roles: every write is refused, there and in a branch copy', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const registry = path.join(w.env.IMPERIUM_PLAN_STATE_DIR, 'live.json');
  const entry = fs.readFileSync(registry, 'utf8');
  const elsewhere = { IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'state-2') };
  const attempts = (env) => [
    ...[w.plan, w.source].flatMap((plan) => [['set', 'A', 'status', 'done'], ['set', 'A', '--note', 'x', '--as', 'root'], ['claim', 'reconcile', '--free', 'rest'], ['claim', 'take', 'A', '--worktree', tree], ['live', 'init', '--name', 'two', '--dir', path.join(w.path, 'two'), '--base', 'main']]
      .map((args) => w.run(w.code, [...args, '--plan', plan], env))),
    w.run(tree, ['update', '--note', 'x'], env), w.run(tree, ['claim', 'end', '--pr', 'o/r#1'], env),
  ];
  const before = [filesIn(w.plan), filesIn(w.source)];
  const check = (env) => {
    for (const r of attempts(env)) assert.deepEqual([r.code, r.error?.code], [6, 'live-unregistered'], r.stderr);
    assert.deepEqual([filesIn(w.plan), filesIn(w.source)], before);
    assert.equal(w.run(w.code, ['show', 'A', '--plan', w.plan], env).data.id, 'A');
  };
  check(elsewhere);
  assert.equal(fs.existsSync(elsewhere.IMPERIUM_PLAN_STATE_DIR), false);
  fs.rmSync(registry);
  check({});
  fs.writeFileSync(registry, entry);
  good(w.in(tree, 'update', '--note', 'back again'));
});

test('a registry entry counts only for the plan it was made for', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/renamed.git');
  for (const r of [w.root('set', 'A', '--note', 'x'), w.in(tree, 'update', '--note', 'x')]) assert.match(r.error.error, /registered under another key/);
  git(w.repo, 'remote', 'set-url', 'origin', 'https://github.com/Acme/Plans.git');
  const registry = path.join(w.env.IMPERIUM_PLAN_STATE_DIR, 'live.json');
  const doc = JSON.parse(fs.readFileSync(registry, 'utf8'));
  const [entry] = Object.values(doc.plans);
  fs.writeFileSync(registry, JSON.stringify({ ...doc, plans: { ['f'.repeat(32)]: entry } }));
  const wrong = w.any('show', 'A'); // reading goes on, with a remark
  assert.equal(wrong.data.id, 'A');
  assert.match(wrong.stderr, /belongs to another plan/);
  assert.equal(w.root('set', 'A', '--note', 'x').error.code, 'live-unmarked');
});

test('a live folder whose .git leads nowhere keeps its roles, with its registry and without', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  assert.equal(git(w.liveDir, 'status', '--porcelain', '--untracked-files=all'), ''); // Git does not see the history
  git(w.path, 'clone', '-q', w.repo, path.join(w.path, 'clone'));
  const away = path.join(w.path, 'moved');
  fs.renameSync(w.repo, away);
  const elsewhere = { IMPERIUM_PLAN_STATE_DIR: path.join(w.path, 'state-2') };
  const before = filesIn(w.plan);
  const writes = (env, code) => {
    for (const args of [['set', 'B', 'status', 'done'], ['set', 'B', '--note', 'x', '--as', 'root'], ['claim', 'reconcile', '--free', 'rest'], ['claim', 'take', 'B', '--worktree', tree]]) {
      const r = w.run(w.code, [...args, '--plan', w.plan], env);
      assert.deepEqual([r.code, r.error?.code], [6, code], `${args.join(' ')}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, SECRET);
    }
    for (const args of [['update', '--note', 'x'], ['claim', 'end', '--pr', 'o/r#1']]) assert.deepEqual([w.run(tree, args, env).error?.code], [code], args.join(' '));
    assert.equal(w.run(w.code, ['render', '--out', path.join(w.plan, 'out'), '--plan', w.plan], env).error?.code, 'not-allowed');
    assert.deepEqual(filesIn(w.plan), before);
    return w.run(w.code, ['show', 'B', '--plan', w.plan], env);
  };
  assert.equal(writes(elsewhere, 'live-unregistered').data.id, 'B');
  assert.equal(fs.existsSync(elsewhere.IMPERIUM_PLAN_STATE_DIR), false);
  const read = writes({}, 'live-unmarked');
  assert.equal(read.data.id, 'B');
  const text = read.stderr.replaceAll('\\\\', '/').replaceAll('\\', '/');
  assert.match(text, /its marker \S*\/plans\/\.git\/worktrees\/live\/plan-live\.json is missing, cannot be reached/);
  assert.doesNotMatch(text, /live\.json holds it|look at live\.json/);

  // A checkout of the plan has no history, so elsewhere it is an ordinary plan.
  const clone = path.join(w.path, 'clone', 'docs', 'roadmap');
  assert.equal(w.run(w.code, ['set', 'B', '--note', 'x', '--plan', clone], elsewhere).code, 0);

  // The content that the message gives brings a lost marker back.
  fs.renameSync(away, w.repo);
  const marker = path.join(git(w.liveDir, 'rev-parse', '--absolute-git-dir'), 'plan-live.json');
  const content = JSON.parse(fs.readFileSync(marker, 'utf8'));
  fs.rmSync(marker);
  const message = w.root('set', 'B', '--note', 'x').error.error;
  assert.deepEqual(JSON.parse(message.slice(message.indexOf('{'))), content);
  fs.writeFileSync(marker, message.slice(message.indexOf('{')));
  good(w.root('set', 'B', '--note', 'x'));
  good(w.in(tree, 'update', '--note', 'x'));
});

test('live init says that it changes a setting of the repository, and only root writes pages into a live folder', (t) => {
  const w = makeWorld(t, AB, { live: false });
  assert.match(w.run(w.repo, ['live', 'init', '--plan', w.source, '--name', 'roadmap', '--dir', w.liveDir, '--base', 'main']).stderr, /extensions\.worktreeConfig/);
  assert.equal(git(w.repo, 'config', 'extensions.worktreeConfig'), 'true');
  const inside = path.join(w.plan, 'out');
  for (const args of [['render', '--out', inside, '--plan', '@roadmap'], ['render', '--out', inside, '--plan', w.source], ['view', '--force', '--out', path.join(w.plan, 'nodes', 'a.json'), '--plan', '@roadmap']]) {
    const r = w.in(w.code, ...args);
    assert.deepEqual([r.code, r.error.code], [7, 'not-allowed'], args.join(' '));
  }
  assert.equal(fs.existsSync(inside), false);
  good(w.in(w.code, 'render', '--out', path.join(w.path, 'pages'), '--plan', '@roadmap'));
  good(w.root('render', '--out', inside));
});

test('S2.3 update changes only the claimed node; another ID, folder or token changes nothing', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const before = filesIn(w.plan);
  good(w.in(tree, 'update', '--status', 'in-progress', '--note', 'started'));
  const after = filesIn(w.plan);
  assert.deepEqual(Object.keys(after).filter((f) => after[f] !== before[f]).map((f) => path.basename(f)).sort(), ['.plan.history.jsonl', 'a.json']);
  assert.deepEqual([w.node('A').status, w.node('A').notes], ['in progress', '[2026-12-01 agent-a] started']);
  good(w.in(tree, 'update', 'A', '--note', 'the right ID is fine'));

  const still = filesIn(w.plan);
  const stopped = (r, code, re) => { assert.equal(r.code, 7, r.stderr); assert.equal(r.error.code, code); assert.match(r.error.error, re); assert.doesNotMatch(r.stderr, SECRET); };
  stopped(w.in(tree, 'update', 'B', '--note', 'x'), 'other-node', /claim is on A, not on B/);
  for (const folder of [w.code, w.path, w.liveDir, w.tree('free')]) stopped(w.in(folder, 'update', '--note', 'x'), 'no-claim', /holds no claim/);
  assert.equal(w.in(w.code, 'update', '--note', 'x', '--plan', '@roadmap').code, 7);
  for (const extra of [['--worktree', tree], ['--token', 'x'], ['--dir', tree]]) assert.notEqual(w.in(w.code, 'update', '--note', 'x', ...extra).code, 0);

  const file = path.join(git(tree, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  const mine = fs.readFileSync(file, 'utf8');
  const elsewhere = path.join(git(w.tree('copy'), 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  fs.writeFileSync(elsewhere, mine);
  stopped(w.in(path.join(w.path, 'trees', 'copy'), 'update', '--note', 'x'), 'claim-elsewhere', /another folder/);
  fs.writeFileSync(file, mine.replace(/"token": "...../, '"token": "wrong'));
  stopped(w.in(tree, 'update', '--note', 'x'), 'claim-invalid', /not valid/);
  fs.writeFileSync(file, mine.replace('"node": "A"', '"node": "B"')); // the store decides, not the file
  stopped(w.in(tree, 'update', 'B', '--note', 'x'), 'other-node', /claim is on A/);
  fs.writeFileSync(file, mine);
  good(w.root('claim', 'takeover', 'A', '--note', 'gone quiet', '--worktree', w.tree('a2'), '--force'));
  stopped(w.in(tree, 'update', '--note', 'x'), 'claim-ended', /taken over by somebody else. Stop work/);
  stopped(w.in(tree, 'claim', 'renew'), 'claim-ended', /taken over/);
  assert.deepEqual(filesIn(w.plan), still);
});

test('S2.4 update cannot finish, step back, untick, or change what root decides', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  good(w.in(tree, 'update', '--status', 'in review'));
  const before = filesIn(w.plan);
  for (const args of [['--status', 'done'], ['--status', 'pending'], ['--status', 'owner-deferred'], ['--status', 'in progress'], ['--uncheck', '1'], ['--depends', 'B'], ['--path', 'src'], ['--title', 'x'],
    ['--met', '1'], ['--group', 'g'], ['--force', '--note', 'x'], ['--accept', 'x'], ['A', 'title', 'x'], ['--security'], ['--size', 'large'], ['--issue', 'o/r#1']]) {
    const r = w.in(tree, 'update', ...args);
    assert.equal(r.code, 7, `${args.join(' ')}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, SECRET);
  }
  for (const args of [['--evidence', '1=seen'], ['--status', 'blocked'], [], ['--pr', 'x'], ['--note', 'x'.repeat(2001)]]) assert.equal(w.in(tree, 'update', ...args).code, 2, args.join(' ').slice(0, 40));
  assert.deepEqual(filesIn(w.plan), before);
});

test('evidence is kept beside the check without ticking it, and accept shows it', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const { node } = good(w.in(tree, 'claim', 'renew'));
  const r = good(w.in(tree, 'update', '--evidence', '2=test "x" = green', '--if-node', node.nodeRevision, '--status', 'in review'));
  assert.equal(r.nodeRevision, w.node('A').nodeRevision);
  assert.deepEqual(w.node('A').acceptance[1], { text: 'item 2', done: false, origin: 'A', reported: { text: 'test "x" = green', by: 'agent-a', at: NOW } });
  const late = w.in(tree, 'update', '--evidence', '2=again', '--if-node', node.nodeRevision);
  assert.equal(late.code, 5);
  assert.match(late.stderr, /run claim renew again just before --evidence/);
  const plain = w.in(tree, 'update', '--note', 'x', '--if-node', node.nodeRevision);
  assert.deepEqual([plain.code, plain.error.code], [5, 'conflict']);
  assert.doesNotMatch(plain.stderr, /evidence/);
  assert.match(run(['show', 'A', '--plan', w.plan], { env: w.env }).value, /\[ \] item 2 \(reported by agent-a: test "x" = green\)/);
});

test('an agent can report a blocker and lift its own, but not one of the coordinating session', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  good(w.in(tree, 'update', '--status', 'in progress'));
  good(w.in(tree, 'update', '--status', 'blocked', '--reason', 'no key\u0007'));
  assert.deepEqual([w.node('A').status, w.node('A').blockedReason], ['blocked', 'no key']);
  good(w.in(tree, 'update', '--status', 'in progress'));
  assert.deepEqual([w.node('A').status, w.node('A').blockedReason], ['in progress', '']);
  good(w.root('set', 'A', 'status', 'blocked', 'blocked-reason', 'owner decides', '--if-node', w.node('A').nodeRevision));
  assert.equal(w.in(tree, 'update', '--status', 'in review').code, 7);
  assert.equal(w.node('A').status, 'blocked');
});

/** A command line for every row of the table of rights. */
const EXAMPLES = {
  'forest add': ['forest', 'add', 'F1'],
  'forest set': ['forest', 'set', 'F1'],
  'forest pin': ['forest', 'pin', 'F1'],
  'forest unpin': ['forest', 'unpin', 'F1'],
  'forest rm': ['forest', 'rm', 'F1'],
  'forest move': ['forest', 'move', 'F1'],
  'forest join': ['forest', 'join', 'F1'],
  'forest split': ['forest', 'split', 'F1'],
  'forest promote': ['forest', 'promote', 'F1'],
  'forest group --apply': ['forest', 'group', '--apply'],
  migrate: ['migrate'], 'replace-check': ['replace-check', 'A', '1'],
  'gate set': ['gate', 'set', 'G'], 'group set': ['group', 'set', 'default'],
  'artifact register': ['artifact', 'register', 'pkg@1'], 'artifact retire': ['artifact', 'retire', 'pkg@1'],
  init: ['init', '--title', 'x'], add: ['add', 'D', '--title', 'D'], set: ['set', 'A', '--note', 'x'], dep: ['dep', 'add', 'B', 'A'], merge: ['merge', 'A', 'B', '--as', 'A'], split: ['split', 'A', '--part', 'X=1', '--if-node', '0123456789abcdef'],
  'move-to-issue': ['move-to-issue', 'B', 'o/r#1'], complete: ['complete', 'A', '--prs', 'o/r#1'], accept: ['accept', 'A', '--title-covered', 'yes'], 'import-md': ['import-md', 'x.md'],
  'external add': ['external', 'add', 'x', '--repo', 'o/r', '--path', 'p'], 'external remove': ['external', 'remove', 'x'], 'gate add': ['gate', 'add', 'G'], 'gate open': ['gate', 'open', 'G'], 'gate close': ['gate', 'close', 'G'], 'repo alias': ['repo', 'alias', 'o/r'], 'repo rm': ['repo', 'rm', 'o/r'],
  'sync --apply': ['sync', '--apply'], 'sync --accept-history': ['sync', 'main', '--accept-history', 'o/r'], 'repair --keep-current': ['repair', '--keep-current', '--note', 'x'],
  'claim take': ['claim', 'take', 'A'], 'claim takeover': ['claim', 'takeover', 'A', '--note', 'x'], 'claim drop': ['claim', 'drop', 'A', '--note', 'x'], 'claim reconcile': ['claim', 'reconcile'], 'claim reset': ['claim', 'reset', '--note', 'x'],
  'live init': ['live', 'init', '--name', 'x', '--dir', 'y', '--base', 'main'], 'live adopt': ['live', 'adopt', '--from', 'x', '--dry-run'], 'live register-primary': ['live', 'register-primary', '--name', 'roadmap'], publish: ['publish'], 'history --verify': ['history', '--verify'],
};

test('S2.5 every root command is refused on a live plan without the role, says what is allowed, and never how to lift it', (t) => {
  const w = makeWorld(t, AB);
  const rootOnly = Object.keys(TABLE).filter((name) => TABLE[name] === 'root');
  assert.deepEqual(Object.keys(EXAMPLES).sort(), rootOnly.sort());
  const before = filesIn(w.path);
  for (const name of rootOnly) {
    const r = run([...EXAMPLES[name], '--plan', '@roadmap', '--json'], { env: w.env, cwd: w.code });
    assert.deepEqual([r.ok, r.exit, r.data?.code], [false, 7, 'not-allowed'], name);
    assert.match(r.error, /only the coordinating session.*You may read .*update, claim renew/);
    assert.doesNotMatch(r.error, SECRET, name);
  }
  assert.deepEqual(filesIn(w.path), before);
  for (const args of [[], ['--help'], ['nope'], ['claim'], ['claim', 'nope'], ['live'], ['update', '--help'], ['set', '--help'], ['list', '--as', 'boss']]) {
    const r = run(args, { env: { ...w.env, IMPERIUM_PLAN_DIR: '@roadmap' }, cwd: w.claimed ?? w.code });
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.error, SECRET, args.join(' '));
  }
  assert.equal(run(['gate', 'burn', 'G', '--plan', '@roadmap'], { env: w.env, cwd: w.code }).exit, 7); // not in the table
});

test('S2.5 the same commands need no role on a plan without a live copy, nor for a merge target called root', (t) => {
  const w = makeWorld(t, [...AB, { id: 'root' }, { id: 'E' }], { live: false });
  const go = (...args) => w.run(w.code, [...args, '--plan', w.source]);
  good(go('set', 'A', '--note', 'x'));
  good(go('set', 'A', 'title', 'y'));
  good(go('gate', 'add', 'G', '--node', 'B'));
  good(go('merge', 'root', 'E', '--as', 'root'));
  assert.equal(good(go('show', 'root')).aliases[0], 'E');
  const l = makeWorld(t, [{ id: 'root' }, { id: 'E' }, { id: 'F' }]);
  assert.equal(l.any('merge', 'root', 'E', '--as', 'root').code, 7); // here "root" is only the target
  good(l.any('merge', 'root', 'E', '--as', 'root', '--as', 'root'));
  good(l.any('merge', 'root', 'F', '--as', 'root', '--as', 'root'));
});

test('S2.6 many agents update their own nodes while root adds and splits: no edit is lost and each has one history line', async (t) => {
  const [agents, seconds] = LONG ? [16, 60] : [6, 10];
  const w = makeWorld(t, [...Array.from({ length: agents }, (_, i) => ({ id: `N${i}`, acceptance: items(`N${i}`, 2) })), { id: 'BIG', acceptance: items('BIG', 400) }]);
  const folders = Array.from({ length: agents }, (_, i) => w.claim(`N${i}`));
  const end = Date.now() + seconds * 1000;
  let edits = 0;
  const notes = await Promise.all([...folders.map(async (dir, i) => {
    const sent = [];
    for (let n = 0; Date.now() < end && n < 40; n += 1) {
      const r = await w.start(dir, ['update', '--note', `<${i}.${n}>`]);
      good(r);
      sent.push(`<${i}.${n}>`);
      edits += 1;
    }
    return sent;
  }), (async () => {
    for (let n = 0; Date.now() < end && n < 300; n += 1) {
      const role = ['--plan', '@roadmap', '--as', 'root'];
      good(await w.start(w.code, ['add', `X${n}`, '--title', 'x', ...role]));
      const { nodeRevision } = good(await w.start(w.code, ['show', 'BIG', '--plan', '@roadmap']));
      good(await w.start(w.code, ['split', 'BIG', '--part', `P${n}=1`, '--if-node', nodeRevision, ...role]));
      edits += 2;
    }
    return [];
  })()]);
  for (let i = 0; i < agents; i += 1) {
    const found = [...w.node(`N${i}`).notes.matchAll(/<\d+\.\d+>/g)].map((m) => m[0]);
    assert.deepEqual(found, notes[i]);
  }
  const history = good(w.any('history'));
  assert.equal(history.length, edits);
  assert.ok(history.every((l) => l.command !== 'update' || (l.nodes.length === 1 && l.actor === `agent-${l.nodes[0].id.toLowerCase()}`)));
  assert.equal(good(w.any('check')).errors, 0);
  t.diagnostic(`${agents} agents and root, ${seconds} s: ${edits} edits`);
});

test('S2.7 the token is shown once and is in no plan file, history line, commit or later answer; the worktree stays clean', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.tree('a');
  const { token } = good(w.root('claim', 'take', 'A', '--worktree', tree));
  assert.ok(token.length >= 32);
  const seen = [];
  const say = (r) => { seen.push(r.stdout, r.stderr); return r; };
  const other = w.tree('b');
  say(w.in(tree, 'claim', 'renew'));
  say(w.in(tree, 'update', '--note', 'x', '--pr', 'acme/api#4'));
  say(w.in(tree, 'update', 'B', '--note', 'x'));
  say(w.any('claim', 'list', '--all'));
  say(w.any('show', 'A'));
  say(w.any('history'));
  say(w.root('claim', 'take', 'A', '--worktree', other));
  say(w.root('claim', 'takeover', 'A', '--note', 'n', '--worktree', other, '--force'));
  say(w.in(tree, 'update', '--note', 'x'));
  seen.splice(-4, 2, seen.at(-4).replace(/"token":"[^"]+"/, '')); // the new holder's own token
  assert.ok(seen.every((text) => !text.includes(token)));
  assert.equal(git(tree, 'status', '--porcelain'), '');
  for (const folder of [w.plan, tree, w.env.IMPERIUM_PLAN_STATE_DIR]) assert.ok(Object.values(filesIn(folder)).every((b) => !Buffer.from(b, 'base64').includes(token)), folder);
  assert.ok(fs.readFileSync(path.join(git(tree, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json'), 'utf8').includes(token));
});

test('S2.8 on a live plan a replaced value needs --if-node, for root too', (t) => {
  const w = makeWorld(t, AB);
  assert.equal(w.root('set', 'A', 'title', 'x').code, 2);
  good(w.root('set', 'A', '--note', 'free', '--pr', 'o/r#1'));
  good(w.root('set', 'A', 'title', 'x', '--if-node', w.node('A').nodeRevision));
});

test('S2.9 a folder holds one claim at a time, and only a Git worktree other than the live plan can', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const second = w.root('claim', 'take', 'B', '--worktree', tree);
  assert.deepEqual([second.code, second.error.code], [1, 'folder-claimed']);
  assert.match(w.root('claim', 'take', 'B', '--worktree', w.path).error.error, /not in a Git worktree/);
  assert.match(w.root('claim', 'take', 'B', '--worktree', w.liveDir).error.error, /not a place to work in/);
  good(w.in(tree, 'claim', 'release'));
  good(w.root('claim', 'take', 'B', '--worktree', tree));
  assert.equal(good(w.in(tree, 'claim', 'renew')).node.id, 'B');
});

test('the history names actor, fields and revisions, never text, and survives a line cut in half', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const before = w.node('A').nodeRevision;
  good(w.in(tree, 'update', '--note', 'a secret plan'));
  fs.appendFileSync(path.join(w.plan, '.plan.history.jsonl'), '{"v":1,"at":"cut');
  good(w.root('dep', 'add', 'B', 'A'));
  good(w.root('move-to-issue', 'B', 'o/r#1'));
  const r = w.any('history');
  assert.match(r.stderr, /1 line\(s\) of the history cannot be read/);
  assert.deepEqual(r.data[0], { v: 1, at: NOW, actor: 'agent-a', host: r.data[0].host, session: r.data[0].session, command: 'update', nodes: [{ id: 'A', fields: ['notes'], before, after: w.node('A').nodeRevision }] });
  assert.deepEqual(r.data[2].nodes.map((n) => [n.id, n.fields[0]]), [['B', 'removed']]);
  assert.deepEqual(r.data[2].plan, ['moves', 'revisions']);
  assert.ok(!fs.readFileSync(path.join(w.plan, '.plan.history.jsonl'), 'utf8').includes('secret'));
  assert.equal(good(w.any('history', 'A')).length, 1);
  assert.equal(good(w.any('history', '--actor', 'root')).length, 2);
  assert.equal(good(w.any('history', '--since', at(1))).length, 0);
});

test('a flag that takes a value declares whether it names items by number, and anything not plain needs --if-node', () => {
  // A new flag has to be put into one of these two groups here as well, on purpose.
  const numbered = ['check', 'evidence', 'met', 'part', 'uncheck', 'unmet'];
  const plain = ['forest', 'running', 'to', 'tree', 'keep', 'max', 'pairs', 'expect', 'goal', 'producer', 'requires', 'text', 'accept', 'accept-history', 'actor', 'alias-map', 'as', 'base', 'blocked', 'branch', 'depends', 'digest', 'dir', 'discard', 'free', 'from', 'group', 'held', 'holder', 'if-graph', 'if-node', 'if-revision', 'issue', 'kind', 'made-at', 'made-from', 'max-seconds', 'name',
    'node', 'note', 'notes', 'out', 'part-title', 'path', 'plan', 'pr', 'prs', 'reason', 'repo', 'requested', 'revert-cleared', 'since', 'size', 'source-ref', 'status', 'take', 'title', 'title-covered', 'token', 'worktree'].filter((f) => f !== 'blocked');
  assert.deepEqual(Object.keys(VALUE_FLAGS).sort(), [...numbered, ...plain].sort());
  for (const [flag, kind] of Object.entries(VALUE_FLAGS)) assert.equal(kind, numbered.includes(flag) ? 'number' : 'plain', flag);
});
