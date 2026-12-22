import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { makeTmp, rmTmp, REPO_ROOT, TOOLS } from './helpers.mjs';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { withLock } from '../../plugins/imperium-tools/tools/plan/store.mjs';

const CLI = path.join(TOOLS, 'plan.mjs');
const FIXTURE = path.join(REPO_ROOT, 'tests', 'plan', 'fixture');
const FIXTURE_PLAN = path.join(FIXTURE, 'plan');
const GOLDEN = path.join(REPO_ROOT, 'tests', 'plan', 'golden');
const NOW = new Date('2026-12-01T00:00:00Z');
const tmps = [];
const fresh = () => {
  const d = makeTmp('doctrine-plan-');
  tmps.push(d);
  return path.join(d, 'plan');
};
after(() => tmps.forEach(rmTmp));

const go = (dir, ...args) => run([...args, '--plan', dir], { now: NOW, lockWaitMs: 200 });
const must = (r) => {
  assert.ok(r.ok, r.error);
  return r.value;
};
const json = (dir, ...args) => JSON.parse(must(go(dir, ...args, '--json')));
const node = (dir, id) => json(dir, 'show', id);
const refused = (r, re) => {
  assert.equal(r.ok, false, 'expected a refusal');
  assert.match(r.error, re);
};

/** Make a plan from a list of argument lists. */
function seed(steps, title = 'Test plan') {
  const dir = fresh();
  must(go(dir, 'init', '--title', title));
  for (const s of steps) must(go(dir, ...s));
  return dir;
}
/** Every file under a directory as { relative path: text }, for before and after comparisons. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}
/** Rewrite one node file behind the tool's back (the file is named after the lower-case ID). */
const edit = (dir, file, fn) => {
  const f = path.join(dir, 'nodes', `${file}.json`);
  const n = JSON.parse(fs.readFileSync(f, 'utf8'));
  fn(n);
  fs.writeFileSync(f, JSON.stringify(n, null, 2));
};
const add = (id, ...more) => ['add', id, '--title', `Title ${id}`, ...more];

describe('init, add, set, show and list', () => {
  test('init refuses to overwrite a plan and add records every field', () => {
    const dir = seed([add('A', '--group', 'G', '--size', 'large', '--repo', 'o/r', '--path', 'src\\win\\x', '--accept', 'one', '--accept', 'two', '--notes', 'hi')]);
    refused(go(dir, 'init', '--title', 'again'), /already exists/);
    const n = node(dir, 'A');
    assert.deepEqual([n.group, n.size, n.kind, n.status, n.security], ['G', 'large', 'pr', 'pending', false]);
    assert.deepEqual(n.paths, ['src/win/x']);
    assert.deepEqual(n.acceptance.map((a) => [a.text, a.done, a.origin]), [['one', false, 'A'], ['two', false, 'A']]);
    assert.equal(json(dir, 'check').errors, 0);
  });

  test('add refuses duplicates, unknown dependencies and an unexplained security flag', () => {
    const dir = seed([add('A')]);
    refused(go(dir, ...add('A')), /already a node/);
    refused(go(dir, ...add('a')), /already a node/); // the same file name
    refused(go(dir, ...add('B', '--depends', 'NOPE')), /unknown dependency/);
    refused(go(dir, ...add('B', '--security')), /--reason/);
    refused(go(dir, 'add', 'B'), /--title/);
    refused(go(dir, ...add('B', '--kind', 'weird')), /kind must be/);
  });

  test('set changes fields, links, acceptance and notes; bad input changes nothing', () => {
    const dir = seed([add('A', '--accept', 'one', '--accept', 'two')]);
    must(go(dir, 'set', 'A', 'status', 'in-progress', 'size', 'few-medium', '--pr', 'o/r#4', '--issue', 'o/r#9', '--check', '2', '--if-node', node(dir, 'A').nodeRevision, '--note', 'n1'));
    must(go(dir, 'set', 'A', 'status', 'blocked', 'blocked-reason', 'waiting', '--note', 'n2'));
    let n = node(dir, 'A');
    assert.deepEqual([n.status, n.size, n.prs, n.issues, n.blockedReason, n.notes], ['blocked', 'few-medium', ['o/r#4'], ['o/r#9'], 'waiting', 'n1\nn2']);
    assert.deepEqual(n.acceptance.map((a) => a.done), [false, true]);
    must(go(dir, 'set', 'A', 'status', 'done', '--uncheck', '2', '--if-node', node(dir, 'A').nodeRevision, '--force', '--note', 'n3'));
    n = node(dir, 'A');
    assert.equal(n.blockedReason, '');
    assert.deepEqual(n.acceptance.map((a) => a.done), [false, false]);
    const before = snapshot(dir);
    refused(go(dir, 'set', 'A', 'status', 'finished'), /status must be/);
    refused(go(dir, 'set', 'A', 'colour', 'red'), /cannot set colour/);
    refused(go(dir, 'set', 'A', 'security', 'true'), /securityReason/);
    refused(go(dir, 'set', 'A', '--pr', 'not-a-ref'), /pull request reference/);
    refused(go(dir, 'set', 'A', '--check', '9', '--if-node', node(dir, 'A').nodeRevision), /no acceptance item/);
    refused(go(dir, 'set', 'NOPE', 'status', 'done'), /no node/);
    assert.deepEqual(snapshot(dir), before);
  });

  test('list filters by status, group, kind and security; show prints a node', () => {
    const dir = seed([add('A', '--group', 'G1'), add('B', '--group', 'G2', '--kind', 'task'), add('S', '--group', 'G2', '--security', '--reason', 'keys'), ['set', 'A', 'status', 'done']]);
    const ids = (...f) => json(dir, 'list', ...f).map((n) => n.id);
    assert.deepEqual(ids(), ['A', 'B', 'S']);
    assert.deepEqual(ids('--status', 'done'), ['A']);
    assert.deepEqual(ids('--group', 'G2'), ['B', 'S']);
    assert.deepEqual(ids('--kind', 'task'), ['B']);
    assert.deepEqual(ids('--security'), ['S']);
    assert.match(must(go(dir, 'list')), /^A\s+done\s+G1\s+pr/m);
    assert.match(must(go(dir, 'show', 'S')), /security: keys/);
  });

  test('IDs sort naturally and output is stable', () => {
    const dir = seed([add('N10'), add('N2'), add('N1')]);
    assert.deepEqual(json(dir, 'list').map((n) => n.id), ['N1', 'N2', 'N10']);
    assert.equal(must(go(dir, 'list', '--json')), must(go(dir, 'list', '--json')));
  });

  test('files are written with sorted keys, LF and a trailing newline', () => {
    const dir = seed([add('A', '--path', 'z', '--path', 'a')]);
    const text = fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8');
    assert.ok(text.endsWith('}\n') && !text.includes('\r'));
    const keys = Object.keys(JSON.parse(text));
    assert.deepEqual(keys, [...keys].sort());
    assert.deepEqual(JSON.parse(text).paths, ['a', 'z']);
  });
});

describe('dep', () => {
  test('add and remove edges; refuse a cycle, an unknown node and a self edge', () => {
    const dir = seed([add('A'), add('B'), add('C')]);
    must(go(dir, 'dep', 'add', 'B', 'A'));
    must(go(dir, 'dep', 'add', 'C', 'B', 'A'));
    assert.deepEqual(node(dir, 'C').depends, ['A', 'B']);
    const before = snapshot(dir);
    refused(go(dir, 'dep', 'add', 'A', 'C'), /cycle: .*->/);
    refused(go(dir, 'dep', 'add', 'A', 'A'), /itself/);
    refused(go(dir, 'dep', 'add', 'A', 'NOPE'), /unknown dependency/);
    refused(go(dir, 'dep', 'rm', 'A', 'B'), /does not depend/);
    assert.deepEqual(snapshot(dir), before);
    must(go(dir, 'dep', 'rm', 'C', 'A'));
    assert.deepEqual(node(dir, 'C').depends, ['B']);
  });
});

describe('merge', () => {
  const build = () => seed([
    add('P'), add('Q'),
    add('A', '--accept', 'a1', '--accept', 'a2', '--size', 'minor-set', '--path', 'src/a', '--depends', 'P'),
    add('B', '--accept', 'b1', '--size', 'few-medium', '--path', 'src/b', '--depends', 'Q', '--notes', 'bee'),
    add('C', '--accept', 'c1', '--repo', 'o/r'),
    add('X', '--depends', 'B'), add('Y', '--depends', 'C', '--depends', 'A'),
  ]);

  test('keeps every acceptance item with its origin, unions dependencies and re-points dependents', () => {
    const dir = build();
    must(go(dir, 'merge', 'A', 'B', 'C', '--as', 'A'));
    const a = node(dir, 'A');
    assert.deepEqual(a.acceptance.map((i) => [i.text, i.origin]), [['a1', 'A'], ['a2', 'A'], ['b1', 'B'], ['c1', 'C']]);
    assert.deepEqual(a.aliases, ['B', 'C']);
    assert.deepEqual(a.depends, ['P', 'Q']);
    assert.deepEqual(a.paths, ['src/a', 'src/b']);
    assert.equal(a.size, 'few-medium');
    assert.match(a.notes, /\[from B\] bee/);
    assert.deepEqual(node(dir, 'X').depends, ['A']);
    assert.deepEqual(node(dir, 'Y').depends, ['A']);
    refused(go(dir, 'show', 'B'), /no node/);
    assert.equal(json(dir, 'check').ok, true);
    const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
    assert.deepEqual(plan.revisions.at(-1).from, ['B', 'C']);
  });

  test('refuses a member that is not pending, a security mix, mixed kinds and a bad --as', () => {
    const dir = seed([add('A'), add('B'), add('S', '--security', '--reason', 'keys'), add('T', '--kind', 'task'), ['set', 'B', 'status', 'in review']]);
    const before = snapshot(dir);
    refused(go(dir, 'merge', 'A', 'B', '--as', 'A'), /B: its status is in review/);
    refused(go(dir, 'merge', 'A', 'S', '--as', 'A'), /S is security-flagged/);
    refused(go(dir, 'merge', 'A', 'T', '--as', 'A'), /different kinds/);
    refused(go(dir, 'merge', 'A', 'T', '--as', 'Z'), /--as must name/);
    refused(go(dir, 'merge', 'A', '--as', 'A'), /two or more/);
    refused(go(dir, 'merge', 'A', 'NOPE', '--as', 'A'), /no node NOPE/);
    assert.deepEqual(snapshot(dir), before);
  });

  test('refuses a merge that would make a cycle and names it', () => {
    const dir = seed([add('A'), add('X', '--depends', 'A'), add('B', '--depends', 'X')]);
    const before = snapshot(dir);
    refused(go(dir, 'merge', 'A', 'B', '--as', 'A'), /cycle: A -> X -> A/);
    assert.deepEqual(snapshot(dir), before);
  });

  test('merge then split gives back every acceptance item', () => {
    const dir = build();
    must(go(dir, 'merge', 'A', 'B', '--as', 'A'));
    must(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'B2=3'));
    const all = [...node(dir, 'A').acceptance, ...node(dir, 'B2').acceptance];
    assert.deepEqual(all.map((i) => i.text).sort(), ['a1', 'a2', 'b1']);
    assert.equal(node(dir, 'B2').acceptance[0].origin, 'B');
    assert.equal(json(dir, 'check').errors, 0);
  });
});

describe('split', () => {
  const build = () => seed([add('P'), add('A', '--accept', 'a1', '--accept', 'a2', '--accept', 'a3', '--depends', 'P', '--size', 'large'), add('X', '--depends', 'A')]);

  test('moves the named items, copies dependencies and re-points dependents at every part', () => {
    const dir = build();
    must(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'A2=2,3', '--part-title', 'A2=Second half'));
    assert.deepEqual(node(dir, 'A').acceptance.map((i) => i.text), ['a1']);
    const b = node(dir, 'A2');
    assert.deepEqual(b.acceptance.map((i) => [i.text, i.origin]), [['a2', 'A'], ['a3', 'A']]);
    assert.equal(b.title, 'Second half');
    assert.deepEqual(b.depends, ['P']);
    assert.deepEqual(node(dir, 'X').depends, ['A', 'A2']);
    assert.equal(json(dir, 'check').errors, 0);
  });

  test('refuses taking every item, bad or repeated items, a taken ID and a non-pending node', () => {
    const dir = build();
    const before = snapshot(dir);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'B=1,2,3'), /must keep at least one/);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'B=4'), /no acceptance item 4/);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'B=1', '--part', 'C=1'), /assigned twice/);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'P=1'), /already a node/);
    refused(go(dir, 'split', 'A'), /at least one --part/);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'oops'), /NEWID=1,2/);
    assert.deepEqual(snapshot(dir), before);
    must(go(dir, 'set', 'A', 'status', 'in progress'));
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'B=1'), /only pending nodes split/);
  });
});

describe('move-to-issue', () => {
  test('removes the node, notes its dependents and keeps its acceptance in the move record', () => {
    const dir = seed([add('A', '--accept', 'a1', '--accept', 'a2'), add('B', '--depends', 'A')]);
    must(go(dir, 'move-to-issue', 'A', 'o/r#12'));
    refused(go(dir, 'show', 'A'), /no node/);
    const b = node(dir, 'B');
    assert.deepEqual(b.depends, []);
    assert.match(b.notes, /Dependency A moved to issue o\/r#12/);
    const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
    assert.equal(plan.moves[0].ref, 'o/r#12');
    assert.deepEqual(plan.moves[0].acceptance.map((i) => i.text), ['a1', 'a2']);
    assert.equal(json(dir, 'check').errors, 0);
    refused(go(dir, 'dep', 'add', 'B', 'A'), /unknown dependency/);
    refused(go(dir, ...add('A')), /moved to an issue/);
  });

  test('refuses a bad reference, a missing node and work already under way', () => {
    const dir = seed([add('A'), add('B'), ['set', 'B', 'status', 'in progress']]);
    const before = snapshot(dir);
    refused(go(dir, 'move-to-issue', 'A', 'nope'), /not an issue reference/);
    refused(go(dir, 'move-to-issue', 'Z', 'o/r#1'), /no node/);
    refused(go(dir, 'move-to-issue', 'B', 'o/r#1'), /only pending/);
    assert.deepEqual(snapshot(dir), before);
  });
});

describe('ready and gates', () => {
  test('ready is pending, unblocked by dependencies and gates, and never unrefined', () => {
    const dir = seed([add('A', '--group', 'G1'), add('B', '--group', 'G1', '--depends', 'A'), add('C', '--group', 'G1', '--depends', 'B'), add('D', '--group', 'G2'), add('U', '--group', 'G2', '--kind', 'unrefined'), ['set', 'A', 'status', 'done']]);
    assert.deepEqual(json(dir, 'ready'), ['B', 'D']);
    must(go(dir, 'gate', 'add', 'GT', '--group', 'G2'));
    assert.deepEqual(json(dir, 'ready'), ['B']);
    must(go(dir, 'gate', 'close', 'GT'));
    assert.deepEqual(json(dir, 'ready'), ['B', 'D']);
    must(go(dir, 'gate', 'open', 'GT'));
    must(go(dir, 'gate', 'add', 'GN', '--node', 'B'));
    assert.deepEqual(json(dir, 'ready'), []);
    refused(go(dir, 'gate', 'add', 'GN'), /already exists/);
    refused(go(dir, 'gate', 'add', 'G3', '--node', 'NOPE'), /unknown node/);
  });
});

describe('oversplit', () => {
  test('proposes merges for chains of tiny overlapping nodes and changes nothing', () => {
    const dir = seed([
      add('P1', '--group', 'G', '--path', 'src/x', '--accept', 'p1'),
      add('P2', '--group', 'G', '--path', 'src/x/y', '--depends', 'P1', '--accept', 'p2'),
      add('P3', '--group', 'G', '--path', 'src/x/y/deep', '--depends', 'P2', '--accept', 'p3a', '--accept', 'p3b'),
      add('Q', '--group', 'G', '--path', 'src/x', '--depends', 'P3', '--accept', 'q1', '--accept', 'q2', '--accept', 'q3'),
      add('S', '--group', 'G', '--path', 'src/x', '--depends', 'P1', '--accept', 's1', '--security', '--reason', 'keys'),
      add('R', '--group', 'H', '--path', 'src/x', '--depends', 'P1', '--accept', 'r1'),
      add('V1', '--group', 'G', '--path', 'src/v', '--accept', 'v1'),
      add('W', '--group', 'G', '--path', 'src/w', '--depends', 'V1', '--accept', 'w1', '--accept', 'w2', '--accept', 'w3'),
      add('V2', '--group', 'G', '--path', 'src/v', '--depends', 'V1', '--depends', 'W', '--accept', 'v2'),
    ]);
    const before = snapshot(dir);
    const { proposals } = json(dir, 'oversplit');
    assert.deepEqual(proposals.map((p) => [p.nodes, p.as, p.command]), [[['P1', 'P2', 'P3'], 'P1', 'merge P1 P2 P3 --as P1']]);
    assert.match(must(go(dir, 'oversplit')), /merge P1 P2 P3 --as P1/);
    assert.deepEqual(snapshot(dir), before);
  });

  test('says so when there is nothing to merge', () => {
    const dir = seed([add('A', '--path', 'a'), add('B', '--path', 'b', '--depends', 'A')]);
    assert.equal(must(go(dir, 'oversplit')), 'no oversplit chains');
  });
});

describe('check', () => {
  test('reports an unknown dependency and an alias used as a dependency', () => {
    const dir = seed([add('A'), add('B'), add('C'), ['merge', 'B', 'C', '--as', 'B']]);
    edit(dir, 'a', (n) => { n.depends = ['NOPE', 'C']; });
    const r = go(dir, 'check', '--json');
    const out = JSON.parse(r.value);
    assert.equal(r.code, 1);
    assert.equal(out.ok, false);
    const msgs = out.findings.map((f) => f.message).join('\n');
    assert.match(msgs, /A depends on unknown node NOPE/);
    assert.match(msgs, /A depends on C, an alias; depend on B/);
  });

  test('reports a cycle with its path', () => {
    const dir = seed([add('A'), add('B')]);
    edit(dir, 'a', (n) => { n.depends = ['B']; });
    edit(dir, 'b', (n) => { n.depends = ['A']; });
    const r = go(dir, 'check');
    assert.equal(r.code, 1);
    assert.match(r.value, /dependency cycle: A -> B -> A/);
  });

  test('reports a wrong file name, an unknown field and a bad JSON file, and other commands refuse', () => {
    const dir = seed([add('A')]);
    fs.copyFileSync(path.join(dir, 'nodes', 'a.json'), path.join(dir, 'nodes', 'copy.json'));
    edit(dir, 'a', (n) => { n.colour = 'red'; });
    fs.writeFileSync(path.join(dir, 'nodes', 'broken.json'), '{ not json');
    const out = json(dir, 'check');
    const msgs = out.findings.map((f) => f.message).join('\n');
    assert.match(msgs, /file name does not match/);
    assert.match(msgs, /unknown field colour/);
    assert.match(msgs, /not valid JSON/);
    refused(go(dir, 'list'), /run check/);
  });

  test('reports a duplicate ID', () => {
    const dir = seed([add('A'), add('A2')]);
    edit(dir, 'a2', (n) => { n.id = 'A'; });
    const out = json(dir, 'check');
    assert.ok(out.findings.some((f) => f.code === 'duplicate-id'), JSON.stringify(out.findings));
  });

  test('reports a merge alias that no node carries, and an alias that clashes with an ID', () => {
    const dir = seed([add('A'), add('B')]);
    const planFile = path.join(dir, 'plan.json');
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    plan.revisions.push({ rev: 9, date: '2026-12-02', op: 'merge', note: 'x', from: ['GHOST'], into: 'A' });
    fs.writeFileSync(planFile, JSON.stringify(plan));
    edit(dir, 'a', (n) => { n.aliases = ['B']; });
    const msgs = json(dir, 'check').findings.map((f) => f.message).join('\n');
    assert.match(msgs, /merge 9 retired GHOST/);
    assert.match(msgs, /alias B, which is also a node ID/);
  });

  test('warns about size and unchecked done nodes; --strict turns warnings into a failure', () => {
    const dir = seed([add('A'), add('B', '--size', 'minor-set', '--accept', '1', '--accept', '2', '--accept', '3', '--accept', '4', '--accept', '5', '--accept', '6', '--accept', '7'), add('C', '--size', 'large', '--accept', 'x')]);
    must(go(dir, 'set', 'C', 'status', 'done', '--force', '--note', 'dropped'));
    const out = json(dir, 'check');
    assert.equal(out.errors, 0);
    assert.equal(out.ok, true);
    const msgs = out.findings.map((f) => f.message).join('\n');
    assert.match(msgs, /A: a pr node has no size/);
    assert.match(msgs, /B: a minor set with 7 acceptance items/);
    assert.match(msgs, /C is done with unchecked acceptance items/);
    assert.equal(go(dir, 'check').code, 0);
    assert.equal(go(dir, 'check', '--strict').code, 1);
  });

  test('a sound plan passes', () => {
    const r = go(FIXTURE_PLAN, 'check');
    assert.equal(r.code, 0, r.value);
    assert.match(r.value, /6 node\(s\), 0 error\(s\), 0 warning\(s\)/);
  });
});

describe('gates follow node changes', () => {
  const gates = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).gates;
  const build = () => seed([add('A', '--accept', 'a1', '--accept', 'a2'), add('B'), add('C'), ['gate', 'add', 'GB', '--node', 'B']]);

  test('merging a gated node moves the hold to the target', () => {
    const dir = build();
    must(go(dir, 'merge', 'A', 'B', '--as', 'A'));
    assert.deepEqual(gates(dir)[0].nodes, ['A']);
    assert.equal(json(dir, 'check').errors, 0);
    assert.deepEqual(json(dir, 'ready'), ['C']);
  });

  test('merging two nodes the gate names leaves one entry', () => {
    const dir = build();
    must(go(dir, 'gate', 'add', 'GA', '--node', 'A', '--node', 'B'));
    must(go(dir, 'merge', 'A', 'B', '--as', 'A'));
    assert.deepEqual(gates(dir).map((g) => g.nodes), [['A'], ['A']]);
  });

  test('splitting a gated node holds the new parts too', () => {
    const dir = build();
    must(go(dir, 'gate', 'add', 'GA', '--node', 'A'));
    must(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'A2=2'));
    assert.deepEqual(gates(dir).find((g) => g.id === 'GA').nodes, ['A', 'A2']);
    assert.deepEqual(json(dir, 'ready'), ['C']);
    assert.equal(json(dir, 'check').errors, 0);
  });

  test('moving a gated node to an issue drops it from the gate', () => {
    const dir = build();
    must(go(dir, 'move-to-issue', 'B', 'o/r#3'));
    assert.deepEqual(gates(dir)[0].nodes, []);
    assert.equal(json(dir, 'check').errors, 0);
  });
});

describe('render', () => {
  const renderTo = (planDir, out) => must(run(['render', '--plan', planDir, '--out', out], { now: NOW }));

  test('matches the golden files byte for byte', () => {
    const out = path.join(path.dirname(fresh()), 'out');
    renderTo(FIXTURE_PLAN, out);
    for (const name of ['plan.md', 'plan.mmd', 'plan.dot']) {
      if (process.env.UPDATE_GOLDEN === '1') fs.copyFileSync(path.join(out, name), path.join(GOLDEN, name));
      assert.equal(
        fs.readFileSync(path.join(out, name), 'utf8'),
        fs.readFileSync(path.join(GOLDEN, name), 'utf8').replace(/\r\n/g, '\n'), // a Windows checkout may hold CRLF
        `${name} differs from tests/plan/golden (regenerate: node plugins/imperium-tools/tools/plan.mjs render --plan tests/plan/fixture/plan --out tests/plan/golden)`,
      );
    }
  });

  test('shows the fixture counts, a table row and the graph edges (hand-written expectations)', () => {
    const out = path.join(path.dirname(fresh()), 'hand');
    renderTo(FIXTURE_PLAN, out);
    const read = (f) => fs.readFileSync(path.join(out, f), 'utf8').replace(/\r\n/g, '\n');
    const md = read('plan.md');
    assert.match(md, /Nodes: 6\./);
    assert.match(md, /\| pending \| 3 \|/);
    assert.match(md, /\| blocked \| 1 \|/);
    assert.match(md, /\| done \| 1 \|/);
    assert.match(md, /Open gates: G1 \(Security review first\)/);
    assert.match(md, /\| UI\/1 \| Dashboard \| pr \| large \| blocked \| API\/1 \|/);
    assert.match(md, /\| SEC\/1 \| Token signing \| pr \| large \| pending \| none \| yes \|/);
    const mmd = read('plan.mmd');
    assert.match(mmd, /n2 --> n0\n/); // DB/1 --> API/1
    assert.match(mmd, /n0 --> n1\n/); // API/1 --> API/2
    assert.match(mmd, /n0 --> n5\n/); // API/1 --> UI/1
  });

  test('is deterministic, marked generated and free of clocks', () => {
    const base = path.dirname(fresh());
    renderTo(FIXTURE_PLAN, path.join(base, 'one'));
    run(['render', '--plan', FIXTURE_PLAN, '--out', path.join(base, 'two')], { now: new Date('2030-01-01T00:00:00Z') });
    assert.deepEqual(snapshot(path.join(base, 'one')), snapshot(path.join(base, 'two')));
    const md = fs.readFileSync(path.join(base, 'one', 'plan.md'), 'utf8');
    assert.match(md, /^<!-- Generated by plan\.mjs render.*do not edit/);
    assert.match(md, /```mermaid\ngraph TD/);
    assert.ok(!md.includes('\r'));
  });

  test('nodes created in any order render the same', () => {
    const one = seed([add('A'), add('B', '--depends', 'A')]);
    const two = seed([add('B'), add('A'), ['dep', 'add', 'B', 'A']]);
    const base = path.dirname(fresh());
    renderTo(one, path.join(base, 'one'));
    renderTo(two, path.join(base, 'two'));
    assert.deepEqual(snapshot(path.join(base, 'one')), snapshot(path.join(base, 'two')));
  });

  test('defaults to <plan>/render and does not disturb the plan', () => {
    const dir = seed([add('A')]);
    must(go(dir, 'render'));
    assert.ok(fs.existsSync(path.join(dir, 'render', 'plan.dot')));
    assert.equal(json(dir, 'check').errors, 0);
    assert.deepEqual(json(dir, 'list').map((n) => n.id), ['A']);
  });
});

describe('import-md', () => {
  const importFixture = (dir) => run(['import-md', path.join(FIXTURE, 'plan.md'), '--plan', dir], { now: NOW });

  test('reads the node table, groups and bodies of a plan document', () => {
    const dir = fresh();
    must(importFixture(dir));
    const a1 = node(dir, 'A1');
    assert.deepEqual([a1.status, a1.title, a1.paths, a1.prs, a1.aliases, a1.group], ['done', 'First', ['src/a', 'src/b'], ['acme/app#3'], ['OLD1', 'OLD2'], 'Group A']);
    assert.match(a1.notes, /Objective: do the first thing/);
    const a2 = node(dir, 'A2');
    assert.deepEqual([a2.status, a2.prs, a2.depends, a2.acceptance.map((i) => i.text)], ['in progress', ['acme/app#4'], ['A1'], ['first check', 'second check']]);
    const b1 = node(dir, 'B1');
    assert.deepEqual([b1.status, b1.blockedReason, b1.depends], ['blocked', 'waiting on owner', ['A1', 'A2']]);
    assert.equal(node(dir, 'B2').status, 'owner-deferred');
    assert.match(node(dir, 'B2').notes, /PR: #12/);
    const b3 = node(dir, 'B3');
    assert.deepEqual([b3.kind, b3.status, b3.group], ['unrefined', 'pending', 'default']);
    assert.equal(json(dir, 'check').errors, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).title, 'Sample import');
  });

  test('reads the Doctrine plan template', () => {
    const dir = fresh();
    must(run(['import-md', path.join(FIXTURE, 'plan-template.md'), '--plan', dir], { now: NOW }));
    assert.deepEqual(json(dir, 'list').map((n) => n.id), ['N1', 'N2', 'N3', 'N4']);
    assert.deepEqual(node(dir, 'N3').depends, ['N1', 'N2']);
    assert.deepEqual(json(dir, 'ready'), ['N1', 'N2']);
  });

  test('refuses a second import over the same IDs, and bad input, writing nothing', () => {
    const dir = fresh();
    must(importFixture(dir));
    const before = snapshot(dir);
    refused(importFixture(dir), /already exists in the plan/);
    const bad = path.join(path.dirname(dir), 'bad.md');
    fs.writeFileSync(bad, '| ID | Status |\n| -- | -- |\n| X1 | finished |\n');
    refused(run(['import-md', bad, '--plan', dir], { now: NOW }), /unknown status "finished"/);
    fs.writeFileSync(bad, '| ID | Status | Depends on |\n| -- | -- | -- |\n| X1 | pending | GHOST |\n');
    refused(run(['import-md', bad, '--plan', dir], { now: NOW }), /unknown node GHOST/);
    fs.writeFileSync(bad, 'no table here\n');
    refused(run(['import-md', bad, '--plan', dir], { now: NOW }), /no node table/);
    refused(run(['import-md', path.join(path.dirname(dir), 'missing.md'), '--plan', dir], { now: NOW }), /cannot read/);
    assert.deepEqual(snapshot(dir), before);
  });
});

describe('safety', () => {
  const lockFile = (dir) => path.join(dir, '.plan.lock');

  test('a held lock stops a second writer and is not removed by it', () => {
    const dir = seed([add('A')]);
    fs.writeFileSync(lockFile(dir), '12345\n');
    refused(go(dir, ...add('B')), /another writer holds/);
    assert.ok(fs.existsSync(lockFile(dir)));
    fs.unlinkSync(lockFile(dir));
    assert.equal(node(dir, 'A').id, 'A');
    assert.equal(go(dir, 'show', 'B').ok, false, 'the refused add wrote nothing');
    must(go(dir, ...add('B')));
  });

  test('a stale lock is taken over, and every command releases its lock', () => {
    const dir = seed([add('A')]);
    const owner = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
    assert.equal(owner.status, 0);
    fs.writeFileSync(lockFile(dir), `${owner.pid}-dead\n`);
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lockFile(dir), old, old);
    must(go(dir, ...add('B')));
    assert.ok(!fs.existsSync(lockFile(dir)));
    refused(go(dir, ...add('B')), /already a node/);
    assert.ok(!fs.existsSync(lockFile(dir)), 'released after an error too');
  });

  /** A process that has exited, so its pid names no running process. */
  const deadPid = () => {
    const owner = spawnSync(process.execPath, ['--eval', 'process.exit(0)']);
    assert.equal(owner.status, 0);
    return owner.pid;
  };
  const backdate = (file) => {
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(file, old, old);
  };

  test('a recovery guard left by a dead reaper does not block takeover, and is removed', () => {
    const dir = seed([add('A')]);
    fs.writeFileSync(lockFile(dir), `${deadPid()}-dead\n`);
    backdate(lockFile(dir));
    fs.writeFileSync(`${lockFile(dir)}.reap`, `${deadPid()}-reaper\n`);
    backdate(`${lockFile(dir)}.reap`);
    must(go(dir, ...add('B')));
    assert.ok(!fs.existsSync(lockFile(dir)));
    assert.ok(!fs.existsSync(`${lockFile(dir)}.reap`));
  });

  test('a recovery guard or lock emptied by a crashed writer is recovered once it is old', () => {
    const dir = seed([add('A')]);
    fs.writeFileSync(lockFile(dir), '');
    backdate(lockFile(dir));
    fs.writeFileSync(`${lockFile(dir)}.reap`, '');
    backdate(`${lockFile(dir)}.reap`);
    must(go(dir, ...add('B')));
    assert.ok(!fs.existsSync(lockFile(dir)));
    assert.ok(!fs.existsSync(`${lockFile(dir)}.reap`));
  });

  test('a recovery guard whose owner is alive is never removed', () => {
    const dir = seed([add('A')]);
    fs.writeFileSync(lockFile(dir), `${deadPid()}-dead\n`);
    backdate(lockFile(dir));
    fs.writeFileSync(`${lockFile(dir)}.reap`, `${process.pid}-busy\n`);
    backdate(`${lockFile(dir)}.reap`);
    refused(go(dir, ...add('B')), /another writer holds/);
    assert.equal(fs.readFileSync(`${lockFile(dir)}.reap`, 'utf8'), `${process.pid}-busy\n`);
    fs.unlinkSync(`${lockFile(dir)}.reap`);
    must(go(dir, ...add('B')));
  });

  test('a live lock stays held after the stale timeout', () => {
    const dir = seed([add('A')]);
    must(withLock(dir, () => {
      const token = fs.readFileSync(lockFile(dir), 'utf8');
      const old = new Date(Date.now() - 120000);
      fs.utimesSync(lockFile(dir), old, old);
      refused(go(dir, ...add('B')), /another writer holds/);
      assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), token);
      return { ok: true, value: null };
    }));
    refused(go(dir, 'show', 'B'), /no node B/);
  });

  test('a lock taken over by another writer is not deleted by the first one', () => {
    const dir = seed([add('A')]);
    const r = withLock(dir, () => {
      fs.writeFileSync(lockFile(dir), 'someone-else'); // the lock was stolen while this writer ran
      return { ok: true, value: 'done' };
    });
    assert.equal(r.ok, true);
    assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), 'someone-else');
  });

  test('IDs whose file name is a Windows device name are refused', () => {
    const dir = seed([add('A', '--accept', 'a1', '--accept', 'a2')]);
    for (const id of ['CON', 'nul', 'Aux', 'COM1', 'lpt9', 'con.x']) refused(go(dir, ...add(id)), /reserved device name/);
    refused(go(dir, 'split', 'A', '--if-node', node(dir, 'A').nodeRevision, '--part', 'NUL=2'), /reserved device name/);
    must(go(dir, ...add('CONSOLE')));
  });

  test('reads preserve a held lock and succeed after release', () => {
    const dir = seed([add('A')]);
    must(withLock(dir, () => {
      const token = fs.readFileSync(lockFile(dir), 'utf8');
      refused(go(dir, 'list'), /another writer holds/);
      assert.equal(fs.readFileSync(lockFile(dir), 'utf8'), token);
      return { ok: true, value: null };
    }));
    assert.deepEqual(json(dir, 'list').map((n) => n.id), ['A']);
  });

  /** fs functions where call number `at` of `which` throws. */
  const failing = (which, at) => {
    const io = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, unlinkSync: fs.unlinkSync, mkdirSync: fs.mkdirSync };
    let calls = 0;
    io[which] = (...a) => {
      if (++calls === at) throw new Error(`injected ${which} failure`);
      return fs[which](...a);
    };
    return io;
  };

  for (const [which, at] of [['writeFileSync', 2], ['renameSync', 1], ['renameSync', 2], ['unlinkSync', 1]]) {
    test(`a failed ${which} (call ${at}) of a multi-file merge changes nothing`, () => {
      const dir = seed([add('A', '--accept', 'a'), add('B', '--accept', 'b'), add('X', '--depends', 'B')]);
      const before = snapshot(dir);
      const r = run(['merge', 'A', 'B', '--as', 'A', '--plan', dir], { now: NOW, io: failing(which, at) });
      refused(r, /write failed, nothing was changed: injected/);
      assert.deepEqual(snapshot(dir), before, 'every file is as it was, and no temp file is left');
      assert.ok(!fs.existsSync(lockFile(dir)));
      must(go(dir, 'merge', 'A', 'B', '--as', 'A'));
    });
  }

  test('a failed first write leaves a new plan absent', () => {
    const dir = fresh();
    refused(run(['init', '--title', 'T', '--plan', dir], { now: NOW, io: failing('renameSync', 1) }), /nothing was changed/);
    assert.ok(!fs.existsSync(path.join(dir, 'plan.json')));
    assert.ok(!fs.existsSync(lockFile(dir)));
  });
});

describe('command line', () => {
  const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, DOCTRINE_PLAN_NOW: '2026-12-01T00:00:00Z', ...env } });

  test('exit codes: 0 ok, 1 error or failed check, 2 usage; --json for agents', () => {
    const dir = fresh();
    assert.equal(cli([]).status, 2);
    assert.equal(cli(['list'], { DOCTRINE_PLAN_DIR: '' }).status, 2);
    assert.equal(cli(['frobnicate', '--plan', dir]).status, 2);
    assert.equal(cli(['toString', '--plan', dir]).status, 2);
    assert.equal(cli(['list', '--bogus', '--plan', dir]).status, 2);
    assert.equal(cli(['init', '--plan', dir]).status, 2);
    assert.equal(cli(['init', '--title', 'T', '--plan', dir]).status, 0);
    assert.equal(cli(['add', 'A', '--title', 'Alpha', '--plan', dir]).status, 0);
    const shown = cli(['show', 'A', '--json', '--plan', dir]);
    assert.equal(shown.status, 0);
    assert.equal(JSON.parse(shown.stdout).title, 'Alpha');
    const missing = cli(['show', 'NOPE', '--json', '--plan', dir]);
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stderr).ok, false);
    assert.match(cli(['show', 'NOPE', '--plan', dir]).stderr, /^plan: no node NOPE/);
    edit(dir, 'a', (n) => { n.depends = ['A']; });
    assert.equal(cli(['check', '--plan', dir]).status, 1);
  });

  test('the plan directory can come from DOCTRINE_PLAN_DIR, and a held lock fails the process', () => {
    const dir = fresh();
    assert.equal(cli(['init', '--title', 'T'], { DOCTRINE_PLAN_DIR: dir }).status, 0);
    fs.writeFileSync(path.join(dir, '.plan.lock'), '1\n');
    const r = cli(['add', 'A', '--title', 'A'], { DOCTRINE_PLAN_DIR: dir, DOCTRINE_PLAN_LOCK_WAIT_MS: '100' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /another writer holds/);
  });
});
