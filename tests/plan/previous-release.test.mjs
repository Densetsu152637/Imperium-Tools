// The previous release (tests/compat/previous: the plan tool of Imperium-Doctrine 0.17.1, commit d68b0ef) and the current
// tool as separate processes on one plan folder. From the second release on, this copy is the last tag's.
// The copy is exact except plan/roadmap-gates.mjs, where one project-specific gate reading is removed.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTmp, REPO_ROOT, rmTmp, TOOLS } from './helpers.mjs';

const PREVIOUS = path.join(REPO_ROOT, 'tests', 'compat', 'previous');
const OLD = path.join(PREVIOUS, 'plan.mjs');
const NEW = path.join(TOOLS, 'plan.mjs');
// Git blob IDs, at d68b0ef unless marked, so the copy cannot drift.
const BLOBS = {
  'plan.mjs': 'fce01cdc06369b2837d14fa0f960c3c1222dae3f',
  'plan/check.mjs': 'cc19a902c5249f70a34b99e604c0551d9d11ad56',
  'plan/graph.mjs': '6633a8f222ae1d02ef0587f1dbe953b252986cf0',
  'plan/importmd.mjs': '781f714261787d5f45a51adcada212daed009d66',
  'plan/ops.mjs': '02b4a45c95b8817f8d42648bfbb5d26c5449f804',
  'plan/render.mjs': '70ba2251be8eb3fa28995d9cd629f361929b7df4',
  'plan/result.mjs': 'b5aeef9b42641734561ebe8331283644ece3ebb6',
  'plan/roadmap-gates.mjs': '759cdcebfde785eb96dedd3687390e54d5615088', // without that reading
  'plan/roadmap-import.mjs': '42057b54853e6ad8574ea8c7eac6cfe808593e0f',
  'plan/roadmap-markdown.mjs': 'd0558c1a8c6e6458dcf8e5b56c6c2fda3fe6bfa5',
  'plan/schema.mjs': '41238149d94423f7446fd50d9de6f110127cbe25',
  'plan/store.mjs': 'bf3fd5b1aee74ec4c3e208b040c7b17f3878c490',
};
const env = { ...process.env, DOCTRINE_PLAN_DIR: '', IMPERIUM_PLAN_DIR: '', DOCTRINE_PLAN_LOCK_WAIT_MS: '30000', IMPERIUM_PLAN_LOCK_WAIT_MS: '' };

const call = (tool, dir, ...args) => {
  const result = spawnSync(process.execPath, [tool, ...args, '--plan', dir], { encoding: 'utf8', env });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
};
const start = (tool, dir, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [tool, ...args, '--plan', dir], { env, encoding: 'utf8' }, (error, _, stderr) => resolve(error ? stderr || error.message : ''));
});

const seed = (t, tool) => {
  const dir = makeTmp('plan-previous-');
  t.after(() => rmTmp(dir));
  call(tool, dir, 'init', '--title', 'Shared');
  call(tool, dir, 'add', 'A', '--title', 'First', '--group', 'core', '--repo', 'app');
  call(tool, dir, 'add', 'B', '--title', 'Second', '--group', 'core', '--depends', 'A');
  return dir;
};

test('the previous release is the copy described above', () => {
  for (const [file, id] of Object.entries(BLOBS)) {
    const bytes = fs.readFileSync(path.join(PREVIOUS, file));
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), id, file);
  }
});

test('each reads the plan the other wrote, after the other edited it too', (t) => {
  for (const [writer, editor] of [[OLD, NEW], [NEW, OLD]]) {
    const dir = seed(t, writer);
    call(editor, dir, 'set', 'A', 'status', 'done');
    for (const args of [['ready', '--json'], ['list', '--json'], ['show', 'B', '--json'], ['check', '--json'], ['revision']]) {
      // The present tool adds the revision of each node; the rest is the same, byte for byte.
      assert.equal(call(OLD, dir, ...args), call(NEW, dir, ...args).replace(/"nodeRevision":"[0-9a-f]{16}",/g, ''), args.join(' '));
    }
  }
});

test('the previous release reads and edits a plan with the new repository aliases without losing them', (t) => {
  const dir = seed(t, NEW);
  call(NEW, dir, 'repo', 'alias', 'owner/app', 'app');
  const aliases = () => JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')).repoAliases;
  const declared = aliases();
  assert.ok(declared);
  call(OLD, dir, 'set', 'A', '--note', 'from the previous release');
  assert.deepEqual(aliases(), declared);
});

test('edits made by both at once are all kept', async (t) => {
  const dir = seed(t, OLD);
  const notes = Array.from({ length: 6 }, (_, i) => [[OLD, `old-${i}`], [NEW, `new-${i}`]]).flat();
  const failures = await Promise.all(notes.map(([tool, note]) => start(tool, dir, 'set', 'A', '--note', note)));
  assert.deepEqual(failures.filter(Boolean), []);
  const written = JSON.parse(call(NEW, dir, 'show', 'A', '--json')).notes;
  for (const [, note] of notes) assert.match(written, new RegExp(`\\b${note}\\b`));
});

test('each waits for a lock the other would hold', (t) => {
  const dir = seed(t, NEW);
  fs.writeFileSync(path.join(dir, '.plan.lock'), `${process.pid}-held\n`);
  for (const tool of [OLD, NEW]) {
    const result = spawnSync(process.execPath, [tool, 'list', '--plan', dir], { encoding: 'utf8', env: { ...env, DOCTRINE_PLAN_LOCK_WAIT_MS: '100' } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /another writer holds/);
  }
});
