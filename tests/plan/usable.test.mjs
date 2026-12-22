// What lets a dependent start. DB-3 is the dependency, API-7 the dependent. Numbers are the acceptance checks of the change.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { loadPlan } from '../../plugins/imperium-tools/tools/plan/store.mjs';
import { readFacts } from '../../plugins/imperium-tools/tools/plan/facts.mjs';
import { readPolicy } from '../../plugins/imperium-tools/tools/plan/policy.mjs';
import { annotate } from '../../plugins/imperium-tools/tools/plan/stages.mjs';
import { startable, usable } from '../../plugins/imperium-tools/tools/plan/usable.mjs';
import { REPO_ROOT } from './helpers.mjs';
import { add, makePlan, must, refused } from './sync-helpers.mjs';

const REPOS = ['acme/api', 'acme/lib'];
const load = (p) => {
  const state = must(loadPlan(p.dir));
  const { facts } = annotate(state, readFacts(p.env.IMPERIUM_PLAN_CACHE_DIR, REPOS));
  return { state, facts, policy: must(readPolicy(p.dir, state.plan)) };
};
/** The verdict on DB-3 alone, after a sync. */
const verdict = (p, id = 'DB-3') => {
  must(p.go('sync'));
  const { state, facts, policy } = load(p);
  return usable(state.plan, state.nodes.get(id), facts, policy);
};
const start = (p, id = 'API-7') => {
  must(p.go('sync'));
  const { state, facts, policy } = load(p);
  return startable(state, state.nodes.get(id), facts, policy);
};
const confirm = (p, ...prs) => must(p.go('complete', 'DB-3', '--prs', prs.join(',')));

/** DB-3 with one recorded pull request, #1 of acme/api, merged; API-7 depends on it. */
function merged(t, { steps = [], ...options } = {}, how) {
  const p = makePlan(t, [add('DB-3', '--status', 'in review', '--accept', 'one'), add('API-7', '--depends', 'DB-3'), ['set', 'DB-3', '--pr', 'acme/api#1'], ...steps], options);
  p.api = p.github.repo('acme/api');
  p.github.repo('acme/lib');
  p.api.open(1, { title: 'Tables' }).merge(1, how);
  return p;
}

test('a confirmed, merged pull request lets the dependent start, provisionally, on a base that holds it', (t) => {
  const p = merged(t);
  assert.deepEqual(p.ready(), []);
  confirm(p, 'acme/api#1');
  must(p.go('sync'));
  assert.deepEqual(p.ready(), ['API-7']);
  const at = start(p);
  assert.deepEqual([at.ok, at.provisional, at.external], [true, ['DB-3'], []]);
  assert.deepEqual(at.bases, [{ repo: 'acme/api', branch: 'main', sha: p.api.branches.main }]);
  assert.match(p.go('ready').notes.join('\n'), /API-7 would build on merged work that is not accepted yet: DB-3\n.*acme\/api read/);
});

test('1.8 with A merged and B open the node is not usable, even after complete --prs A', (t) => {
  const p = merged(t, { steps: [['set', 'DB-3', '--pr', 'acme/api#2']] });
  p.api.open(2);
  must(p.go('sync'));
  refused(p.go('complete', 'DB-3', '--prs', 'acme/api#1'), /also has acme\/api#2/);
  assert.equal(verdict(p).code, 'pr-set');
  confirm(p, 'acme/api#1', 'acme/api#2');
  assert.equal(verdict(p).code, 'dep-open');
  assert.deepEqual(p.ready(), []);
  p.api.merge(2);
  assert.equal(verdict(p).ok, true);
});

test('1.8 complete --prs A before any facts exist does not hide B either', (t) => {
  const p = merged(t, { steps: [['set', 'DB-3', '--pr', 'acme/api#2']] });
  refused(p.go('complete', 'DB-3', '--prs', 'acme/api#1'), /also has acme\/api#2/);
});

test('a recorded pull request that was closed without a merge does not hold the node up, until it is reopened', (t) => {
  const p = merged(t, { steps: [['set', 'DB-3', '--pr', 'acme/api#2']] });
  p.api.open(2).edit(2, { state: 'CLOSED' });
  must(p.go('sync'));
  refused(p.go('complete', 'DB-3', '--prs', 'acme/api#1,acme/api#2'), /closed without a merge/);
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).ok, true);
  p.api.edit(2, { state: 'OPEN' });
  assert.equal(verdict(p).code, 'pr-set');
});

test('1.9 merged without complete is not usable; an unrecorded match is not usable either', (t) => {
  const p = merged(t);
  assert.equal(verdict(p).code, 'pr-set');
  const q = makePlan(t, [add('DB-3', '--status', 'in review'), add('API-7', '--depends', 'DB-3')]);
  q.github.repo('acme/api').open(1, { title: 'DB-3 tables', head: 'node/db-3' }).merge(1);
  assert.equal(verdict(q).code, 'pr-set');
  refused(q.go('complete', 'DB-3', '--prs', 'acme/api#1'), /not recorded on DB-3; record it first/);
  assert.deepEqual(q.ready(), []);
});

test('1.10 recording another pull request, or one that matches, cancels the confirmation', (t) => {
  const p = merged(t);
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).ok, true);
  p.api.open(2, { title: 'DB-3 rest', head: 'node/db-3' });
  assert.equal(verdict(p).code, 'pr-set');
  must(p.go('set', 'DB-3', '--pr', 'acme/api#2'));
  assert.equal(verdict(p).code, 'pr-set');
  assert.deepEqual(p.ready(), []);
});

test('1.11 a merge into a branch that is not listed does not count, though the branch exists', (t) => {
  const p = merged(t);
  p.api.branch('side').open(2, { base: 'side', baseRefName: 'side' }).merge(2);
  must(p.go('set', 'DB-3', '--pr', 'acme/api#2'));
  confirm(p, 'acme/api#1', 'acme/api#2');
  assert.deepEqual([verdict(p).code, verdict(p).ok], ['base-not-listed', false]);
  assert.deepEqual(p.ready(), []);
  p.api.push('main', 'take side in', [p.api.branches.side]); // a real merge brings the commit into a listed base
  assert.equal(verdict(p).ok, true);
});

test('without a policy file no base is listed, so only accepted work unlocks', (t) => {
  const p = merged(t, { policy: null });
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).code, 'base-not-listed');
});

const REVERTS = {
  'a pull request that names it': (api) => api.open(9, { title: 'Undo', body: 'Reverts acme/api#1' }).merge(9),
  'an open pull request by an insider': (api) => api.open(9, { title: 'Revert "Tables (#1)"' }),
  'a commit pushed to the base, naming the merge commit': (api) => api.push('main', `Undo tables\n\nThis reverts commit ${api.mergeCommit(1)}.`),
  'a commit pushed to the base, naming a commit of the pull request': (api) => api.push('main', `Undo\n\nThis reverts commit ${api.pulls.get(1).commits[0].slice(0, 10)}.`),
  'a commit pushed to the base with only the quoted title': (api) => api.push('main', 'Revert "Tables (#1)"'),
};
for (const [how, revert] of Object.entries(REVERTS)) {
  test(`1.12 ${how} blocks a confirmed node and a done one, until root clears it with a note`, (t) => {
    for (const isDone of [false, true]) {
      const p = merged(t);
      if (isDone) must(p.go('set', 'DB-3', 'status', 'done', '--force', '--note', 'checked by hand'));
      else confirm(p, 'acme/api#1');
      assert.equal(verdict(p).ok, true);
      assert.deepEqual(p.ready(), ['API-7']);
      revert(p.api);
      assert.equal(verdict(p).code, 'revert-suspected');
      assert.deepEqual(p.ready(), []);
      const { text } = p.json('sync').attention.find((a) => a.kind === 'revert-suspected');
      const by = text.split(' ')[0];
      refused(p.go('complete', 'DB-3', '--revert-cleared', by), /needs --note/);
      refused(p.go('complete', 'DB-3', '--revert-cleared', by, '--note', ' '), /needs --note/);
      refused(p.go('complete', 'DB-3', '--revert-cleared', 'acme/api#55', '--note', 'x'), /not a suspected revert/);
      assert.equal(verdict(p).ok, false);
      must(p.go('complete', 'DB-3', '--revert-cleared', by, '--note', 'only a part was undone, and it is back'));
      assert.equal(verdict(p).ok, true);
      assert.deepEqual(p.ready(), ['API-7']);
      p.api.push('main', `This reverts commit ${p.api.mergeCommit(1)}`); // clearing one revert does not clear the next
      assert.equal(verdict(p).code, 'revert-suspected');
    }
  });
}

test('1.12 a revert that uses the name a repository had before still blocks', (t) => {
  const repo = 'Densetsu152637/Imperium-App';
  const p = makePlan(t, [['add', 'DB-3', '--title', 'x', '--repo', repo, '--status', 'in review'], ['set', 'DB-3', '--pr', `${repo}#1`]], { policy: { schema: 1, bases: { [repo]: ['main'] } } });
  const app = p.github.repo(repo).open(1).merge(1);
  confirm(p, `${repo}#1`);
  const judge = () => {
    must(p.go('sync'));
    const state = must(loadPlan(p.dir));
    const { facts } = annotate(state, readFacts(p.env.IMPERIUM_PLAN_CACHE_DIR, [repo.toLowerCase()]));
    return usable(state.plan, state.nodes.get('DB-3'), facts, must(readPolicy(p.dir, state.plan))).code;
  };
  assert.equal(judge(), '');
  app.open(2, { body: 'Reverts Densetsu152637/Imperium-AI#1' }).merge(2);
  assert.equal(judge(), 'revert-suspected');
});

test('1.12 a revert under a former name that only the aliases of the plan explain blocks too', (t) => {
  const p = merged(t);
  confirm(p, 'acme/api#1');
  p.api.open(2, { body: 'Reverts acme/old-api#1' }).merge(2);
  p.api.commits.get(p.api.mergeCommit(2)).message = 'Undo\n\nReverts acme/old-api#1';
  assert.equal(verdict(p).ok, true); // so far it is another repository
  must(p.go('repo', 'alias', 'acme/api', 'acme/old-api'));
  assert.equal(verdict(p).code, 'revert-suspected');
  must(p.go('complete', 'DB-3', '--revert-cleared', 'acme/api#2', '--note', 'came back'));
  assert.equal(verdict(p).ok, true);
});

test('1.12 the first sync finds a revert behind hundreds of newer pull requests', (t) => {
  const p = merged(t);
  p.api.open(2, { title: 'Undo', body: 'Reverts acme/api#1' }).merge(2);
  p.api.commits.get(p.api.mergeCommit(2)).message = 'Undo';
  for (let n = 3; n < 700; n += 1) p.api.open(n).edit(n, { state: 'CLOSED' });
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).code, 'revert-suspected');
});

test('a merge older than any that mattered before makes the next sync read further back', (t) => {
  const p = makePlan(t, [add('DB-3', '--status', 'in review'), add('API-7', '--depends', 'DB-3')]);
  const api = p.github.repo('acme/api').open(1).merge(1).open(2, { title: 'Undo', body: 'Reverts acme/api#1' }).merge(2);
  api.commits.get(api.mergeCommit(2)).message = 'Undo';
  for (let n = 3; n < 700; n += 1) api.open(n).edit(n, { state: 'CLOSED' });
  must(p.go('set', 'API-7', '--pr', 'acme/api#700')); // only this newer merge matters at first
  api.open(700).merge(700);
  must(p.go('sync'));
  must(p.go('set', 'DB-3', '--pr', 'acme/api#1'));
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).code, 'revert-suspected');
});

test('more changed pull requests than sync reads leave every base incomplete until root accepts it', (t) => {
  const p = merged(t);
  for (let n = 3; n < 3300; n += 1) p.api.open(n).edit(n, { state: 'CLOSED' });
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).code, 'history-incomplete');
  assert.equal(verdict(p).code, 'history-incomplete');
  assert.deepEqual(p.ready(), []);
  must(p.go('sync', '--accept-history', 'acme/api', 'main'));
  assert.equal(verdict(p).ok, true);
});

test('an outsider cannot stop work with an open revert, and undoing a commit inside the pull request is no revert', (t) => {
  const p = merged(t);
  confirm(p, 'acme/api#1');
  p.api.open(9, { body: 'Reverts acme/api#1', isCrossRepository: true, authorAssociation: 'NONE' });
  p.api.open(8, { body: 'Reverts acme/lib#1 and mentions #1' }).merge(8);
  assert.equal(verdict(p).ok, true);
  const q = makePlan(t, [add('DB-3', '--status', 'in review'), ['set', 'DB-3', '--pr', 'acme/api#1']]);
  const api = q.github.repo('acme/api').open(1);
  const undo = api.push('work-1', `Try again\n\nThis reverts commit ${api.pulls.get(1).commits[0]}.`);
  api.edit(1, { headRefOid: undo, commits: [...api.pulls.get(1).commits, undo] }).merge(1, 'merge');
  confirm(q, 'acme/api#1');
  assert.equal(verdict(q).ok, true);
});

test('a revert with an old date that arrives in a merge is found by the next sync', (t) => {
  const p = merged(t);
  p.api.branch('old');
  const undo = p.api.push('old', `Undo\n\nThis reverts commit ${p.api.mergeCommit(1)}.`);
  p.api.commits.get(undo).date = '2020-01-01T00:00:00Z';
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).ok, true);
  p.api.push('main', 'Merge old', [undo]);
  assert.equal(verdict(p).code, 'revert-suspected');
});

/** DB-3 lives in acme/lib and API-7 in acme/api. */
function twoRepos(t, policy) {
  const p = makePlan(t, [['add', 'DB-3', '--title', 'x', '--repo', 'acme/lib', '--status', 'in review'], add('API-7', '--depends', 'DB-3'), ['set', 'DB-3', '--pr', 'acme/lib#1']], { policy });
  p.api = p.github.repo('acme/api');
  p.lib = p.github.repo('acme/lib');
  return p;
}

test('1.13 a dependency in another repository counts where it lives', (t) => {
  const p = twoRepos(t);
  p.lib.open(1).merge(1);
  confirm(p, 'acme/lib#1');
  const at = start(p);
  assert.deepEqual([at.ok, at.bases, at.external], [true, [], [{ id: 'DB-3', repo: 'acme/lib', sha: p.lib.mergeCommit(1) }]]);

  const q = twoRepos(t, { schema: 1, bases: { 'acme/api': ['main', 'dev'], 'acme/lib': ['main'] } });
  q.lib.branch('dev').open(1, { base: 'dev', baseRefName: 'dev' }).merge(1); // dev is listed only for acme/api
  q.api.branch('dev');
  confirm(q, 'acme/lib#1');
  assert.deepEqual([start(q).code, start(q).dep], ['base-not-listed', 'DB-3']);
  assert.deepEqual(q.ready(), []);
});

test('1.14 a consumer of releases waits for a published release that holds the commit', (t) => {
  const p = twoRepos(t, { schema: 1, bases: { 'acme/api': ['main'], 'acme/lib': ['main'] }, consumes: { 'acme/api': { 'acme/lib': 'release' } } });
  p.lib.release('v0').branch('older').open(1).merge(1);
  confirm(p, 'acme/lib#1');
  assert.equal(start(p).code, 'external-not-released');
  p.lib.release('v0.1-late', 'older').release('v1-draft', 'main', { isDraft: true });
  assert.equal(start(p).code, 'external-not-released');
  assert.deepEqual(p.ready(), []);
  p.lib.release('v1');
  assert.equal(start(p).ok, true);
  assert.deepEqual(p.ready(), ['API-7']);
});

test('1.14 a dependency with pull requests in two repositories needs both to pass', (t) => {
  const p = merged(t, { steps: [['set', 'DB-3', 'repos', 'acme/api,acme/lib', '--pr', 'acme/lib#1']] });
  const lib = p.github.repo('acme/lib').branch('side').open(1, { base: 'side', baseRefName: 'side' }).merge(1);
  confirm(p, 'acme/api#1', 'acme/lib#1');
  assert.equal(start(p).code, 'base-not-listed');
  lib.push('main', 'take side in', [lib.branches.side]);
  const at = start(p);
  assert.deepEqual([at.ok, at.bases.map((b) => b.repo), at.external.map((e) => e.repo)], [true, ['acme/api'], ['acme/lib']]);
});

test('1.15 a squash merge counts by its merge commit; one missing from the base does not', (t) => {
  const p = merged(t);
  confirm(p, 'acme/api#1');
  const main = p.api.branches.main;
  assert.ok(!p.api.ancestry(main).has(p.api.pulls.get(1).commits[0]));
  assert.equal(verdict(p).ok, true);
  const q = merged(t);
  confirm(q, 'acme/api#1');
  q.api.branches.main = q.api.commits.get(q.api.branches.main).parents[0]; // the base never got it
  assert.equal(verdict(q).code, 'not-contained');
});

test('a pull request recorded after the last sync is not usable until its place is known', (t) => {
  const p = makePlan(t, [add('DB-3', '--status', 'in review'), add('API-7', '--depends', 'DB-3')]);
  p.github.repo('acme/api').open(1).merge(1);
  must(p.go('sync'));
  must(p.go('set', 'DB-3', '--pr', 'acme/api#1'));
  confirm(p, 'acme/api#1');
  assert.deepEqual(p.ready(), []);
  refused(p.go('accept', 'DB-3', '--title-covered', 'yes'), /facts-unavailable/);
  assert.equal(verdict(p).ok, true);
  assert.deepEqual(p.ready(), ['API-7']);
});

test('two dependencies in different releases need one base that holds both', (t) => {
  const policy = { schema: 1, bases: { 'acme/api': ['release/*', 'main'] } };
  const p = makePlan(t, [add('DB-3', '--status', 'in review'), add('DB-4', '--status', 'in review'), add('API-7', '--depends', 'DB-3,DB-4'), ['set', 'DB-3', '--pr', 'acme/api#1'], ['set', 'DB-4', '--pr', 'acme/api#2']], { policy });
  const api = p.github.repo('acme/api').branch('release/1.9').branch('release/1.10');
  api.open(1, { base: 'release/1.9', baseRefName: 'release/1.9' }).merge(1).open(2, { base: 'release/1.10', baseRefName: 'release/1.10' }).merge(2);
  confirm(p, 'acme/api#1');
  must(p.go('complete', 'DB-4', '--prs', 'acme/api#2'));
  assert.deepEqual([start(p).ok, start(p).code], [false, 'not-contained']);
  assert.deepEqual(p.ready(), []);
  api.push('release/1.10', 'take 1.9 in', [api.branches['release/1.9']]);
  assert.deepEqual(start(p).bases.map((b) => b.branch), ['release/1.10']);
});

test('1.19 a done node with recorded pull requests and no confirmation is usable, with or without facts', (t) => {
  const p = merged(t);
  must(p.go('set', 'DB-3', 'status', 'done', '--force', '--note', 'old acceptance'));
  assert.deepEqual(p.ready(), ['API-7']);
  assert.deepEqual([verdict(p).ok, verdict(p).provisional, verdict(p).notices], [true, false, ['base not checked']]);
  assert.deepEqual(p.ready(), ['API-7']);
  must(p.go('set', 'DB-3', '--pr', 'acme/api#2')); // recorded after done: reported, not blocking
  p.api.open(2);
  assert.deepEqual(p.ready(), ['API-7']);
  assert.equal(verdict(p).ok, true);
});

test('1.19 on a plan with only old statuses the ready set equals that of the previous release', (t) => {
  const statuses = ['pending', 'in progress', 'in review', 'blocked', 'done', 'owner-deferred'];
  const steps = Array.from({ length: 36 }, (_, i) => ['add', `N${i}`, '--title', 'x', '--repo', 'acme/api', '--status', statuses[(i * 5 + (i >> 2)) % 6],
    ...(i > 3 ? ['--depends', [...new Set([`N${(i * 7) % i}`, `N${(i * 3) % i}`])].join(',')] : [])]);
  const p = makePlan(t, steps);
  const api = p.github.repo('acme/api');
  for (let i = 0; i < 36; i += 1) {
    must(p.go('set', `N${i}`, '--pr', `acme/api#${i + 1}`));
    api.open(i + 1);
    if (i % 3) api.merge(i + 1);
  }
  must(p.go('sync'));
  const old = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tests', 'compat', 'previous', 'plan.mjs'), 'ready', '--json', '--plan', p.dir], { encoding: 'utf8' });
  assert.ok(JSON.parse(old.stdout).length > 0, old.stderr);
  assert.deepEqual(p.ready(), JSON.parse(old.stdout));
});

test('1.20 after a forced push the base stays blocked until root accepts its history; done work goes on with a notice', (t) => {
  const p = merged(t, { steps: [add('DB-4', '--status', 'in review'), add('UI-2', '--depends', 'DB-4'), ['set', 'DB-4', '--pr', 'acme/api#1', 'status', 'done']] });
  confirm(p, 'acme/api#1');
  must(p.go('complete', 'DB-4', '--prs', 'acme/api#1'));
  p.api.push('main', 'will vanish');
  assert.equal(verdict(p).ok, true);
  p.api.branches.main = p.api.commits.get(p.api.branches.main).parents[0];
  p.api.push('main', 'rewritten');
  assert.equal(verdict(p).code, 'history-incomplete');
  assert.deepEqual([verdict(p, 'DB-4').ok, verdict(p, 'DB-4').notices[0].split(':')[0]], [true, 'history-incomplete']);
  assert.deepEqual(p.ready(), ['UI-2']);
  p.api.push('main', 'more'); // time does not heal it
  assert.equal(verdict(p).code, 'history-incomplete');
  assert.match(must(p.go('sync')), /history-incomplete.*--accept-history acme\/api main/);
  refused(p.go('sync', '--accept-history', 'acme/api'), /usage/);
  refused(p.go('sync', '--accept-history', 'acme/api', 'other'), /no facts about branch other/);
  must(p.go('sync', '--accept-history', 'acme/api', 'main'));
  assert.deepEqual(p.ready(), ['API-7', 'UI-2']);
  assert.equal(verdict(p).ok, true);
  refused(p.go('sync', '--accept-history', 'acme/api', 'main'), /nothing to accept/);
});

test('a base with more commits than the limit is incomplete', (t) => {
  const p = merged(t);
  for (let i = 0; i < 2010; i += 1) p.api.push('main', `c${i}`);
  confirm(p, 'acme/api#1');
  assert.equal(verdict(p).code, 'history-incomplete');
});

test('merging or moving a node forgets what was confirmed about it', (t) => {
  const p = makePlan(t, [add('DB-3', '--accept', 'one'), add('DB-4', '--accept', 'two'), add('DB-5'), ['set', 'DB-3', '--pr', 'acme/api#1'], ['set', 'DB-5', '--pr', 'acme/api#1']]);
  confirm(p, 'acme/api#1');
  must(p.go('complete', 'DB-5', '--prs', 'acme/api#1'));
  must(p.go('merge', 'DB-3', 'DB-4', '--as', 'DB-3'));
  must(p.go('move-to-issue', 'DB-5', 'acme/api#50'));
  assert.deepEqual(p.doc().delivery, {});
});
