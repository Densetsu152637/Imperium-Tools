// The life of a claim and its store. S2.10 collects the checks that came over from the plan for `next`; their old numbers
// are in the names.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { claimCommand } from '../../plugins/imperium-tools/tools/plan/claim-commands.mjs';
import { checkCriterionRevision } from '../../plugins/imperium-tools/tools/plan/revision.mjs';
import { keyOf, normalUrl, planKey, withStore } from '../../plugins/imperium-tools/tools/plan/state.mjs';
import { fakeGitHub } from './fake-github.mjs';
import { makeTmp, REPO_ROOT, rmTmp } from './helpers.mjs';
import { at, filesIn, git, good, makeWorld } from './live-helpers.mjs';
import { cliSync, deadLock, items, NEW, OLD, plant } from './shared-helpers.mjs';

const AB = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C', depends: ['A'] }];
const later = (w, minutes) => { w.env.IMPERIUM_PLAN_NOW = at(minutes); };
const storeOf = (w) => path.join(w.env.IMPERIUM_PLAN_STATE_DIR, fs.readdirSync(w.env.IMPERIUM_PLAN_STATE_DIR).find((f) => f.endsWith('.sqlite')));

test('claim take refuses what cannot be started and says why; the agent starts with claim renew', (t) => {
  const w = makeWorld(t, [...AB, { id: 'D', status: 'done' }, { id: 'E' }, { id: 'F', status: 'blocked', blockedReason: 'x' }, { id: 'G', depends: ['D'] }]);
  good(w.root('gate', 'add', 'GT', '--node', 'E'));
  const tree = w.tree('x');
  const why = (id) => w.root('claim', 'take', id, '--worktree', tree).error.error;
  assert.match(why('C'), /waits for A: .*\[dep-open\]/);
  assert.match(why('D'), /status is done/);
  assert.match(why('E'), /gate GT holds it/);
  assert.match(why('F'), /status is blocked/);
  assert.match(why('NOPE'), /no node NOPE/);
  const taken = good(w.root('claim', 'take', 'G', '--worktree', tree, '--holder', 'agent-x'));
  assert.deepEqual([taken.claim.node, taken.claim.branch, taken.claim.state, taken.claim.holder, taken.previous], ['G', 'node/g', 'live', 'agent-x', null]);
  const mine = good(w.in(tree, 'claim', 'renew'));
  assert.deepEqual([mine.claim.node, mine.node.id, typeof mine.node.nodeRevision], ['G', 'G', 'string']);
  const again = w.root('claim', 'take', 'G', '--worktree', w.tree('y'));
  assert.deepEqual([again.code, again.error.code, again.error.claim.holder], [1, 'claimed', 'agent-x']);
  const { claim } = w.node('G');
  assert.deepEqual([claim.holder, claim.state], ['agent-x', 'live']);
});

test('2.10 a silent holder keeps its claim for any length of time, and can still renew and report', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const free = w.tree('free');
  for (const [minutes, state] of [[89, 'live'], [91, 'suspect'], [14400, 'suspect']]) {
    later(w, minutes);
    assert.equal(good(w.any('claim', 'list')).claims[0].state, state, `${minutes}`);
    assert.equal(w.root('claim', 'take', 'A', '--worktree', free).error.code, 'claimed');
  }
  good(w.in(tree, 'update', '--note', 'still here'));
  assert.equal(good(w.any('claim', 'list')).claims[0].state, 'live');
});

test('a commit on the branch keeps a claim from looking suspect', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', tree, 'commit', '-qm', 'x', '--allow-empty'], { env: { ...process.env, GIT_COMMITTER_DATE: at(100) } });
  later(w, 120);
  assert.equal(good(w.any('claim', 'list')).claims[0].state, 'live');
});

test('2.11 takeover needs a note and a quiet folder; the old token is dead and the branch gets a number', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const next = w.tree('next');
  assert.equal(w.root('claim', 'takeover', 'A', '--worktree', next).code, 2);
  w.env.IMPERIUM_PLAN_NOW = new Date().toISOString(); // the commit and the files are fresh
  const busy = w.root('claim', 'takeover', 'A', '--note', 'x', '--worktree', next);
  assert.deepEqual([busy.code, busy.error.code], [1, 'busy']);
  good(w.in(tree, 'claim', 'renew'));
  w.env.IMPERIUM_PLAN_NOW = new Date(Date.now() + 16 * 60000).toISOString();
  const taken = good(w.root('claim', 'takeover', 'A', '--note', 'silent', '--worktree', next));
  assert.deepEqual([taken.claim.branch, taken.previous.branch, taken.previous.holder], ['node/a-2', 'node/a', 'agent-a']);
  for (const args of [['claim', 'renew'], ['claim', 'release'], ['claim', 'end', '--pr', 'o/r#1'], ['update', '--note', 'x']]) assert.equal(w.in(tree, ...args).error.code, 'claim-ended', args.join(' '));
  good(w.in(next, 'claim', 'renew'));
  assert.deepEqual(good(w.any('claim', 'list', '--all')).claims.map((c) => c.state), ['taken-over', 'live']);
  // In the same folder the old agent would simply get the new token.
  const same = w.root('claim', 'takeover', 'A', '--note', 'again', '--worktree', next, '--force');
  assert.deepEqual([same.code, same.error.code], [1, 'same-folder']);
  assert.equal(good(w.in(next, 'claim', 'renew')).claim.branch, 'node/a-2');
});

test('checkoff needs fresh evidence for each item and saves the entire update together', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const { node } = good(w.in(tree, 'claim', 'renew'));
  const numbered = ['--if-node', node.nodeRevision];
  const original = filesIn(w.plan);
  for (const [args, code, message] of [
    [['--check', '1', '--evidence', '1=observed'], 2, /needs --if-node/],
    [[...numbered, '--check', '1'], 2, /needs --evidence/],
    [[...numbered, '--check', '1', '--check', '2', '--evidence', '1=observed'], 2, /check 2 needs --evidence/],
    [[...numbered, '--check', '1', '--evidence', '1=   '], 2, /--evidence must look like/],
    [[...numbered, '--check', '1', '--evidence', '1=' + 'x'.repeat(501)], 2, /500 characters/],
    [[...numbered, '--check', '1', '--check', '01', '--evidence', '1=observed'], 2, /named twice/],
    [[...numbered, '--check', '1.0', '--evidence', '1=observed'], 1, /has no check/],
    [[...numbered, '--check', '3'], 1, /has no check/],
  ]) {
    const refused = w.in(tree, 'update', ...args, '--status', 'in review', '--note', 'no partial update');
    assert.equal(refused.code, code, refused.stderr);
    assert.match(refused.stderr, message);
    assert.deepEqual(filesIn(w.plan), original);
  }

  const args = [...numbered, '--check', '1', '--check', '2', '--evidence', '1=first result', '--evidence', '2=second result', '--status', 'in review'];
  const updated = good(w.in(tree, 'update', ...args));
  const checked = w.node('A');
  assert.deepEqual([updated.updatesLeft, updated.nodeRevision, checked.status], [39, checked.nodeRevision, 'in review']);
  for (const [index, text] of ['first result', 'second result'].entries()) {
    const item = checked.acceptance[index];
    const reported = { text, by: 'agent-a', at: at(0) };
    assert.equal(item.done, false);
    assert.equal(item.evidence, undefined);
    assert.deepEqual(item.reported, reported);
    assert.deepEqual(item.checkoff, { ...reported, pending: true, criterion: checkCriterionRevision(item) });
  }
  const shown = run(['show', 'A', '--plan', '@roadmap'], { env: w.env, cwd: tree });
  assert.match(shown.value, /\[x\] item 1 \(awaiting acceptance\) \(worker checkoff by agent-a: first result\)/);
  const renewed = run(['claim', 'renew'], { env: w.env, cwd: tree });
  assert.match(renewed.value, /\[x\] item 1/);
  const after = filesIn(w.plan);
  const replay = w.in(tree, 'update', ...args);
  assert.deepEqual([replay.code, replay.error.code], [5, 'conflict']);
  assert.match(replay.stderr, /run claim renew again just before --check/);
  assert.match(w.in(tree, 'update', '--check', '1', '--evidence', '1=again', '--if-node', checked.nodeRevision).stderr, /already checked or judged/);
  assert.deepEqual(filesIn(w.plan), after);
  assert.match(w.root('set', 'A', 'status', 'done', '--if-node', checked.nodeRevision).stderr, /unticked checks/);
  assert.match(w.root('replace-check', 'A', '1', '--if-node', checked.nodeRevision, '--expect', 'item 1', '--text', 'rewritten').stderr, /already been completed or judged/);
});

test('checkoff is refused for foreign, blocked and ended claims', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const copied = w.tree('copy');
  const claimFile = (worktree) => path.join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'plan-claim.json');
  fs.copyFileSync(claimFile(tree), claimFile(copied));
  const args = (id) => ['--check', '1', '--evidence', '1=observed', '--if-node', w.node(id).nodeRevision];
  const unchanged = filesIn(w.plan);
  assert.equal(w.in(copied, 'update', ...args('A')).error.code, 'claim-elsewhere');
  assert.equal(w.in(tree, 'update', 'B', ...args('A')).error.code, 'other-node');
  assert.deepEqual(filesIn(w.plan), unchanged);

  good(w.in(tree, 'update', '--status', 'blocked', '--reason', 'waiting'));
  const blocked = filesIn(w.plan);
  assert.match(w.in(tree, 'update', ...args('A')).stderr, /while it is blocked/);
  assert.deepEqual(filesIn(w.plan), blocked);
  good(w.in(tree, 'update', '--status', 'in progress'));
  const next = w.tree('replacement');
  good(w.root('claim', 'takeover', 'A', '--note', 'replace the holder', '--worktree', next, '--force'));
  const before = filesIn(w.plan);
  assert.equal(w.in(tree, 'update', ...args('A')).error.code, 'claim-ended');
  assert.deepEqual(filesIn(w.plan), before);
  good(w.in(next, 'update', ...args('A')));
  assert.equal(w.node('A').acceptance[0].checkoff.by, 'agent');
});

test('primary mode rejects claim take and takeover in the primary checkout of a code repo', (t) => {
  const w = makeWorld(t, AB);
  const ctx = { cwd: w.code, live: { mode: 'primary', worktree: w.liveDir } };
  for (const action of ['take', 'takeover']) {
    const refused = claimCommand(ctx, ['claim', action, 'A'], { note: ['replace'], worktree: [w.code] });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /requires a linked worktree/);
  }
  const tree = w.claim('A');
  assert.equal(good(w.in(tree, 'claim', 'renew')).claim.node, 'A');
});

test('the coordinator guards worker ticks by revision after confirming the merged PR', (t) => {
  const github = fakeGitHub();
  const acceptance = [{ ...AB[0].acceptance[0], origin: 'SOURCE' }, AB[0].acceptance[1]];
  const nodes = [{ ...AB[0], acceptance, repos: ['acme/api'] }, ...AB.slice(1)];
  const w = makeWorld(t, nodes, { inProcess: { github: github.run } });
  fs.writeFileSync(path.join(w.plan, 'policy.json'), JSON.stringify({ schema: 1, bases: { 'acme/api': ['main'] } }));
  const api = github.repo('acme/api').open(1);
  const tree = w.claim('A');
  good(w.in(tree, 'update', '--evidence', '1=legacy observation', '--if-node', w.node('A').nodeRevision));
  good(w.in(tree, 'update', '--status', 'in review', '--check', '1', '--check', '2',
    '--evidence', '1=first result', '--evidence', '2=second result', '--if-node', w.node('A').nodeRevision));
  assert.equal(w.node('A').acceptance[0].reported.text, 'legacy observation');
  good(w.in(tree, 'claim', 'end', '--pr', 'acme/api#1'));
  const accept = (...args) => w.root('accept', 'A', '--title-covered', 'yes', ...args);
  const before = filesIn(w.plan);
  assert.match(accept().stderr, /pr-set/);
  assert.deepEqual(filesIn(w.plan), before);

  good(w.root('complete', 'A', '--prs', 'acme/api#1'));
  good(w.any('sync'));
  assert.match(accept().stderr, /dep-open/);
  assert.deepEqual(w.node('A').acceptance.map(({ evidence }) => evidence), [undefined, undefined]);
  api.merge(1);
  good(w.any('sync'));
  const seen = w.node('A');
  assert.match(accept().stderr, /needs --if-node/);

  later(w, 2);
  const replacement = w.claim('A', 'replacement');
  good(w.in(replacement, 'update', '--evidence', '1=additional observation', '--if-node', seen.nodeRevision));
  const edited = filesIn(w.plan);
  assert.equal(accept('--if-node', seen.nodeRevision).error.code, 'conflict');
  assert.deepEqual(filesIn(w.plan), edited);
  const current = w.node('A');
  assert.deepEqual(current.acceptance[0], {
    text: 'item 1', done: false, origin: 'SOURCE',
    checkoff: { text: 'first result', by: 'agent-a', at: at(0), pending: true, criterion: checkCriterionRevision(acceptance[0]) },
    reported: { text: 'additional observation', by: 'agent-replacement', at: at(2) },
  });

  const accepted = good(accept('--if-node', current.nodeRevision));
  assert.equal(accepted.node.status, 'done');
  assert.deepEqual(accepted.node.acceptance.map(({ evidence }) => evidence), Array(2).fill(`acme/api#1@${api.mergeCommit(1)}`));
  assert.deepEqual(accepted.node.acceptance[0], { ...current.acceptance[0], done: true, evidence: accepted.node.acceptance[0].evidence,
    checkoff: { ...current.acceptance[0].checkoff, pending: false } });
});

test('2.16 an unusable store stops every claim command with exit 4, names the file and creates nothing elsewhere', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const file = storeOf(w);
  const commands = [[tree, 'claim', 'renew'], [tree, 'claim', 'release'], [tree, 'claim', 'end', '--pr', 'o/r#1'], [tree, 'update', '--note', 'x']];
  const asRoot = [['claim', 'take', 'B', '--worktree', w.tree('b')], ['claim', 'takeover', 'A', '--note', 'x', '--worktree', tree, '--force'], ['claim', 'list'], ['claim', 'reconcile', '--free', 'rest']];
  const all = () => [...commands.map(([dir, ...args]) => w.in(dir, ...args)), ...asRoot.map((args) => w.root(...args))];
  const whole = fs.readFileSync(file);
  for (const bytes of [Buffer.from('not a database, but long enough to look like something '.repeat(4)), Buffer.concat([whole.subarray(0, 100), Buffer.alloc(whole.length - 100, 7)]), whole.subarray(0, 50)]) {
    fs.writeFileSync(file, bytes);
    const before = filesIn(w.path);
    for (const r of all()) {
      assert.equal(r.code, 4, r.stderr);
      assert.equal(path.resolve(r.error.file), path.resolve(file));
    }
    assert.deepEqual(filesIn(w.path), before);
  }
  fs.rmSync(file);
  assert.equal(w.in(tree, 'update', '--note', 'x').code, 4); // a store that is gone is no empty store
  // A state "folder" that is a file cannot hold a store.
  const plain = makeWorld(t, AB, { live: false });
  fs.writeFileSync(plain.env.IMPERIUM_PLAN_STATE_DIR, 'x');
  assert.equal(plain.run(plain.code, ['claim', 'take', 'A', '--worktree', plain.code, '--plan', plain.source]).code, 4);
  assert.equal(fs.readFileSync(plain.env.IMPERIUM_PLAN_STATE_DIR, 'utf8'), 'x');
});

test('2.17 a new store is closed until reconcile has asked about every sign of work; reset keeps the old file', (t) => {
  const w = makeWorld(t, [...AB, { id: 'W', status: 'in progress' }, { id: 'R', status: 'in review' }], { open: false });
  const tree = w.tree('b'); // branch node/b with a worktree is a sign of work on B
  const refused = w.root('claim', 'take', 'A', '--worktree', tree);
  assert.deepEqual([refused.code, refused.error.code], [1, 'store-closed']);
  const asked = w.run(tree, ['claim', 'reconcile', '--plan', '@roadmap', '--as', 'root']);
  assert.equal(asked.code, 1);
  assert.deepEqual(asked.data.open.map((o) => o.node), ['B', 'R', 'W']);
  assert.equal(w.run(tree, ['claim', 'reconcile', '--held', 'W', '--plan', '@roadmap', '--as', 'root']).code, 1);
  assert.equal(w.root('claim', 'take', 'A', '--worktree', tree).error.code, 'store-closed');
  good(w.run(tree, ['claim', 'reconcile', '--held', 'W', '--free', 'rest', '--plan', '@roadmap', '--as', 'root']));
  assert.equal(w.root('claim', 'take', 'W', '--worktree', tree).error.code, 'claimed');
  good(w.root('claim', 'take', 'A', '--worktree', tree));

  const file = storeOf(w);
  const bytes = fs.readFileSync(file);
  assert.equal(w.root('claim', 'reset').code, 2);
  const { aside } = good(w.root('claim', 'reset', '--note', 'broken'));
  assert.deepEqual(fs.readFileSync(aside), bytes);
  assert.equal(w.root('claim', 'take', 'B', '--worktree', w.tree('b2')).error.code, 'store-closed');
  fs.rmSync(file);
  assert.equal(w.root('claim', 'take', 'B', '--worktree', w.tree('b3')).error.code, 'store-closed');
});

test('2.18 twenty processes that claim at once get one node each, and one node never two holders', async (t) => {
  const w = makeWorld(t, Array.from({ length: 10 }, (_, i) => ({ id: `N${i}` })));
  const trees = Array.from({ length: 20 }, (_, i) => w.tree(`t${i}`));
  const results = await Promise.all(trees.map((dir, i) => w.start(w.code, ['claim', 'take', `N${i % 10}`, '--worktree', dir, '--plan', '@roadmap', '--as', 'root'])));
  assert.equal(results.filter((r) => r.code === 0).length, 10);
  assert.ok(results.every((r) => r.code === 0 || r.error.code === 'claimed'), JSON.stringify(results.map((r) => r.stderr)));
  assert.equal(new Set(good(w.any('claim', 'list')).claims.map((c) => c.node)).size, 10);
});

test('2.19 every worktree, clone and host uses one store', (t) => {
  const w = makeWorld(t, AB, { live: false });
  const second = path.join(w.path, 'second');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'second', second);
  const clone = path.join(w.path, 'clone');
  git(w.path, 'clone', '-q', w.repo, clone);
  git(clone, 'remote', 'set-url', 'origin', 'ssh://github.com/acme/plans.git');
  const folders = [w.repo, second, clone].map((r) => path.join(r, 'docs', 'roadmap'));
  assert.equal(new Set(folders.map((f) => planKey(f).value)).size, 1);
  good(w.run(w.code, ['claim', 'reconcile', '--free', 'rest', '--plan', folders[0]], { IMPERIUM_PLAN_HOST: 'claude', DOCTRINE_HOST: 'claude', CLAUDE_PLUGIN_DATA: path.join(w.path, 'p1') }));
  good(w.run(w.code, ['claim', 'take', 'A', '--worktree', w.tree('a'), '--plan', folders[1]], { IMPERIUM_PLAN_HOST: 'codex', DOCTRINE_HOST: 'codex', CODEX_HOME: path.join(w.path, 'p2') }));
  for (const f of folders) assert.deepEqual(good(w.run(w.code, ['claim', 'list', '--plan', f])).claims.map((c) => [c.node, c.host]), [['A', 'codex']]);
  assert.equal(fs.readdirSync(w.env.IMPERIUM_PLAN_STATE_DIR).filter((f) => f.endsWith('.sqlite')).length, 1);
});

test('2.8 and 2.25 a handed-in pull request ends the claim; merged work with an unmet check can be claimed again', (t) => {
  const github = fakeGitHub();
  const w = makeWorld(t, AB);
  const api = github.repo('acme/api');
  const doc = JSON.parse(w.file('A'));
  fs.writeFileSync(path.join(w.plan, 'nodes', 'a.json'), `${JSON.stringify({ ...doc, repos: ['acme/api'] }, null, 2)}\n`);
  const policy = path.join(w.plan, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, bases: { 'acme/api': ['main'] } }));
  const sync = (...more) => {
    const r = run(['sync', ...more, '--json', '--plan', '@roadmap'], { env: w.env, github: github.run, cwd: w.code });
    assert.ok(r.ok, r.error);
    return JSON.parse(r.value);
  };
  const tree = w.tree('odd-name');
  good(w.root('claim', 'take', 'A', '--worktree', tree, '--branch', 'fix/odd-name', '--holder', 'agent-a'));
  api.open(1, { title: 'no ID here', head: 'fix/odd-name', isDraft: true });
  sync('--apply', '--as', 'root');
  assert.deepEqual([w.node('A').prs, w.node('A').status], [[], 'in progress']); // the exact branch matches, but the claim protects the node
  good(w.in(tree, 'update', '--pr', 'acme/api#1', '--check', '2', '--evidence', '2=worker result', '--if-node', w.node('A').nodeRevision));
  assert.equal(w.node('A').claim.announcedPr, 'acme/api#1');
  assert.deepEqual(w.node('A').prs, []);
  const ended = good(w.in(tree, 'claim', 'end'));
  assert.deepEqual([ended.pr, w.node('A').prs, w.node('A').claim], ['acme/api#1', ['acme/api#1'], undefined]);
  good(w.root('claim', 'take', 'A', '--worktree', tree)); // a fix round on the node's own open pull request
  good(w.in(tree, 'claim', 'release'));

  api.merge(1);
  sync('--apply', '--as', 'root');
  good(w.root('complete', 'A', '--prs', 'acme/api#1'));
  sync();
  const reviewed = good(w.root('accept', 'A', '--met', '1', '--unmet', '2=slow', '--title-covered', 'yes', '--if-node', w.node('A').nodeRevision));
  assert.equal(reviewed.done, false);
  assert.deepEqual(reviewed.node.acceptance[1], { text: 'item 2', origin: 'A', done: false, unmet: 'slow',
    checkoff: { text: 'worker result', by: 'agent-a', at: at(0), pending: false, criterion: checkCriterionRevision(AB[0].acceptance[1]) },
    reported: { text: 'worker result', by: 'agent-a', at: at(0) } });
  assert.equal(good(w.root('claim', 'take', 'A', '--worktree', tree)).claim.branch, 'node/a-3');
  const judged = filesIn(w.plan);
  assert.match(w.in(tree, 'update', '--check', '2', '--evidence', '2=looks fixed', '--if-node', w.node('A').nodeRevision).stderr, /already checked or judged/);
  assert.deepEqual(filesIn(w.plan), judged);
  assert.match(w.root('claim', 'take', 'C', '--worktree', w.tree('c')).error.error, /waits for A.*dep-unmet/);
});

test('a pull request that the coordinating session records ends the claim of a holder that is gone', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  const r = w.root('set', 'A', '--pr', 'o/r#1');
  assert.match(r.stderr, /this ended the claim of agent-a/);
  assert.equal(w.in(tree, 'update', '--note', 'x').error.code, 'claim-ended');
});

test('claim drop ends a claim whose node is finished, merged away or unreadable; only the coordinating session may', (t) => {
  const w = makeWorld(t, [...AB, { id: 'D' }, { id: 'E' }]);
  const trees = Object.fromEntries(['A', 'B', 'D'].map((id) => [id, w.claim(id)]));
  good(w.root('set', 'A', 'status', 'done', '--force', '--note', 'by hand', '--if-node', w.node('A').nodeRevision));
  good(w.root('merge', 'E', 'B', '--as', 'E'));
  fs.writeFileSync(path.join(w.plan, 'nodes', 'd.json'), '{');
  assert.equal(w.any('claim', 'drop', 'A', '--note', 'x').code, 7);
  assert.equal(w.root('claim', 'drop', 'A').code, 2);
  for (const id of ['A', 'B', 'D']) {
    const busy = w.root('claim', 'drop', id, '--note', 'over');
    assert.deepEqual([busy.code, busy.error.code], [1, 'busy']);
    assert.match(busy.error.error, /less than 15 minutes ago. Stop agent-/);
    const r = good(w.root('claim', 'drop', id, '--note', 'over', '--force'));
    assert.deepEqual([r.state, r.worktree], ['released', trees[id].split(path.sep).join('/')]);
    assert.match(w.in(trees[id], 'claim', 'renew').error.error, /ended by the coordinating session/);
  }
  assert.deepEqual(good(w.any('claim', 'list')).claims, []);
  assert.match(w.root('claim', 'drop', 'A', '--note', 'x').error.error, /A has no active claim/);
});

test('claim end without a pull request points at release, and a claim has a limit of updates', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.claim('A');
  assert.match(w.in(tree, 'claim', 'end').error.error, /needs --pr.*claim release/);
  for (let n = 40; n > 0; n -= 1) assert.equal(JSON.parse(run(['update', '--note', 'x', '--json'], { env: w.env, cwd: tree }).value).updatesLeft, n - 1);
  assert.equal(w.in(tree, 'update', '--note', 'x').error.code, 'too-many-updates');
  good(w.in(tree, 'claim', 'renew'));
});

test('a token works without its folder for the claim commands, but not for update', (t) => {
  const w = makeWorld(t, AB);
  const tree = w.tree('a');
  const { token } = good(w.root('claim', 'take', 'A', '--worktree', tree));
  good(w.any('claim', 'renew', '--token', token));
  assert.equal(w.any('claim', 'renew', '--token', `${token}x`).error.code, 'claim-invalid');
  assert.equal(w.in(w.code, 'update', '--note', 'x', '--token', token).code, 7);
  good(w.any('claim', 'release', '--token', token));
});

const FIXTURE = path.join(REPO_ROOT, 'tests', 'plan', 'fixture', 'formats');
const inTemp = (t) => {
  const dir = makeTmp('plan-store-');
  t.after(() => rmTmp(dir));
  return dir;
};
const KEY = 'a'.repeat(32);
const place = (t, name) => {
  const dir = inTemp(t);
  const file = path.join(dir, `${KEY}.sqlite`);
  fs.copyFileSync(path.join(FIXTURE, name), file);
  return { env: { IMPERIUM_PLAN_STATE_DIR: dir }, file };
};

test('2.27 the stored version 1 store is opened as it is, and a new store has the same tables', (t) => {
  const { env, file } = place(t, 'claim-store-v1.sqlite');
  const head = fs.readFileSync(file);
  assert.deepEqual([head.readUInt32BE(68), head.readUInt32BE(60)], [0x494d504e, 1]);
  const tables = (db) => ({ ok: true, value: db.prepare('SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all().map((r) => [r.name, r.sql]) });
  const stored = withStore(env, KEY, tables);
  assert.deepEqual(withStore(env, 'b'.repeat(32), tables, { create: true }).value, stored.value);
  assert.deepEqual(stored.value.map(([n]) => n), ['claims', 'meta', 'one_active_claim_per_node', 'one_active_claim_per_worktree', 'outcomes']);
  const rows = withStore(env, KEY, (db) => ({ ok: true, value: [db.prepare('SELECT node, state, holder FROM claims ORDER BY seq').all().map((r) => ({ ...r })), db.prepare("SELECT value FROM meta WHERE name = 'protocol'").get().value] }));
  assert.deepEqual(rows.value, [[{ node: 'DB-3', state: 'handed-in', holder: 'agent-1' }, { node: 'API-7', state: 'active', holder: 'agent-2' }], 'imperium-plan-next/1']);
});

test('2.27 the keys of the stored addresses and paths never change', () => {
  const samples = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plan-keys.json'), 'utf8'));
  assert.equal(samples.length, 12);
  for (const s of samples) {
    const url = s.url.replace('(at)', '@'); // the repository check takes user@host for an e-mail address
    assert.deepEqual([s.url, normalUrl(url), keyOf(normalUrl(url), s.plan)], [s.url, s.normal, s.key]);
  }
});

test('2.29 this version and the previous release recover a lock that a dead process left, in both directions', (t) => {
  const dir = plant(t, [{ id: 'A' }]);
  for (const tool of [OLD, NEW]) {
    deadLock(dir, 60);
    good(cliSync(tool, dir, 'set', 'A', '--note', 'x'));
    assert.equal(fs.existsSync(path.join(dir, '.plan.lock')), false);
  }
});

test('2.28 a newer store, or a foreign database, is refused with exit 4 and stays byte-identical', (t) => {
  for (const [offset, value, message] of [[60, 2, /version 2.*update/], [68, 7, /not a claim store/]]) {
    const { env, file } = place(t, 'claim-store-v1.sqlite');
    const bytes = fs.readFileSync(file);
    bytes.writeUInt32BE(value, offset);
    fs.writeFileSync(file, bytes);
    const r = withStore(env, KEY, () => assert.fail('must not open it'), { create: true });
    assert.deepEqual([r.ok, r.exit], [false, 4]);
    assert.match(r.error, message);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.readdirSync(path.dirname(file)).length, 1);
  }
});
