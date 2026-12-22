// Many processes on one plan. Numbers in the names are the acceptance checks of the change.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { loadSnapshot, reading } from '../../plugins/imperium-tools/tools/plan/snapshot.mjs';
import { cli, cliSync, deadLock, good, items, LONG, NEW, OLD, plant } from './shared-helpers.mjs';
import { add, makePlan, must } from './sync-helpers.mjs';

const each = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

test('S1.1 sixteen processes read one node and write its notes back with a line added: all lines are there', async (t) => {
  const dir = plant(t, [{ id: 'A' }]);
  const tries = await each(16, async (i) => {
    let node = good(await cli(dir, 'show', 'A'));
    for (let n = 1; n <= 50; n += 1) {
      const r = await cli(dir, 'set', 'A', 'notes', `${node.notes}line ${i};`, '--if-node', node.nodeRevision);
      if (r.code === 0) return n;
      assert.equal(r.code, 5, r.stderr);
      node = { ...r.error.conflicts[0].node, nodeRevision: r.error.conflicts[0].nodeRevision };
    }
    return assert.fail('no success in 50 tries');
  });
  const lines = good(await cli(dir, 'show', 'A')).notes.split(';').filter(Boolean).sort();
  assert.deepEqual(lines, Array.from({ length: 16 }, (_, i) => `line ${i}`).sort());
  assert.ok(Math.max(...tries) > 1, 'they did collide');
});

test('S1.2 foreign notes, ticks and links do not disturb an edit; a change of the graph refuses --if-graph', async (t) => {
  const dir = plant(t, [{ id: 'A' }, { id: 'B', acceptance: items('B', 2) }, { id: 'C' }, { id: 'D' }]);
  const rev = async (id) => good(await cli(dir, 'show', id)).nodeRevision;
  const graph = async () => good(await cli(dir, 'revision')).graph;
  let [a, g] = [await rev('A'), await graph()];
  for (const foreign of [['--note', 'x'], ['--pr', 'acme/api#1'], ['--check', '1', '--if-node', await rev('B')]]) {
    if (foreign[0] === '--check') foreign[3] = await rev('B');
    good(await cli(dir, 'set', 'B', ...foreign));
  }
  good(await cli(dir, 'set', 'B', 'status', 'in progress'));
  a = good(await cli(dir, 'set', 'A', 'title', 'new', '--if-node', a)).nodeRevision;
  good(await cli(dir, 'dep', 'add', 'A', 'B', '--if-graph', g, '--if-node', a));
  good(await cli(dir, 'gate', 'add', 'G', '--node', 'D'));
  for (const change of [['dep', 'add', 'C', 'B'], ['gate', 'close', 'G'], ['set', 'D', 'status', 'done']]) {
    g = await graph();
    good(await cli(dir, ...change));
    const r = await cli(dir, 'dep', 'add', 'C', 'A', '--if-graph', g);
    assert.equal(r.code, 5, `${change.join(' ')}: ${r.stderr}`);
    assert.equal(r.error.graph, await graph());
    assert.equal(good(await cli(dir, 'show', 'C')).depends.includes('A'), false);
  }
});

test('S1.3 with the fresh lock of a dead process, show answers at once and the rest wait for its recovery', async (t) => {
  const dir = plant(t, [{ id: 'A' }, { id: 'B' }]);
  deadLock(dir);
  const started = performance.now();
  assert.equal(good(await cli(dir, 'show', 'A')).id, 'A');
  assert.ok(performance.now() - started < 2000);
  const [list, ready, set] = await Promise.all([cli(dir, 'list'), cli(dir, 'ready'), cli(dir, 'set', 'A', '--note', 'after')]);
  assert.equal(good(list).length, 2);
  assert.deepEqual(good(ready), ['A', 'B']);
  good(set);
  assert.match(set.stderr, /process \d+ holds/);
  assert.ok(performance.now() - started < 45000);
});

test('S1.4 many processes read and edit without pauses: only conflicts are refused and no reported edit is lost', async (t) => {
  const [processes, seconds] = LONG ? [16, 60] : [8, 20];
  const dir = plant(t, Array.from({ length: 600 }, (_, i) => ({ id: `N${i}`, acceptance: items(`N${i}`, 5), depends: i > 9 ? [`N${i % 10}`] : [] })));
  const end = performance.now() + seconds * 1000;
  const expected = []; // [id, what the node must show]
  const counts = { commands: 0, conflicts: 0 };
  await each(processes, async (w) => {
    let seed = w * 7919 + 1;
    const random = (n) => { seed = (seed * 48271) % 0x7fffffff; return seed % n; };
    const ask = async (...args) => {
      const r = await cli(dir, ...args);
      counts.commands += 1;
      if (r.code === 5) counts.conflicts += 1;
      assert.ok(r.code === 0 || r.code === 5, `${args.join(' ')}: ${r.code} ${r.stderr}`);
      return r;
    };
    for (let n = 0; performance.now() < end; n += 1) {
      const id = `N${random(4) === 0 ? random(4) : random(600)}`;
      const mark = `<${w}.${n}>`;
      const kind = random(100);
      const edit = async (args, seen) => { if ((await ask('set', id, ...args)).code === 0) expected.push([id, seen]); };
      if (kind < 40) await ask('show', id);
      else if (kind < 50) await ask('list');
      else if (kind < 55) await ask('ready');
      else if (kind < 62) await ask('set', id, 'status', ['pending', 'in progress', 'in review'][random(3)]);
      else if (kind < 72) {
        const i = random(5);
        await edit(['--check', String(i + 1), '--if-node', (await ask('show', id)).data.nodeRevision], (x) => x.acceptance[i].done);
      } else if (kind < 82) await edit(['--note', mark], (x) => x.notes.includes(mark));
      else if (kind < 90) await edit(['--pr', `acme/api#${w * 100000 + n + 1}`], (x) => x.prs.includes(`acme/api#${w * 100000 + n + 1}`));
      else {
        const { data } = await ask('show', id);
        await edit(['notes', `${data.notes}${mark}`, '--if-node', data.nodeRevision], (x) => x.notes.includes(mark));
      }
    }
  });
  const nodes = new Map(good(await cli(dir, 'list')).map((x) => [x.id, x]));
  const lost = expected.filter(([id, seen]) => !seen(nodes.get(id)));
  assert.deepEqual(lost.map(([id]) => id), []);
  assert.equal(good(await cli(dir, 'check')).errors, 0);
  t.diagnostic(`${processes} processes, ${seconds} s: ${counts.commands} commands, ${counts.conflicts} conflicts, ${expected.length} edits checked`);
  assert.ok(expected.length > 20);
});

/** Reads the plan again and again in this process while a child splits and merges; both files must always fit together. */
async function readBesideSplits(t, tool) {
  const dir = plant(t, [{ id: 'A', acceptance: items('A', 3) }, { id: 'Z' }]);
  const script = path.join(path.dirname(dir), 'writer.mjs');
  fs.writeFileSync(script, `import { run } from ${JSON.stringify(pathToFileURL(tool).href)};
process.on('disconnect', () => process.exit());
let ok = 0;
const step = (n) => {
  const guard = ${tool === NEW} ? ['--if-node', JSON.parse(run(['show', 'A', '--json', '--plan', ${JSON.stringify(dir)}]).value).nodeRevision] : [];
  const made = run(['split', 'A', '--part', 'B' + n + '=1', ...guard, '--plan', ${JSON.stringify(dir)}]);
  if (made.ok) { ok += 1; while (!run(['merge', 'A', 'B' + n, '--as', 'A', '--plan', ${JSON.stringify(dir)}]).ok); }
  process.send(ok);
  setTimeout(step, 25, n + 1);
};
step(0);`);
  const child = fork(script);
  t.after(() => child.kill());
  let writes = 0;
  child.on('message', (n) => { writes = n; });
  const reads = LONG ? 10000 : 1500;
  for (let n = 0; n < reads; n += 1) {
    const r = run(['list', '--json', '--plan', dir]);
    assert.ok(r.ok, r.error);
    const nodes = JSON.parse(r.value);
    const aliases = new Set(nodes.flatMap((x) => x.aliases));
    assert.equal(nodes.reduce((sum, x) => sum + x.acceptance.length, 0), 3, r.value);
    assert.ok(nodes.every((x) => !aliases.has(x.id)), r.value);
    if (n % 20 === 0) await new Promise((resolve) => { setImmediate(resolve); });
  }
  t.diagnostic(`${reads} reads beside ${writes} splits and merges`);
  assert.ok(writes > 3, `${writes} writes`);
}
test('S1.5 a reader never sees half of a change, with this version as the writer', (t) => readBesideSplits(t, NEW));
test('S1.5 a reader never sees half of a change, with the previous release as the writer', (t) => readBesideSplits(t, OLD));

/** Read through `reading` with a load that lets something happen in the middle of its first call. Returns the loads. */
function readWhile(dir, during, options = {}) {
  let loads = 0;
  const r = reading({ dir, lockWaitMs: 0, ...options }, (state) => ({ ok: true, value: [...state.nodes.values()].map((n) => n.title).join() }), (ctx, o) => {
    loads += 1;
    const state = loadSnapshot(ctx, o);
    during(loads);
    return state;
  });
  return { loads, r };
}
test('S1.5 a whole edit in the middle of a read makes it read again', (t) => {
  const dir = plant(t, [{ id: 'A' }, { id: 'B' }]);
  const seen = readWhile(dir, (n) => { if (n === 1) assert.ok(run(['set', 'A', 'title', 'new', '--plan', dir]).ok); });
  assert.deepEqual([seen.loads, seen.r.value], [2, 'new,B']);
  const added = readWhile(dir, (n) => { if (n === 1) assert.ok(run(['add', 'C', '--title', 'C', '--plan', dir]).ok); });
  assert.deepEqual([added.loads, added.r.value], [2, 'new,B,C']);
});

test('S1.5 a lock at the first or the last look makes a read start again, though no file changed', (t) => {
  const dir = plant(t, [{ id: 'A' }]);
  const lock = path.join(dir, '.plan.lock');
  const last = readWhile(dir, (n) => { if (n === 1) fs.writeFileSync(lock, `${process.pid}-x\n`); else fs.rmSync(lock, { force: true }); });
  // While the lock is there nothing is loaded, so the read under the lock is refused.
  assert.deepEqual([last.loads, last.r.ok], [1, false]);
  assert.match(last.r.error, /another writer holds/);
  const first = readWhile(dir, () => { fs.rmSync(lock, { force: true }); });
  assert.deepEqual([first.loads, first.r.ok], [0, false]);
});

test('S1.9 after a split, no command acts on an item by its old number; numbers and notes always need the revision', (t) => {
  const dir = plant(t, [{ id: 'A', acceptance: items('A', 4) }]);
  const go = (...args) => cliSync(NEW, dir, ...args);
  const { nodeRevision } = good(go('show', 'A'));
  good(go('split', 'A', '--part', 'B=1', '--if-node', nodeRevision));
  const before = good(go('list'));
  // Item 3 of the old reading is item 2 now, so nothing may be done to "3", with the old revision or with none.
  for (const byNumber of [['set', 'A', '--check', '3'], ['set', 'A', '--uncheck', '3'], ['split', 'A', '--part', 'C=2,3'], ['accept', 'A', '--met', '3', '--title-covered', 'yes'], ['accept', 'A', '--unmet', '3=x', '--title-covered', 'yes']]) {
    assert.equal(go(...byNumber, '--if-node', nodeRevision).code, 5, byNumber.join(' '));
    const bare = go(...byNumber);
    assert.equal(bare.code, 2, byNumber.join(' '));
    assert.match(bare.error.error, /--if-node.*show A --json/);
  }
  assert.deepEqual(good(go('list')), before);
  for (const args of [['set', 'A', '--check', '1'], ['set', 'A', '--uncheck', '1'], ['set', 'A', 'notes', 'x'], ['accept', 'A', '--met', '1', '--title-covered', 'yes'],
    ['accept', 'A', '--unmet', '1=x', '--title-covered', 'yes'], ['set', 'A', '--check', '1', '--if-node', `B=${nodeRevision}`]]) {
    const refusal = go(...args);
    assert.equal(refusal.code, 2, args.join(' '));
    assert.match(refusal.error.error, /--if-node.*show A --json.*--note/);
  }
  good(go('set', 'A', '--note', 'x', '--pr', 'o/r#1', '--issue', 'o/r#2', '--accept', 'more'));
});

test('S1.10 a conflict answers with the present node, and a second try with its revision succeeds', (t) => {
  const dir = plant(t, [{ id: 'A' }, { id: 'B' }]);
  const go = (...args) => cliSync(NEW, dir, ...args);
  const [a, b] = ['A', 'B'].map((id) => good(go('show', id)).nodeRevision);
  good(go('set', 'A', 'title', 'theirs'));
  const before = fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8');
  const r = go('set', 'A', 'title', 'mine', '--if-node', `A=${a},B=${b}`);
  assert.equal(r.code, 5);
  assert.deepEqual([r.error.ok, r.error.code, r.error.conflicts.length, r.error.conflicts[0].node.title], [false, 'conflict', 1, 'theirs']);
  assert.equal(fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8'), before);
  assert.equal(good(go('set', 'A', 'title', 'mine', '--if-node', r.error.conflicts[0].nodeRevision)).nodeRevision, good(go('show', 'A')).nodeRevision);
  good(go('move-to-issue', 'B', 'o/r#1'));
  assert.deepEqual(go('set', 'A', 'size', 'large', '--if-node', `B=${b}`).error.conflicts, [{ id: 'B', nodeRevision: null, node: null }]);
});

test('guards that make no sense are usage errors', (t) => {
  const dir = plant(t, [{ id: 'A' }]);
  const rev = '0123456789abcdef';
  for (const args of [['set', 'A', 'size', 'large', '--if-node', 'xyz'], ['set', 'A', 'size', 'large', '--if-graph', 'xyz'], ['add', 'B', '--title', 'x', '--if-node', rev],
    ['list', '--if-node', `A=${rev}`], ['render', '--if-graph', rev], ['set', 'A', 'size', 'large', '--if-node', `A=${rev},A=${rev.replace('0', '1')}`], ['set', 'A', '--if-node', '--if-graph', rev]]) {
    assert.equal(cliSync(NEW, dir, ...args).code, 2, args.join(' '));
  }
});

test('S1.11 set works while another node is broken; list reports the fault; missing nodes are named as before', (t) => {
  const dir = plant(t, [{ id: 'A' }, { id: 'B' }, { id: 'C' }]);
  const go = (...args) => cliSync(NEW, dir, ...args);
  good(go('merge', 'A', 'B', '--as', 'A'));
  fs.writeFileSync(path.join(dir, 'nodes', 'c.json'), '{');
  good(go('set', 'A', '--note', 'fine', 'group', 'new group'));
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).groups.some((g) => g.id === 'new group'));
  assert.equal(good(go('show', 'A')).notes, 'fine');
  assert.match(go('list').error.error, /1 problem.*c\.json: not valid JSON/);
  fs.rmSync(path.join(dir, 'nodes', 'c.json'));
  for (const id of ['B', 'NOPE']) {
    for (const args of [['set', id, '--note', 'x'], ['show', id]]) assert.equal(go(...args).error.error, cliSync(OLD, dir, ...args).error.error);
  }
});

test('S1.12 sync --apply keeps an edit made while GitHub answered', (t) => {
  const p = makePlan(t, [add('DB-3'), add('DB-4')]);
  p.github.repo('acme/api').open(3, { title: 'DB-3', head: 'node/db-3' }).open(4, { title: 'DB-4', head: 'node/db-4' });
  p.github.repo('acme/lib');
  let isDone = false;
  const github = (args) => {
    if (!isDone) { isDone = true; must(p.go('set', 'DB-3', 'title', 'theirs')); }
    return p.github.run(args);
  };
  const out = JSON.parse(must(p.goWith(github, 'sync', '--apply', '--json')));
  assert.equal(p.node('DB-3').title, 'theirs');
  assert.deepEqual(out.nodeRevisions, { 'DB-4': p.rev('DB-4') });
  assert.equal(p.node('DB-4').status, 'in review');
});
