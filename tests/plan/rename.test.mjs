// A rename or delete that Windows refuses for a moment, because another process has the file open, is repeated; one that
// stays refused gives up and leaves the plan as it was. A transaction file of a later version stops every command.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { makeTmp, rmTmp } from './helpers.mjs';

const seed = (t) => {
  const dir = makeTmp('plan-rename-');
  t.after(() => rmTmp(dir));
  for (const args of [['init', '--title', 'T'], ['add', 'A', '--title', 'First']]) assert.equal(run([...args, '--plan', dir]).ok, true);
  return dir;
};
const contents = (dir) => fs.readdirSync(dir, { recursive: true }).sort()
  .filter((name) => fs.statSync(path.join(dir, name)).isFile())
  .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
const note = (dir, io) => run(['set', 'A', '--note', 'kept', '--plan', dir], { io });
const refusing = (times, code = 'EPERM') => {
  let calls = 0;
  return {
    calls: () => calls,
    io: {
      ...fs,
      renameSync: (from, to) => {
        if (++calls <= times) throw Object.assign(new Error(`${code}: rename refused`), { code });
        fs.renameSync(from, to);
      },
    },
  };
};

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`a rename refused five times with ${code} is repeated until it works`, (t) => {
    const dir = seed(t);
    const refusal = refusing(5, code);
    const result = note(dir, refusal.io);
    assert.equal(result.ok, true, result.error);
    assert.equal(refusal.calls(), 6);
  });
}

test('a rename that stays refused gives up after about 2 seconds and changes nothing', (t) => {
  const dir = seed(t);
  const before = contents(dir);
  const started = Date.now();
  const result = note(dir, refusing(Infinity).io);
  const took = Date.now() - started;
  assert.equal(result.ok, false);
  assert.match(result.error, /write failed, nothing was changed: EPERM/);
  assert.ok(took >= 2000 && took < 10_000, `took ${took} ms`);
  assert.deepEqual(contents(dir), before);
});

test('another kind of rename failure is not repeated', (t) => {
  const refusal = refusing(Infinity, 'ENOSPC');
  assert.equal(note(seed(t), refusal.io).ok, false);
  assert.equal(refusal.calls(), 1);
});

const merged = (t) => {
  const dir = seed(t);
  assert.equal(run(['add', 'B', '--title', 'Second', '--plan', dir]).ok, true);
  return dir;
};
const merge = (dir, io) => run(['merge', 'A', 'B', '--as', 'A', '--plan', dir], { io });

test('a refused delete is repeated until it works', (t) => {
  const dir = merged(t);
  let calls = 0;
  const result = merge(dir, {
    ...fs,
    unlinkSync: (file) => {
      if (++calls <= 3) throw Object.assign(new Error('EBUSY: unlink refused'), { code: 'EBUSY' });
      fs.unlinkSync(file);
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls, 4);
  assert.equal(fs.existsSync(path.join(dir, 'nodes', 'b.json')), false);
});

test('a delete that stays refused undoes the change through temp files and renames, never in place', (t) => {
  const dir = merged(t);
  const before = contents(dir);
  const written = [];
  const result = merge(dir, {
    ...fs,
    writeFileSync: (file, text) => {
      written.push(file);
      fs.writeFileSync(file, text);
    },
    unlinkSync: () => {
      throw Object.assign(new Error('EPERM: unlink refused'), { code: 'EPERM' });
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /nothing was changed/);
  assert.deepEqual(contents(dir), before);
  assert.ok(written.some((file) => file.endsWith('.undo.tmp')));
  assert.deepEqual(written.filter((file) => !file.endsWith('.tmp')), []);
});

test('an undo that fails is reported, and the original is kept beside the file', (t) => {
  const dir = merged(t);
  const original = fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8');
  let renames = 0;
  const result = merge(dir, {
    ...fs,
    renameSync: (from, to) => {
      if (from.endsWith('.undo.tmp')) throw new Error('disk gone');
      if (++renames === 2) throw new Error('second rename failed');
      fs.renameSync(from, to);
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /could not be undone for .*second rename failed/);
  const kept = fs.readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.undo.tmp'));
  assert.equal(kept.length, 1);
  assert.ok(original.length && fs.readFileSync(path.join(dir, kept[0]), 'utf8').length);
});

test('every command refuses while .plan.txn.json exists, and changes nothing', (t) => {
  const dir = merged(t);
  const staged = path.join(dir, '..', `${path.basename(dir)}-staged.md`);
  t.after(() => fs.rmSync(staged, { force: true }));
  fs.writeFileSync(staged, '| ID | Status | Depends on |\n| --- | --- | --- |\n| Z1 | pending | none |\n');
  assert.equal(run(['gate', 'add', 'G', '--node', 'A', '--plan', dir]).ok, true);
  fs.writeFileSync(path.join(dir, '.plan.txn.json'), 'not even JSON');
  const before = contents(dir);
  const commands = [
    ['revision'], ['init', '--title', 'T'], ['add', 'C', '--title', 'Third'], ['set', 'A', 'status', 'done'], ['dep', 'add', 'B', 'A'],
    ['merge', 'A', 'B', '--as', 'A'], ['split', 'A', '--part', 'C=1', '--if-node', '0123456789abcdef'], ['move-to-issue', 'A', 'o/r#1'], ['gate', 'add', 'H', '--node', 'B'],
    ['gate', 'show', 'G'], ['gate', 'open', 'G'], ['gate', 'close', 'G'], ['repo', 'show'], ['repo', 'alias', 'o/app'], ['repo', 'rm', 'o/app'],
    ['show', 'A'], ['list'], ['ready'], ['oversplit'], ['check'], ['render'], ['view', '--out', path.join(dir, 'page.html')], ['import-md', staged],
  ];
  for (const command of commands) {
    const result = run([...command, '--plan', dir]);
    assert.equal(result.ok, false, command.join(' '));
    assert.match(result.error, /\.plan\.txn\.json exists/, command.join(' '));
  }
  assert.deepEqual(contents(dir), before);
});

/** A second process that opens the file, says so, and closes it after `ms`. */
const hold = (t, file, ms) => new Promise((resolve, reject) => {
  const script = "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('open'); setTimeout(() => fs.closeSync(fd), Number(process.argv[2]));";
  const child = spawn(process.execPath, ['-e', script, file, String(ms)], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  child.on('error', reject);
  child.stdout.once('data', () => resolve(child));
});
const windows = { skip: process.platform !== 'win32' && 'only Windows refuses to replace an open file' };

test('an edit waits for a second process to close the node file', windows, async (t) => {
  const dir = seed(t);
  await hold(t, path.join(dir, 'nodes', 'a.json'), 500);
  let refusals = 0;
  const result = note(dir, {
    ...fs,
    renameSync: (from, to) => {
      try {
        fs.renameSync(from, to);
      } catch (e) {
        refusals += 1;
        throw e;
      }
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.ok(refusals > 0, 'Windows refused at least once');
  assert.match(fs.readFileSync(path.join(dir, 'nodes', 'a.json'), 'utf8'), /kept/);
});

test('an edit gives up on a file a second process keeps open, leaving the plan whole', windows, async (t) => {
  const dir = seed(t);
  const before = contents(dir);
  const child = await hold(t, path.join(dir, 'nodes', 'a.json'), 60_000);
  const result = note(dir);
  assert.equal(result.ok, false);
  assert.match(result.error, /nothing was changed/);
  child.kill();
  assert.deepEqual(contents(dir), before);
});
