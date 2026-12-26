// A roadmap batch or an interrupted write must stay usable when local main moves past the commit it was recorded on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { git } from './live-helpers.mjs';
import { batch, changeTitle, nodePath, seed, unrelated } from './primary-helpers.mjs';
import { HISTORY_FILE, readHistory } from '../../plugins/imperium-tools/tools/plan/history.mjs';
import { recordEdit } from '../../plugins/imperium-tools/tools/plan/place.mjs';
import { editing } from '../../plugins/imperium-tools/tools/plan/snapshot.mjs';

const ADOPT = ['repair', '--as', 'root', '--keep-current', '--note', 'Compared the files with main'];
const NEXT_STEP = /plan repair --as root --keep-current --note <why>/;
const titleOf = (w, id) => JSON.parse(w.read(nodePath(id))).title;
const names = (files) => files.map(({ name }) => name);

function edit(w, id, title, io) {
  const ctx = { ...w.ctx, ...(io ? { io } : {}), onSaved: (change) => recordEdit(w.ctx, 'set', change) };
  return editing(ctx, changeTitle(id, title));
}

function mustEdit(w, id, title) {
  const result = edit(w, id, title);
  assert.ok(result.ok, result.error);
}

function commitPath(w, file, message = 'coordinator commit') {
  git(w.top, 'commit', '-qm', message, '--only', '--', file);
}

function commitUnrelated(w, name = 'other.txt') {
  w.write(name, name + '\n');
  git(w.top, 'add', '-N', '--', name);
  commitPath(w, name, 'unrelated commit');
}

/** Another writer's version of one node lands on main, while the file in the worktree stays as it is. */
function commitElsewhere(w, id, title) {
  const file = path.join(w.top, nodePath(id));
  const mine = fs.readFileSync(file);
  w.write(nodePath(id), JSON.stringify({ ...JSON.parse(mine), title }, null, 2) + '\n');
  commitPath(w, nodePath(id), 'edit by someone else');
  fs.writeFileSync(file, mine);
}

/** Git refuses to merge over staged or conflicting work, so the merge cases start without it. */
function withoutOtherWork(w) {
  git(w.top, 'reset', '-q', '--', 'staged.txt');
  git(w.top, 'checkout', '-q', '--', 'staged.txt', 'unstaged.txt');
}

function adopt(w) {
  const result = w.cli(...ADOPT);
  assert.ok(result.ok, result.error);
  const data = JSON.parse(result.value);
  assert.equal(data.verdict, 'adopted');
  const verified = w.cli('history', '--verify', '--as', 'root');
  assert.equal(verified.code, 0, verified.error ?? verified.value);
  return data;
}

function refusesUntilAdopted(w, reason) {
  const files = ['A', 'B'].map((id) => w.read(nodePath(id)));
  const marker = fs.readFileSync(w.marker, 'utf8');
  for (const refused of [edit(w, 'B', 'Must refuse'), w.cli('repair')]) {
    assert.match(refused.error ?? '', reason);
    assert.match(refused.error, NEXT_STEP);
  }
  assert.match(w.cli('repair', '--keep-current', '--note', 'Wrong role').error, /coordinating session/);
  assert.deepEqual(['A', 'B'].map((id) => w.read(nodePath(id))), files);
  assert.equal(fs.readFileSync(w.marker, 'utf8'), marker);
}

test('a committed batch is settled after later commits, also when they change other roadmap paths', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Batch one');
  commitPath(w, nodePath('A'));
  commitUnrelated(w);
  w.write(nodePath('B'), w.read(nodePath('B')).replace('"title": "B"', '"title": "By hand"'));
  commitPath(w, nodePath('B'));
  assert.equal(JSON.parse(w.cli('repair').value).verdict, 'committed');
  mustEdit(w, 'A', 'Batch two');
  assert.deepEqual([batch(w).parent, names(batch(w).files)], [w.head(), [nodePath('A')]]);
  assert.equal(titleOf(w, 'B'), 'By hand');
  unrelated(w);
});

test('a pending batch follows main past an unrelated commit and can still be committed', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Pending');
  commitUnrelated(w);
  const before = fs.readFileSync(w.marker, 'utf8');
  assert.deepEqual([batch(w).parent, names(batch(w).files)], [w.head(), [nodePath('A')]]);
  assert.equal(fs.readFileSync(w.marker, 'utf8'), before, 'inspection writes nothing');
  const kept = w.cli(...ADOPT);
  assert.equal(JSON.parse(kept.value).verdict, 'batch');
  assert.equal(JSON.parse(fs.readFileSync(w.marker, 'utf8')).parent, w.head());
  commitUnrelated(w, 'another.txt');
  mustEdit(w, 'B', 'Also pending');
  assert.deepEqual([batch(w).parent, names(batch(w).files)], [w.head(), ['A', 'B'].map(nodePath)]);
  git(w.top, 'commit', '-qm', 'coordinator commit', '--only', '--', nodePath('A'), nodePath('B'));
  mustEdit(w, 'A', 'Next batch');
  assert.deepEqual(names(batch(w).files), [nodePath('A')]);
  unrelated(w);
});

test('a pending batch survives a merge that brings other files and roadmap nodes', (t) => {
  const w = seed(t);
  withoutOtherWork(w);
  git(w.top, 'switch', '-qc', 'side');
  w.write(nodePath('C'), JSON.stringify({ ...JSON.parse(w.read(nodePath('B'))), id: 'C' }, null, 2) + '\n');
  git(w.top, 'add', '--', nodePath('C'));
  commitPath(w, nodePath('C'));
  git(w.top, 'switch', '-q', 'main');
  commitUnrelated(w);
  mustEdit(w, 'A', 'Pending');
  git(w.top, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  assert.deepEqual([batch(w).parent, names(batch(w).files)], [w.head(), [nodePath('A')]]);
  mustEdit(w, 'B', 'After the merge');
  assert.deepEqual(names(batch(w).files), ['A', 'B'].map(nodePath));
  assert.equal(titleOf(w, 'A'), 'Pending');
});

test('a batch that reaches main through a merge commit is settled', (t) => {
  const w = seed(t);
  withoutOtherWork(w);
  mustEdit(w, 'A', 'Through a branch');
  git(w.top, 'switch', '-qc', 'side');
  commitPath(w, nodePath('A'));
  git(w.top, 'switch', '-q', 'main');
  git(w.top, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  assert.equal(JSON.parse(w.cli('repair').value).verdict, 'committed');
  mustEdit(w, 'B', 'After the merge');
  assert.deepEqual(names(batch(w).files), [nodePath('B')]);
});

test('an owned path that someone else changed on main is refused, then adopted without losing either version', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Mine');
  commitElsewhere(w, 'A', 'Theirs');
  refusesUntilAdopted(w, /its .*a\.json differs from the recorded roadmap batch/);
  const data = adopt(w);
  assert.deepEqual([data.parent, names(data.files), data.replaced], [w.head(), [nodePath('A')], [nodePath('A')]]);
  assert.equal(titleOf(w, 'A'), 'Mine');
  assert.equal(JSON.parse(git(w.top, 'show', 'HEAD:' + nodePath('A'))).title, 'Theirs');
  mustEdit(w, 'B', 'Works again');
  assert.deepEqual(names(batch(w).files), ['A', 'B'].map(nodePath));
  unrelated(w);
});

test('the warning about a newer version on main lasts until the batch is committed', (t) => {
  const w = seed(t);
  const warning = /local main has a newer .*a\.json; compare the two before you commit/;
  mustEdit(w, 'A', 'Mine');
  commitElsewhere(w, 'A', 'Theirs');
  adopt(w);
  const history = w.text('history', 'A').value.split('\n');
  assert.match(history.at(-1), /repair .*kept over a newer version on main: nodes\/a\.json/);
  assert.match(w.text('repair').value, warning);
  mustEdit(w, 'B', 'Another save');
  mustEdit(w, 'A', 'Mine again');
  commitUnrelated(w);
  assert.match(w.text('repair').value, warning);
  assert.match(w.text(...ADOPT).value, warning);
  assert.match(edit(w, 'B', 'Candidate', { onStep: (step) => {
    if (step === 'change') throw new Error('interrupted');
  } }).error, /interrupted/);
  assert.match(w.text('repair').value, warning);
  assert.match(w.text(...ADOPT).value, warning);
  assert.deepEqual(batch(w).replaced, [nodePath('A')]);
  commitPath(w, nodePath('A'));
  assert.deepEqual(adopt(w).replaced, [], 'the half that still waits has no newer version');
  assert.doesNotMatch(w.text('repair').value, warning);
  commitPath(w, nodePath('B'));
  mustEdit(w, 'A', 'Next batch');
  assert.deepEqual(batch(w).replaced, []);
  unrelated(w);
});

test('a finished rebase, cherry-pick or revert does not block saves, an unfinished one does', (t) => {
  const w = seed(t);
  withoutOtherWork(w);
  const attempt = (...args) => { try { git(w.top, ...args); } catch { /* a conflict makes Git fail */ } };
  const change = (name, content) => {
    w.write(name, content);
    commitPath(w, name, name + ' ' + content);
    return w.head();
  };
  const autoMerge = path.join(w.top, '.git', 'AUTO_MERGE');
  let saves = 0;
  const saved = (label) => {
    // Older Git versions remove the file themselves. The save has to work with it there.
    if (!fs.existsSync(autoMerge)) fs.writeFileSync(autoMerge, git(w.top, 'rev-parse', 'HEAD^{tree}') + '\n');
    const result = edit(w, 'A', 'Save ' + ++saves);
    assert.ok(result.ok, label + ': ' + result.error);
    commitPath(w, nodePath('A'));
  };
  const base = w.head();
  git(w.top, 'switch', '-qc', 'side');
  const picked = change('staged.txt', 'side\n');
  git(w.top, 'switch', '-q', 'main');
  change('unstaged.txt', 'main\n');
  // The rebase comes first: it gives main's own commits new names, and a batch recorded on one of them would be refused for that.
  git(w.top, 'rebase', '-q', 'side');
  assert.notEqual(git(w.top, 'rev-parse', 'HEAD~1'), base);
  saved('rebase');
  git(w.top, 'revert', '--no-edit', picked);
  saved('revert');
  git(w.top, 'cherry-pick', picked);
  saved('cherry-pick');

  const conflicts = {
    merge: ['merge', 'rival'], rebase: ['rebase', 'rival'], 'cherry-pick': ['cherry-pick', 'rival'], revert: ['revert', '--no-edit', 'older'],
  };
  git(w.top, 'switch', '-qc', 'rival');
  change('unstaged.txt', 'rival\n');
  git(w.top, 'switch', '-q', 'main');
  change('unstaged.txt', 'one\n');
  git(w.top, 'branch', 'older');
  change('unstaged.txt', 'two\n');
  for (const [name, args] of Object.entries(conflicts)) {
    attempt(...args);
    assert.match(git(w.top, 'status', '--porcelain'), /^(?:UU|AA) unstaged\.txt$/m, name + ' stops at a conflict');
    const refused = edit(w, 'A', 'Must refuse');
    assert.match(refused.error ?? '', /operation is pending|requires HEAD on local main/, name);
    git(w.top, name, '--abort');
  }
  saved('after the aborts');
});

test('a later committed edit of an owned path stays when the coordinator adopts it', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Mine');
  commitPath(w, nodePath('A'));
  w.write(nodePath('A'), w.read(nodePath('A')).replace('"Mine"', '"Theirs"'));
  commitPath(w, nodePath('A'));
  refusesUntilAdopted(w, /differs from the recorded roadmap batch/);
  assert.deepEqual(adopt(w).files, []);
  assert.equal(titleOf(w, 'A'), 'Theirs');
  assert.equal(fs.existsSync(w.marker), false);
  mustEdit(w, 'A', 'Works again');
});

test('a partly committed batch needs the coordinator, who keeps the rest pending', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Committed half');
  mustEdit(w, 'B', 'Pending half');
  commitPath(w, nodePath('A'));
  refusesUntilAdopted(w, /b\.json differs from the recorded roadmap batch/);
  const data = adopt(w);
  assert.deepEqual([names(data.files), data.replaced], [[nodePath('B')], []]);
  unrelated(w);
});

test('a rewritten main is refused until the coordinator adopts the files', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Pending');
  const rewritten = git(w.top, 'commit-tree', 'HEAD^{tree}', '-m', 'rewritten');
  git(w.top, 'update-ref', 'refs/heads/main', rewritten, w.parent);
  refusesUntilAdopted(w, /no longer contains/);
  assert.deepEqual(adopt(w).parent, rewritten);
  mustEdit(w, 'B', 'Works again');
  assert.equal(titleOf(w, 'A'), 'Pending');
  unrelated(w);
});

test('a hand edit outside the batch is adopted and recorded, but an invalid graph is not', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Pending');
  const valid = w.read(nodePath('B')).replace('"title": "B"', '"title": "By hand"');
  w.write(nodePath('B'), '{ broken');
  assert.equal(w.cli(...ADOPT).ok, false);
  assert.equal(w.read(nodePath('B')), '{ broken');
  w.write(nodePath('B'), valid);
  refusesUntilAdopted(w, /edits outside the verified batch/);
  assert.deepEqual(names(adopt(w).files), ['A', 'B'].map(nodePath));
  assert.equal(w.read(nodePath('B')), valid);
  unrelated(w);
});

test('an interrupted write stays inspectable after main moves, and adopting it keeps the recovery copies', (t) => {
  const w = seed(t);
  mustEdit(w, 'A', 'Only in the batch');
  const batched = w.read(nodePath('A'));
  const theirs = batched.replace('"Only in the batch"', '"Later edit"');
  let changed = 0;
  const failed = edit(w, 'A', 'Candidate', { onStep: (step) => {
    if (step === 'change' && ++changed === 1) throw new Error('interrupted');
  } });
  assert.match(failed.error, /interrupted/);
  fs.unlinkSync(path.join(w.top, nodePath('A'))); // as an editor that replaces the file; the candidate is a hard link to it
  w.write(nodePath('A'), theirs);
  commitUnrelated(w);

  const seen = w.cli('repair');
  assert.ok(seen.ok, seen.error);
  const report = JSON.parse(seen.value);
  assert.deepEqual([report.verdict, report.parent, report.recordedParent], ['interrupted', w.head(), w.parent]);
  assert.equal(fs.readFileSync(report.files[0].original, 'utf8'), batched);
  assert.match(edit(w, 'B', 'Blocked').error, /plan repair/);

  const open = fs.openSync;
  const failAudit = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
    if (file === path.join(w.plan, HISTORY_FILE) && flags === 'a+') throw new Error('history unavailable');
    return open(file, flags, ...rest);
  });
  const unaudited = w.cli(...ADOPT);
  failAudit.mock.restore();
  assert.match(unaudited.error, /nothing was released/);
  assert.equal(fs.existsSync(w.transaction), true);

  const data = adopt(w);
  assert.equal(w.read(nodePath('A')), theirs);
  assert.ok(data.copies.includes(report.files[0].original));
  assert.equal(fs.readFileSync(report.files[0].original, 'utf8'), batched);
  assert.equal(JSON.parse(fs.readFileSync(report.files[0].candidate, 'utf8')).title, 'Candidate');
  assert.equal(fs.existsSync(w.transaction), false);
  mustEdit(w, 'B', 'Works again');
  assert.deepEqual(names(batch(w).files), ['A', 'B'].map(nodePath));
  unrelated(w);
});

test('an adoption that is itself interrupted can be repeated without a second history line', (t) => {
  const w = seed(t);
  assert.match(edit(w, 'A', 'Candidate', { onStep: (step) => {
    if (step === 'change') throw new Error('interrupted');
  } }).error, /interrupted/);
  commitUnrelated(w);
  const unlink = fs.unlinkSync;
  const failClose = t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.basename(file) === '.plan.txn.json') throw new Error('transaction file is busy');
    return unlink(file);
  });
  assert.match(w.cli(...ADOPT).error, /busy/);
  failClose.mock.restore();
  assert.equal(fs.existsSync(w.transaction), true);
  assert.equal(JSON.parse(w.cli('repair').value).verdict, 'interrupted');
  assert.equal(adopt(w).copies.length, 1);
  assert.equal(readHistory(w.plan).value.lines.length, 1);
  assert.equal(titleOf(w, 'A'), 'Candidate');
  mustEdit(w, 'B', 'Works again');
  unrelated(w);
});

test('the text output names the moved main, the kept copies and the versions a commit would replace', (t) => {
  const w = seed(t);
  assert.match(edit(w, 'A', 'Candidate', { onStep: (step) => {
    if (step === 'change') throw new Error('interrupted');
  } }).error, /interrupted/);
  commitElsewhere(w, 'A', 'Theirs');
  const inspected = w.text('repair');
  assert.match(inspected.value, new RegExp('Local main moved from ' + w.parent + ' to ' + w.head()));
  assert.match(inspected.value, /original at .*candidate at /);
  const kept = w.text(...ADOPT);
  assert.match(kept.value, /local main has a newer .*a\.json; compare/);
  assert.match(kept.value, /recovery copy kept at .*0\.before/);
  assert.equal(titleOf(w, 'A'), 'Candidate');
});
