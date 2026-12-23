// Random sequences of events against the promises of publish; see publish-model.mjs. First the decision alone, by the
// thousand, then a few of the same sequences with the real command and real Git, which must do what the model does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decide, differing } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { git } from './live-helpers.mjs';
import { answerTo, BRANCH, makePublishWorld } from './publish-helpers.mjs';
import { fromWords as events, inWords, NODES, play, sequence, shorten } from './publish-model.mjs';
import { LONG } from './shared-helpers.mjs';

const told = (events, decision) => { const r = play(events, decision); return r && `${r.message}: ${inWords(shorten(events, decision))}`; };
test('no sequence of events changes the live plan unasked, or passes over a change of somebody else', (t) => {
  let [all, questions] = [0, 0];
  for (const [count, length] of [[4000, 8], [8000, 14], [3000, 30], [600, 80]]) {
    for (let seed = 1; seed <= count; seed += 1) {
      const list = sequence(seed, length);
      let asked = 0;
      if (play(list, undefined, (_, x) => { asked = x.asked; })) assert.fail(`${told(list)} (seed ${seed}, ${length} events)`);
      all += length;
      questions += asked;
    }
  }
  t.diagnostic(`${questions} questions in ${all} events`);
});

// Each of these brought something back unasked, or lost an edit, under one of the rules before the present one.
const FOUND = [
  'edit C, publish take main, publishLate, revert C 3, publishLate, publish',
  'remove B, publish, discard B, merge, foreign B, publish',
  'remove B, remove C, publish take live, discard C, foreignRemove B, noPush, publishFails take main, publishRace take live',
  'edit B, publish, close, noPush take live, deleteBranch, publishFails, reopen, discard B, publishRace',
  'edit C, publish, remove A, publishFails take live, discard A, foreignRemove A, close, deleteBranch, publishFails take main',
  'remove C, publishFails, edit C, publish, discard C, foreignRemove C, publishLate take main',
  'edit B, publish take live, publishRace, rewrite 6, publish take main, cherryPick B, publish take main',
  'remove C, foreignRemove C, foreign A, publishFails take main, rewrite 4, editBack C 2, foreignRemove C, publish take live',
  'foreign A, publishFails take main, rewrite 6, foreignRemove B, remove B, revert B 3, publish take main',
  'edit C, publish take live, publishLate, foreignRemove C, remove C, publishFails, rewrite 4, merge, publishLate take live',
  'edit A notes, publish, discard A, foreign A, merge, publish',
  'edit A notes, publish, close, deleteBranch, discard A, publish, foreign A, publish, reopen, merge, publish',
  'edit C notes, publish take live, foreign C, publishFails take main, cherryPick C, publishRace take main',
  'edit A, publishRace take live, foreign A notes, publishFails take live, discard A, cherryPick A, publishKilled 5',
  'edit B notes, publish take main, foreign B, merge, revert B 7, publishRace take main, cherryPick B, publish take live',
  'edit A, publish, close, discard A, publish, reopen, merge, publish',
  'edit A, publish, close, discard A, edit B, publish, publish, merge, deleteBranch, reopenOlder 0, merge, deleteBranch, publish',
  'edit A, publish, close, edit A, publish, discard A, merge, deleteBranch, reopenOlder 0, publish',
  'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, discard A, publish, merge, deleteBranch, reopenOlder 0, merge, publish',
  'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, discard A, publish, merge, deleteBranch, reopenOlder 0, publish, merge, publish',
  'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, edit A, discard A, revert A 0, deleteBranch, reopenOlder 0, merge, publish',
  'edit A notes, publish, discard A, rename A, merge, publish',
  'edit A, publish, merge, revertMerge, publish',
  'edit A, publish, merge with-history, edit A, publishKilled 1, foreign B, publishKilled 1 take live, publish',
  'edit A, publish, edit A, publish, merge, revert A 0, foreign B, publish',
  'edit A, publish, close, discard A, edit B, publish, merge, publish, deleteBranch, reopenOlder 0, merge, publish',
];
test('the sequences that broke earlier rules', () => {
  for (const text of FOUND) assert.deepEqual([inWords(events(text)), told(events(text))], [text, null]);
});

test('the model notices decisions that break a promise', () => {
  const broken = {
    'the live plan always wins': (sides) => ({ ...decide(sides), merged: sides.live, asked: [], takenIn: [] }),
    'the target branch always wins': (sides) => ({ merged: sides.base, asked: [], takenIn: differing(sides.live, sides.base) }),
    'every difference is a question': (sides) => ({ ...decide(sides), asked: differing(sides.live, sides.base).filter((n) => !sides.take?.has(n)) }),
    'nothing is known of our batches': (sides) => decide({ ...sides, pushed: new Map() }),
    'nothing is known of the way of the target branch': (sides) => decide({ ...sides, way: new Map() }),
    'the order of our batches does not count': (sides) => decide({ ...sides, way: sides.way && new Map([...sides.way].map(([n, list]) => [n, list.slice(-1)])) }),
    'everything counts as ours': (sides) => decide({ ...sides, pushed: new Map([...sides.base.keys(), ...sides.old.keys()].map((n) => [n, [sides.base.get(n)]])) }),
    'a change of others is taken in if the live plan did not touch the node': (sides) => { const quiet = decide(sides).asked.filter((n) => sides.old.get(n) === sides.live.get(n)); return decide({ ...sides, take: new Map([...quiet.map((n) => [n, 'main']), ...(sides.take ?? [])]) }); },
    'only the first change of others is taken in, once in a while': (sides) => { const [n] = decide(sides).asked; return n && sides.base.size === 3 ? decide({ ...sides, take: new Map([[n, 'main'], ...(sides.take ?? [])]) }) : decide(sides); },
    'the answers are mixed up': (sides) => decide({ ...sides, take: new Map([...(sides.take ?? [])].map(([n, side]) => [n, side === 'main' ? 'live' : 'main'])) }),
  };
  for (const [name, decision] of Object.entries(broken)) assert.ok(Array.from({ length: 6000 }, (_, i) => i + 1).some((seed) => play(sequence(seed, seed > 3000 ? 40 : 14), decision)), name);
});

const START = ['A', 'B', 'C'];
const hasCommit = (w, name) => { try { git(w.remote, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`); return true; } catch { return false; } };
/** One event, done for real. A content is title/notes. */
function doIt(w, { op, node, pick, take }, seen) {
  const file = (dir) => path.join(dir, 'nodes', `${node.toLowerCase()}.json`);
  const text = (content, id = node) => { const [title, notes] = content.split('/'); return seen.template.replace('"id": "A"', `"id": "${id}"`).replace('"title": "A"', `"title": "${title}"`).replace('"notes": "A"', `"notes": "${notes}"`); };
  const upstream = (content) => w.upstream((dir) => (content === undefined ? fs.rmSync(file(dir), { force: true }) : fs.writeFileSync(file(dir), text(content))));
  const set = (content) => content.split('/').forEach((value, i) => { if (value !== seen.live.get(node).split('/')[i]) w.root('set', node, ['title', 'notes'][i], value, '--if-node', w.node(node).nodeRevision); });
  const publish = (more = {}, args = []) => {
    const r = w.publish(args, more);
    if (r.data?.code !== 'publish-conflict' || !take) return;
    // The model answers the files in their order; an ID stands for one of them.
    w.publish(answerTo(r, take === 'mixed' ? r.data.ids.map((id, i) => `${['main', 'live'][i % 2]}=${id}`) : take), more);
  };
  const all = (files) => { if (NODES.some(isChanged)) w.upstream((dir) => { for (const id of NODES) { const at = path.join(dir, 'nodes', `${id.toLowerCase()}.json`); if (files.has(id)) fs.writeFileSync(at, text(files.get(id), id)); else fs.rmSync(at, { force: true }); } }); };
  const hook = path.join(w.remote, 'hooks', 'pre-receive');
  // The model says which pull request changed how; numbers are given in the same order.
  const [was, is] = [seen.pull, seen.next.pull];
  const isPull = (state) => is?.state === state && (was?.id !== is.id || was.state !== state);
  const setPull = (state) => w.setGh({ pulls: w.gh().pulls.map((p) => (p.number === is.id ? { ...p, state } : p)) });
  const reopen = () => { if (!isPull('open')) return; if (!hasCommit(w, BRANCH)) git(w.remote, 'update-ref', `refs/heads/${BRANCH}`, seen.closed.get(is.id)); setPull('open'); };
  const isIn = (to) => seen.live.has(node) === to;
  const isChanged = (id) => seen.next.main.get(id) !== seen.main.get(id);
  ({
    edit: () => { if (isIn(true)) set(seen.next.live.get(node)); },
    remove: () => { if (isIn(true)) w.root('move-to-issue', node, 'o/r#1'); },
    discard: () => w.root('publish', '--discard', node, '--note', 'x'),
    publish: () => publish(),
    publishFails: () => { fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 }); publish(); fs.rmSync(hook); },
    noPush: () => publish({}, ['--no-push']),
    editBack: () => { if (isIn(true)) set(seen.next.live.get(node)); },
    fetch: () => git(w.repo, 'fetch', '-q', w.remote, '+main:refs/remotes/origin/main'),
    // What Git makes of a merge is the model's part here; publish-older.test.mjs has it with real Git.
    merge: () => { if (isPull('merged')) { all(seen.next.main); setPull('merged'); } },
    rename: () => all(seen.next.main),
    revertMerge: () => all(seen.next.main),
    close: () => { if (isPull('closed')) { seen.closed.set(is.id, git(w.remote, 'rev-parse', BRANCH)); setPull('closed'); } },
    reopen,
    reopenOlder: reopen,
    deleteBranch: () => { if (is && is.state !== 'open' && hasCommit(w, BRANCH)) git(w.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`); },
    // An error at that step leaves the same files and refs behind as a killed process; the locks have a test of their own.
    publishKilled: () => publish({ onStep: (name) => { if (name === { 0: 'written', 1: 'plan released', 3: 'pushed' }[pick % 4]) throw new Error('killed'); } }),
    foreign: () => upstream(seen.next.main.get(node)),
    foreignRemove: () => { if (seen.main.has(node)) upstream(undefined); },
    revert: () => { if (isChanged(node)) upstream(seen.next.main.get(node)); },
    rewrite: () => {
      const under = `main~${(pick % 3) + 1}`;
      if (!hasCommit(w, under)) return;
      const isOne = pick < 4 && git(w.remote, 'rev-parse', 'main^{tree}') !== git(w.remote, 'rev-parse', `${under}^{tree}`);
      git(w.remote, 'update-ref', 'refs/heads/main', isOne ? git(w.remote, 'commit-tree', 'main^{tree}', '-p', under, '-m', 'rewritten') : under);
    },
    cherryPick: () => { if (isChanged(node)) upstream(seen.next.main.get(node)); },
  })[op](pick);
}

test('the real command does what the model does, event by event', (t) => {
  const w = makePublishWorld(t, START.map((id) => ({ id, title: `${id}0`, notes: `${id}0` })));
  const template = git(w.remote, 'show', 'main:docs/roadmap/nodes/a.json').replace('"title": "A0"', '"title": "A"').replace('"notes": "A0"', '"notes": "A"');
  const both = ({ title, notes }) => `${title}/${notes}`;
  const titles = (names, read) => Object.fromEntries(NODES.filter((id) => names.includes(`${id.toLowerCase()}.json`)).map((id) => [id, both(JSON.parse(read(id.toLowerCase())))]));
  // The races need an exact moment, so they stay with the tests that name them.
  // The later ways of an older pull request are played with real Git in publish-older.test.mjs as well.
  // And a node that went to an issue cannot be added again under its ID, so a missing node is not edited.
  const real = (what, length) => (Array.isArray(what) ? what : sequence(what, length)).map((e) => (['publishRace', 'publishLate'].includes(e.op) ? { ...e, op: 'publish' } : e.op === 'publishKilled' && e.pick % 4 === 2 ? { ...e, pick: 1 } : e)).reduce((list, e) => {
    let isThere = true;
    play(list, undefined, (_, { live }) => { isThere = live.has(e.node); });
    return ['edit', 'editBack'].includes(e.op) && !isThere ? list : [...list, e];
  }, []);
  const seeds = LONG ? Array.from({ length: 12 }, (_, i) => i + 1) : [9];
  const short = FOUND.filter((text) => !/publish(Race|Late|Killed 2)/.test(text));
  const lists = [...seeds.map((seed) => [`seed ${seed}`, real(seed, LONG ? 25 : 16)]), ...(LONG ? short : short.slice(-3)).map((text) => [text, real(events(text))])];
  for (const [name, list] of lists) {
    const world = list === lists[0][1] ? w : makePublishWorld(t, START.map((id) => ({ id, title: `${id}0`, notes: `${id}0` })));
    const start = new Map(START.map((id) => [id, `${id}0/${id}0`]));
    let before = { live: start, main: start, pull: null, closed: new Map() };
    play(list, undefined, (event, after) => {
      const seen = { ...before, next: after, template: `${template}\n`, closed: before.closed };
      doIt(world, event, seen);
      const where = `${name}, after ${inWords(list.slice(0, list.indexOf(event) + 1))}`;
      assert.deepEqual(titles(fs.readdirSync(path.join(world.plan, 'nodes')), (id) => fs.readFileSync(path.join(world.plan, 'nodes', `${id}.json`), 'utf8')), Object.fromEntries([...after.live].sort()), `live plan, ${where}`);
      const names = git(world.remote, 'ls-tree', '--name-only', 'main', 'docs/roadmap/nodes/').split('\n').map((n) => path.posix.basename(n));
      assert.deepEqual(titles(names, (id) => git(world.remote, 'show', `main:docs/roadmap/nodes/${id}.json`)), Object.fromEntries([...after.main].sort()), `target branch, ${where}`);
      before = { ...after, closed: seen.closed };
    });
  }
});
