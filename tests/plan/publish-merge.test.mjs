// Publish and the changes of others on the target branch: it shows them, and never takes one in on its own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { changedFields, decide } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';
import { git, good } from './live-helpers.mjs';
import { answerTo, BRANCH, gitCount, makePublishWorld, note, refs, state, tip } from './publish-helpers.mjs';
import { items, LONG } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];
const json = (w, id) => JSON.parse(w.file(id));

test('a file goes out, or stays, or is asked about; only an answer brings a content of the target branch in', () => {
  const side = (v) => new Map(v ? [['f', v]] : []);
  const cases = [
    // old, live, way of the target branch since old, pushed since old -> what the next batch holds, or 'ask'
    ['1', '1', [], [], '1'], ['1', '2', [], [], '2'], [null, '1', [], [], '1'], ['1', null, [], [], null], ['1', '2', [], ['2'], '2'], // main did not move
    ['1', '2', ['2'], [], '2'], ['1', null, [null], [], null], [null, '1', ['1'], [], '1'], ['1', '1', ['2', '1'], [], '1'], // main has what live has
    ['1', '1', ['2'], ['2'], '1'], ['1', '3', ['2'], ['2'], '3'], ['1', '1', [null], [null], '1'], ['1', null, ['2'], ['2'], null], // our own arrival
    ['1', '4', ['2', '3'], ['2', '3'], '4'], ['1', '4', ['3'], ['2', '3'], '4'], ['1', '4', ['2', '3', '2'], ['2', '3', '2'], '4'],
    ['1', '1', ['2'], [], 'ask'], ['1', '3', ['2'], ['3', '1'], 'ask'], ['1', '1', [null], [], 'ask'], [null, null, ['1'], [], 'ask'], ['1', null, ['2'], [], 'ask'], ['1', '2', [null], ['2'], 'ask'],
    // back from our own batch, to what was there before or to an older batch; and any other step beside ours
    ['1', '2', ['2', '1'], ['2'], 'ask'], ['1', '4', ['2', '3', '2'], ['2', '3'], 'ask'], ['1', '4', ['3', '2'], ['2', '3'], 'ask'], ['1', '4', ['2', '2'], ['2'], 'ask'],
    ['1', '4', ['5', '1'], [], 'ask'], ['1', '4', ['5', '2'], ['2'], 'ask'], ['1', '4', ['2', '5'], ['2'], 'ask'], ['1', '4', ['2', '1', '2'], ['2'], 'ask'],
  ];
  for (const [o, l, line, ours, want] of cases) {
    const end = line.length ? line.at(-1) : o;
    const sides = { old: side(o), live: side(l), base: side(end), way: line.length ? new Map([['f', line.map((v) => v ?? undefined)]]) : new Map(), pushed: new Map([['f', ours.map((v) => v ?? undefined)]]) };
    const r = decide(sides);
    const text = JSON.stringify([o, l, line, ours]);
    assert.deepEqual([r.asked, r.takenIn], [want === 'ask' ? ['f'] : [], []], text);
    assert.equal(r.merged.get('f') ?? null, want === 'ask' ? l : want, text);
    if (want !== 'ask') continue;
    for (const [answer, content] of [['main', end], ['live', l]]) {
      const after = decide({ ...sides, take: new Map([['f', answer]]) });
      assert.deepEqual([after.asked, after.takenIn, after.merged.get('f') ?? null], [[], answer === 'main' ? ['f'] : [], content], text);
    }
  }
  // The target branch does not continue the old one: whatever changed or was pushed is shown.
  const lost = (o, l, b, ours) => decide({ old: side(o), live: side(l), base: side(b), way: null, pushed: new Map(ours ? [['f', [ours]]] : []) }).asked.length;
  assert.deepEqual([lost('1', '4', '1', '2'), lost('1', '4', '2', '2'), lost('1', '4', '5'), lost('1', '4', '4', '4'), lost('1', '4', '1')], [1, 1, 1, 0, 0]);
  assert.deepEqual([[null, null], [null, { id: 1, t: 2 }], [{ id: 1, t: 2 }, null], [{ id: 1, t: [1], n: 1 }, { id: 1, t: [1, 2] }]].map(([a, b]) => changedFields(a, b).join('+')), ['', 'id+t', 'id', 't+n']);
});

test('publish checks the target tip when the first-parent walk leaves out its final change', () => {
  const old = new Map([['unseen', 'old'], ['removed', 'old'], ['arrived', 'old'], ['reverted', 'old']]);
  const live = new Map([['unseen', 'live'], ['removed', 'live'], ['arrived', 'live'], ['reverted', 'live']]);
  const base = new Map([['unseen', 'main'], ['arrived', 'second'], ['reverted', 'old']]);
  const way = new Map([['removed', ['first']], ['arrived', ['first']], ['reverted', ['first']]]);
  const pushed = new Map([['removed', ['first']], ['arrived', ['first', 'second']], ['reverted', ['first']]]);
  assert.deepEqual(decide({ old, live, base, way, pushed }).asked, ['removed', 'reverted', 'unseen']);
});

test('a direct merge with the topic as first parent asks before restoring an already published change', (t) => {
  const w = makePublishWorld(t, ABC);
  const start = git(w.remote, 'rev-parse', 'main');
  const tree = git(w.remote, 'rev-parse', 'main^{tree}');
  note(w, 'A', 'published');
  w.good();
  w.squash();
  const published = git(w.remote, 'rev-parse', 'main');
  assert.equal(w.good().commit, null);
  assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), published);

  const topic = git(w.remote, 'commit-tree', tree, '-p', start, '-m', 'topic');
  const merged = git(w.remote, 'commit-tree', tree, '-p', topic, '-p', published, '-m', 'merge that drops A notes');
  git(w.remote, 'update-ref', 'refs/heads/main', merged, published);

  const question = w.asks('A');
  assert.deepEqual(question.data.nodes[0].fields, [{ field: 'notes', main: '', live: 'published' }]);
  assert.deepEqual(w.good(answerTo(question, 'live')).nodes.changed, ['A']);
  assert.deepEqual(w.at(w.repo, tip(w)), w.onDisk());
});

test('S3.5 after a squash merge nothing is unpublished and nothing is asked, also with a newer batch', (t) => {
  for (const keepBranch of [false, true]) {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    w.squash({ keepBranch });
    git(w.repo, 'fetch', '-q', w.remote, '+main:refs/remotes/origin/main');
    assert.equal(w.good(['--no-push']).base, git(w.liveDir, 'rev-parse', 'HEAD')); // looks at nothing, and must not forget our batch
    assert.deepEqual([w.good().commit, git(w.liveDir, 'status', '--porcelain')], [null, '']);
    assert.match(w.any('history').stderr, /0 plan file\(s\) are not in a published batch yet/);

    note(w, 'A', 'two');
    note(w, 'B', 'two');
    w.good();
    note(w, 'A', 'three');
    w.good(['--no-push']); // a newer batch, made before the merge was seen
    w.squash({ keepBranch });
    note(w, 'C', 'four');
    assert.deepEqual(w.good().nodes, { changed: ['A', 'C'], added: [], removed: [] });
    assert.deepEqual(w.at(w.repo, tip(w)), w.onDisk());
    assert.equal(json(w, 'A').notes, 'one\ntwo\nthree');
    w.squash();
    assert.equal(w.good().commit, null);
    note(w, 'C', 'five');
    w.good();
    w.good();
    assert.equal(refs(w).length, 1);
  }
});

test('S3.6 publish shows every change of others once, field by field, and changes nothing until root has answered all', (t) => {
  const w = makePublishWorld(t, [...ABC, { id: 'E' }]);
  note(w, 'A', 'mine');
  w.editUp('A', { title: 'theirs' });
  w.editUp('B', { title: 'theirs too', notes: 'x' });
  w.upstream((dir) => {
    fs.rmSync(path.join(dir, 'nodes', 'c.json'));
    fs.writeFileSync(path.join(dir, 'nodes', 'd.json'), fs.readFileSync(path.join(dir, 'nodes', 'e.json'), 'utf8').replaceAll('"E"', '"D"'));
  });
  const { error, data } = w.asks('A', 'B', 'C', 'D');
  const lines = error.split('\n');
  assert.match(lines[0], /^somebody changed main since the last publish: A, B, C, D\. Nothing was changed\. publish never takes such changes in on its own/);
  assert.deepEqual(lines.slice(1, -1).filter((l) => !l.startsWith('  D')), ['  A notes: main "" | live "mine"', '  A title: main "theirs" | live "A"', '  B notes: main "x" | live ""', '  B title: main "theirs too" | live "B"', '  C: gone on main | live has it']);
  assert.ok(lines.includes('  D title: main "D" | live has no such node'));
  assert.match(lines.at(-1), new RegExp(`--take main --digest ${data.digest} .*--take live --digest ${data.digest} `));
  assert.deepEqual(data.nodes.map((n) => [n.id, n.only ?? null]), [['A', null], ['B', null], ['C', 'live'], ['D', 'main']]);
  assert.deepEqual(data.nodes[1].fields, [{ field: 'notes', main: 'x', live: '' }, { field: 'title', main: 'theirs too', live: 'B' }]);

  const before = state(w);
  const refused = [
    [['--take', 'main'], /^an answer needs the --digest of what was shown: somebody changed main/], [['--take', 'main', '--digest', 'abc'], /^this is not what was shown/],
    [['--take', 'main=A', '--digest', data.digest], /^the answer leaves some of them open: /], [['--take', 'main', '--take', 'live=E', '--digest', data.digest], /^nothing was asked about E, and an ID must be written exactly: /],
  ];
  for (const [args, want] of refused) {
    const r = w.publish(args);
    assert.deepEqual([r.exit, r.data.digest], [5, data.digest]);
    assert.match(r.error, want);
  }
  for (const args of [['--take', 'A'], ['--take', 'base=A'], ['--take', 'main='], ['--take', 'main', '--take', 'live'], ['--take', 'main=A', '--take', 'live=A'], ['--digest', 'x'], ['--no-push', '--take', 'main']]) assert.equal(w.publish(args).usage, true, args.join(' '));
  assert.deepEqual(state(w), before);

  const r = w.good(['--take', 'main', '--take', 'live=A,C', '--digest', data.digest]);
  assert.deepEqual([r.takenIn, r.nodes], [['B', 'D'], { changed: ['A'], added: ['C'], removed: [] }]);
  assert.deepEqual([json(w, 'A').title, json(w, 'A').notes, json(w, 'B').title, json(w, 'D').title], ['A', 'mine', 'theirs too', 'D']);
  assert.deepEqual(good(w.any('history', 'B')).map((l) => [l.command, l.nodes[0].fields]), [['publish', ['taken in']]]);
  assert.equal(w.good().commit, r.commit); // asked once, and not again
  assert.match(w.publish(['--take', 'main', '--digest', data.digest]).error, /^nothing is asked any more/);
});

test('an answer fits only what was shown: a new change on either side asks again', (t) => {
  const w = makePublishWorld(t, ABC);
  w.editUp('A', { title: 'first' });
  const first = answerTo(w.asks('A'), 'main');
  note(w, 'B', 'an edit elsewhere changes nothing');
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'about\n')); // nor does a file that is no plan file
  assert.equal(w.asks('A').data.digest, first.at(-1));
  w.editUp('A', { title: 'second' });
  assert.match(w.publish(first).error, /^this is not what was shown.*\n {2}A title: main "second" \| live "A"/);
  const second = answerTo(w.asks('A'), 'main');
  note(w, 'A', 'mine');
  assert.match(w.publish(second).error, /^this is not what was shown/);
  const third = answerTo(w.asks('A'), 'main');
  w.editUp('C', { title: 'more' });
  assert.deepEqual(w.publish(third).data.ids, ['A', 'C']);
  assert.equal(json(w, 'A').title, 'A');
  w.answer('main');
  assert.deepEqual([json(w, 'A').title, json(w, 'A').notes, json(w, 'C').title], ['second', '', 'more']);
  assert.equal(fs.readFileSync(path.join(w.plan, 'README.md'), 'utf8').trim(), 'about');
});

test('the values in the question start shortly before their difference, on one line and without control characters', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', `${'same '.repeat(60)}\u001b[31mlive`);
  w.editUp('A', { notes: `${'same '.repeat(60)}main` });
  const line = w.asks('A').error.split('\n').find((l) => l.startsWith('  A notes:'));
  assert.match(line, /^ {2}A notes: main \.\.\.[same ]+main" \| live \.\.\.[same ]+(\\u001b)?\[31mlive"$/);
});

test('plan.json is asked about like a node, and a file that is only written differently is shown as that', (t) => {
  const w = makePublishWorld(t, ABC);
  w.upstream((dir) => {
    const file = path.join(dir, 'plan.json');
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), title: 'their title' }, null, 2)}\n`);
    const node = path.join(dir, 'nodes', 'b.json');
    fs.writeFileSync(node, JSON.stringify(JSON.parse(fs.readFileSync(node, 'utf8'))));
  });
  assert.match(w.asks('B', 'plan.json').error, /\n {2}B: the same values, written differently\n {2}plan\.json title: main "their title" \| live /);
  assert.deepEqual(w.answer(['main=plan.json', 'live=B']).takenIn, ['plan.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.plan, 'plan.json'), 'utf8')).title, 'their title');
});

test('a file whose ID belongs to another node is named by its file, so every answer means one of them', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.upstream((dir) => fs.writeFileSync(path.join(dir, 'nodes', 'd.json'), w.file('A'))); // what we brought, but to another file
  w.editUp('A', { title: 'theirs' });
  w.asks('A', 'd');
  assert.deepEqual([w.answer(['main=A', 'live=d']).nodes, json(w, 'A').title], [{ changed: [], added: [], removed: ['d'] }, 'theirs']);
});

test('a node set back after its batch was merged stays as it is in the live plan, and the next batch says so', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'too early');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'wrong node'));
  w.squash();
  assert.deepEqual([w.good().nodes.changed, json(w, 'A').notes], [['A'], '']);
  assert.equal(JSON.parse(git(w.repo, 'show', `${tip(w)}:docs/roadmap/nodes/a.json`)).notes, '');
});

test('--no-push looks at nothing on the target branch', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.editUp('A', { title: 'theirs' });
  git(w.repo, 'fetch', '-q', w.remote, '+main:refs/remotes/origin/main');
  const head = git(w.liveDir, 'rev-parse', 'HEAD');
  assert.deepEqual([w.good(['--no-push']).takenIn, git(w.liveDir, 'rev-parse', 'HEAD')], [[], head]);
  w.asks('A');
});

test('a pull request merged between the comparison and the push still counts as ours the next time', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  good(w.root('publish', '--discard', 'A', '--note', 'wrong node'));
  note(w, 'B', 'more');
  w.good([], { onStep: (name) => { if (name === 'plan released') w.squash(); } });
  assert.deepEqual([w.good().nodes.changed, json(w, 'A').notes], [['A', 'B'], '']);
});

test('one publish for each pull request: batches and Git processes stay few, however often', (t) => {
  const w = makePublishWorld(t, ABC);
  const allRefs = () => git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/plan/').split('\n').filter(Boolean).length;
  const seen = [];
  for (let i = 0; i < (LONG ? 50 : 7); i += 1) {
    note(w, 'ABC'[i % 3], `round ${i}`);
    if (i % 5 === 1) good(w.root('publish', '--discard', 'ABC'[i % 3], '--note', 'not now'));
    if (i % 5 === 1) note(w, 'ABC'[(i + 1) % 3], `instead ${i}`);
    const before = gitCount();
    w.good();
    seen.push([gitCount() - before, allRefs()]);
    w.squash(); // and GitHub deletes the branch
  }
  const [first, ...later] = [seen.slice(1, 4), seen.slice(4)].map((part) => part.reduce((max, x) => max.map((m, i) => Math.max(m, x[i])), [0, 0]));
  assert.deepEqual(later[0].map((x, i) => x <= first[i]), [true, true], `most of rounds 2 to 4: ${first}, later: ${later[0]} (Git processes, refs)`);
  assert.ok(first[0] <= 32 && first[1] <= 2, `${first}`);
});

test('a pull request that stays open: publish does not get slower, and keeps one batch', (t) => {
  const w = makePublishWorld(t, ABC);
  const rounds = [];
  let lockedAt;
  const onStep = (name) => { if (name === 'plan locked') lockedAt = performance.now(); if (name === 'plan released') rounds.at(-1).ms = performance.now() - lockedAt; };
  for (let i = 0; i < (LONG ? 30 : 6); i += 1) {
    note(w, 'A', `round ${i}`);
    w.editUp('B', { title: `theirs ${i}` }); // so there is something to ask and to compare every time
    const answer = answerTo(w.asks('B'), i % 2 ? 'main' : 'live');
    rounds.push({});
    const before = gitCount();
    w.good(answer, { onStep });
    Object.assign(rounds.at(-1), { processes: gitCount() - before, refs: refs(w).length });
  }
  t.diagnostic(`Git processes, ms under the plan lock: ${rounds.map((r) => `${r.processes}/${Math.round(r.ms)}`).join(' ')}`);
  assert.equal(w.gh().pulls.length, 1);
  assert.ok(rounds.every((r) => r.refs === 1));
  assert.ok(rounds.at(-1).processes <= Math.max(...rounds.slice(1, 4).map((r) => r.processes)), 'as many Git processes as at the start');
  // Every one of these batches can still be told from a change of somebody else.
  note(w, 'A', 'later');
  w.squash({ keepBranch: true });
  assert.deepEqual(w.good().nodes.changed, ['A']);
});

test('a rewritten target branch and incomplete shallow history ask for decisions by node', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'ours');
  w.good();
  w.squash({ keepBranch: true });
  w.editUp('B', { title: 'theirs' });
  w.answer('main');
  git(w.remote, 'update-ref', 'refs/heads/main', 'main~2'); // our merge and their change are gone
  const rewrite = w.asks('A', 'B');
  assert.match(rewrite.error, /main was rewritten since the last publish/);
  assert.match(rewrite.error, /Choosing one side for every item can overwrite live edits or restore changes removed on main/);
  assert.doesNotMatch(rewrite.error, /changed both|answer for all/);
  assert.match(rewrite.error, /\n {2}A notes: main "" \| live "ours"\n {2}B title: main "B" \| live "theirs"\n/);
  assert.deepEqual([json(w, 'A').notes, json(w, 'B').title], ['ours', 'theirs']);
  w.answer(['live=A', 'main=B']);
  assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), git(w.remote, 'rev-parse', 'main'));

  w.editUp('B', { title: 'one' });
  w.editUp('C', { title: 'two' });
  git(w.repo, 'fetch', '-q', '--depth', '1', w.remote, '+main:refs/remotes/origin/main');
  const shallow = w.asks('B', 'C');
  assert.match(shallow.error, /This shallow clone may lack the history of main since the last publish/);
  assert.doesNotMatch(shallow.error, /was rewritten|answer for all/);
  assert.deepEqual(w.answer('main').takenIn, ['B', 'C']);
});

test('without its record of batches, or with a damaged one, publish asks about our own arrival too', (t) => {
  const file = (w, name) => path.join(git(w.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), name);
  const ways = [
    (w, ref) => git(w.repo, 'update-ref', '-d', ref),
    (w, ref) => fs.writeFileSync(file(w, ref), ''), // as after a power cut
    (w, ref) => { const sha = git(w.repo, 'rev-parse', ref); fs.rmSync(file(w, `objects/${sha.slice(0, 2)}/${sha.slice(2)}`), { force: true }); },
  ];
  for (const damage of ways) {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'one');
    w.good();
    w.squash();
    note(w, 'A', 'two');
    const [ref] = refs(w);
    damage(w, ref);
    const { ids } = w.publish().data;
    assert.deepEqual(ids, ['A']);
    assert.deepEqual([w.answer('live').nodes.changed, json(w, 'A').notes, refs(w).length], [['A'], 'one\ntwo', 1]);
    assert.equal(git(w.remote, 'rev-parse', BRANCH), tip(w));
  }
});

test('the batches of release 0.2.0 count as they are', (t) => {
  const w = makePublishWorld(t, ABC);
  note(w, 'A', 'one');
  const { commit } = w.good();
  for (const ref of refs(w)) git(w.repo, 'update-ref', '-d', ref);
  for (const ref of ['batches/roadmap/1', 'batch-begun/roadmap/1', 'batch-ends/roadmap']) git(w.repo, 'update-ref', `refs/plan/${ref}`, commit);
  note(w, 'A', 'two');
  w.good();
  w.squash();
  note(w, 'A', 'three');
  assert.deepEqual([w.good().nodes.changed, refs(w).length], [['A'], 1]);
});
