// Random sequences of events against the promises of publish; see publish-model.mjs. First the decision alone, by the
// thousand, then a few of the same sequences with the real command and real Git, which must do what the model does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decide } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { git } from './live-helpers.mjs';
import { BRANCH, makePublishWorld } from './publish-helpers.mjs';
import { fromWords as events, inWords, KNOWN_LIMIT, NODES, play, sequence, shorten } from './publish-model.mjs';
import { LONG } from './shared-helpers.mjs';

const told = (events, decision) => { const r = play(events, decision); return r && `${r.message}: ${inWords(shorten(events, decision))}`; };
test('no sequence of events brings back what was reverted, or loses an edit or a decision without a conflict', (t) => {
  let limits = 0;
  for (const [count, length] of [[4000, 8], [8000, 14], [3000, 30], [600, 80]]) {
    for (let seed = 1; seed <= count; seed += 1) {
      let met = 0;
      if (play(sequence(seed, length), undefined, (_, x) => { met = x.limits; })) assert.fail(`${told(sequence(seed, length))} (seed ${seed}, ${length} events)`);
      limits += met;
    }
  }
  t.diagnostic(`KNOWN LIMIT, met ${limits} times: ${KNOWN_LIMIT}`);
});

// Each of these broke a promise once, in a released state of the branch or while the decision was written.
const FOUND = {
  'a reverted node came back, because an old batch still held it': 'edit C, publish take base, publishLate, revert C 3, publishLate, publish',
  'a discard was lost when somebody changed the merged node': 'remove B, publish, discard B, merge, foreign B, publish',
  'the deletion in a batch that was never pushed settled an older batch': 'remove B, remove C, publish take live, discard C, foreignRemove B, noPush, publishFails take base, publishRace take live',
  'the end of a deleted branch was forgotten, and the branch came back': 'edit B, publish, close, noPush take live, deleteBranch, publishFails, reopen, discard B, publishRace',
  'a batch that was never pushed counted as arrived': 'edit C, publish, remove A, publishFails take live, discard A, foreignRemove A, close, deleteBranch, publishFails take base',
  'a batch whose push failed counted as arrived, because a later one was pushed': 'remove C, publishFails, edit C, publish, discard C, foreignRemove C, publishLate take base',
  'after a rewrite a merged batch counted as not yet arrived': 'edit B, publish take live, publishRace, rewrite 6, publish take base, cherryPick B, publish take base',
  'after a rewrite an edit back to an older content was kept against a deletion': 'remove C, foreignRemove C, foreign A, publishFails take base, rewrite 4, editBack C 2, foreignRemove C, publish take live',
  'a rewrite hid that the target branch had come back': 'foreign A, publishFails take base, rewrite 6, foreignRemove B, remove B, revert B 3, publish take base',
  'a batch arrived a second time after a rewrite had removed it': 'edit C, publish take live, publishLate, foreignRemove C, remove C, publishFails, rewrite 4, merge, publishLate take live',
  'Git merged a discarded field beside the change of somebody else': 'edit A notes, publish, discard A, foreign A, merge, publish',
  'the same with an older pull request, after that change was taken in': 'edit A notes, publish, close, deleteBranch, discard A, publish, foreign A, publish, reopen, merge, publish',
  'our whole file was put over a later change of another field': 'edit C notes, publish take live, foreign C, publishFails take base, cherryPick C, publishRace take base',
  'a refused push of the same content counted as expected on the new target branch': 'edit A, publishRace take live, foreign A notes, publishFails take live, discard A, cherryPick A, publishKilled 5',
  'a merged and reverted field was expected a second time': 'edit B notes, publish take base, foreign B, merge, revert B 7, publishRace take base, cherryPick B, publish take live',
  'a closed pull request was opened again after a discard': 'edit A, publish, close, discard A, publish, reopen, merge, publish',
};
for (const [name, text] of Object.entries(FOUND)) {
  test(`found by the model: ${name}`, () => {
    assert.equal(inWords(events(text)), text); // read as it is written
    assert.equal(told(events(text)), null);
  });
}

// An older, closed pull request that somebody opens again.
const OLDER = {
  'its batch was forgotten, and it was merged before the next publish': 'edit A, publish, close, discard A, edit B, publish, publish, merge, deleteBranch, reopenOlder 0, merge, deleteBranch, publish',
  'the batch after it was merged, but counts as never pushed': 'edit A, publish, close, edit A, publish, discard A, merge, deleteBranch, reopenOlder 0, publish',
  'two batches had arrived since': 'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, discard A, publish, merge, deleteBranch, reopenOlder 0, merge, publish',
  'the same, seen by a publish before': 'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, discard A, publish, merge, deleteBranch, reopenOlder 0, publish, merge, publish',
  'somebody had reverted the target branch': 'edit A, publish, close, deleteBranch, discard A, edit A, publish, merge, edit A, discard A, revert A 0, deleteBranch, reopenOlder 0, merge, publish',
};
test('the known limit is counted, and nothing else is excused with it', (t) => {
  const text = 'edit A, publish take live, merge, revert A 5, publishKilled 4 take base, remove A, editBack A 0, rewrite 1, cherryPick A, publishLate';
  let met = 0;
  const watch = (_, x) => { met = x.limits; };
  assert.deepEqual([inWords(events(text)), play(events(text), undefined, watch), met], [text, null, 1]);
  assert.deepEqual([play(events(text.replace(', rewrite 1', '')), undefined, watch), met], [null, 0]);
  t.diagnostic(`KNOWN LIMIT, met once in: ${text}`);
  const readme = fs.readFileSync(new URL('../../plugins/imperium-tools/tools/plan/README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(KNOWN_LIMIT), 'the README names it in the same words');
});

for (const [name, text] of Object.entries(OLDER)) {
  test(`an older pull request comes back: ${name}`, () => {
    assert.equal(inWords(events(text)), text);
    assert.equal(told(events(text)), null);
  });
}

test('the model notices decisions that break a promise', () => {
  const broken = {
    'the live plan always wins': (sides) => ({ ...decide(sides), merged: sides.live, conflicts: new Map(), takenIn: [] }),
    'the target branch always wins': (sides) => ({ ...decide(sides), merged: sides.base, conflicts: new Map() }),
    'every difference is a conflict': (sides) => { const all = [...new Set([...sides.live.keys(), ...sides.base.keys()])].filter((n) => sides.live.get(n) !== sides.base.get(n) && !sides.take?.has(n)); return { ...decide(sides), conflicts: new Map(all.map((n) => [n, { reason: 'both', fields: [] }])) }; },
    'nothing is known of our batches': (sides) => decide({ ...sides, ours: new Map() }),
    'a content is forgotten when it is not expected any more': (sides) => decide({ ...sides, ours: new Map([...sides.ours].map(([n, list]) => [n, list.filter((x) => x.out)])) }),
    'a content that has arrived may arrive again': (sides) => decide({ ...sides, ours: new Map([...sides.ours].map(([n, list]) => [n, list.map((x) => ({ ...x, out: x.fields }))])) }),
    'only whole files are compared': (sides) => decide({ ...sides, ours: new Map([...sides.ours].map(([n, list]) => [n, list.map((x) => ({ ...x, fields: [] }))])) }),
    'nothing is known of the way of the target branch': (sides) => decide({ ...sides, mainline: new Map() }),
  };
  for (const [name, decision] of Object.entries(broken)) assert.ok(Array.from({ length: 6000 }, (_, i) => i + 1).some((seed) => play(sequence(seed, seed > 3000 ? 40 : 14), decision)), name);
});

const hasCommit = (w, name) => { try { git(w.remote, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`); return true; } catch { return false; } };
/** One event, done for real. A content is title/notes. */
function doIt(w, { op, node, pick, take }, seen) {
  const file = (dir) => path.join(dir, 'nodes', `${node.toLowerCase()}.json`);
  const text = (content) => { const [title, notes] = content.split('/'); return seen.template.replace('"id": "A"', `"id": "${node}"`).replace('"title": "A"', `"title": "${title}"`).replace('"notes": "A"', `"notes": "${notes}"`); };
  const upstream = (content) => w.upstream((dir) => (content === undefined ? fs.rmSync(file(dir), { force: true }) : fs.writeFileSync(file(dir), text(content))));
  const set = (content) => content.split('/').forEach((value, i) => { if (value !== seen.live.get(node).split('/')[i]) w.root('set', node, ['title', 'notes'][i], value, '--if-node', w.node(node).nodeRevision); });
  const publish = (more = {}, args = []) => {
    const r = w.publish(args, more);
    if (r.data?.code !== 'publish-conflict' || !take) return;
    w.publish([...args, '--take', `${take}=${r.data.ids.join(',')}`], more);
  };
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
    merge: () => { if (isPull('merged')) { if (NODES.some(isChanged)) w.squash({ keepBranch: true }); else setPull('merged'); } },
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
  const w = makePublishWorld(t, NODES.map((id) => ({ id, title: `${id}0`, notes: `${id}0` })));
  const template = git(w.remote, 'show', 'main:docs/roadmap/nodes/a.json').replace('"title": "A0"', '"title": "A"').replace('"notes": "A0"', '"notes": "A"');
  const both = ({ title, notes }) => `${title}/${notes}`;
  const titles = (names, read) => Object.fromEntries(NODES.filter((id) => names.includes(`${id.toLowerCase()}.json`)).map((id) => [id, both(JSON.parse(read(id.toLowerCase())))]));
  // The races need an exact moment, so they stay with the tests that name them.
  // The later ways of an older pull request are played with real Git in publish-older.test.mjs as well.
  // And a node that went to an issue cannot be added again under its ID, so a missing node is not edited.
  const real = (seed, length) => sequence(seed, length).map((e) => (['publishRace', 'publishLate'].includes(e.op) ? { ...e, op: 'publish' } : e.op === 'publishKilled' && e.pick % 4 === 2 ? { ...e, pick: 1 } : e)).reduce((list, e) => {
    let isThere = true;
    play(list, undefined, (_, { live }) => { isThere = live.has(e.node); });
    return ['edit', 'editBack'].includes(e.op) && !isThere ? list : [...list, e];
  }, []);
  const seeds = LONG ? Array.from({ length: 12 }, (_, i) => i + 1) : [9];
  const lists = [...seeds.map((seed) => [`seed ${seed}`, real(seed, LONG ? 25 : 16)]), ...Object.entries(OLDER).slice(0, LONG ? undefined : 2).map(([name, text]) => [name, events(text)]), ['two fields', events(FOUND['Git merged a discarded field beside the change of somebody else'])], ['after a rewrite', events('edit B, publish, merge, publish, rewrite 6, publish take base, cherryPick B, publish, publish take base')]];
  for (const [name, list] of lists) {
    const world = list === lists[0][1] ? w : makePublishWorld(t, NODES.map((id) => ({ id, title: `${id}0`, notes: `${id}0` })));
    const start = new Map(NODES.map((id) => [id, `${id}0/${id}0`]));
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
