// The formats in tools/plan/FORMATS.md, held byte for byte, and the settings that name the tool's release and folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../../plugins/imperium-tools/tools/plan.mjs';
import { commitChanges, takeGuard, withLock } from '../../plugins/imperium-tools/tools/plan/store.mjs';
import { makeTmp, REPO_ROOT, rmTmp } from './helpers.mjs';

const GONE = 0x7fffffff; // no process has this id
const NOW = new Date('2026-01-02T03:04:05.000Z');

const folder = (t) => {
  const dir = makeTmp('plan-formats-');
  t.after(() => rmTmp(dir));
  return dir;
};
const plant = (file, pid, ageSeconds) => {
  fs.writeFileSync(file, `${pid}-abc123\n`);
  const at = new Date(Date.now() - ageSeconds * 1000);
  fs.utimesSync(file, at, at);
};
const locked = (dir) => withLock(dir, () => ({ ok: true, value: fs.readFileSync(path.join(dir, '.plan.lock'), 'utf8') }), { lockWaitMs: 0 });

test('the lock is .plan.lock holding one process-id line, and is removed afterwards', (t) => {
  const dir = folder(t);
  const result = locked(dir);
  assert.equal(result.ok, true, result.error);
  assert.match(result.value, new RegExp(`^${process.pid}-[a-z0-9]+\\n$`));
  assert.equal(fs.existsSync(path.join(dir, '.plan.lock')), false);
});

test('a lock is recovered only when it is older than 30 seconds and its owner is gone', (t) => {
  const dir = folder(t);
  const lock = path.join(dir, '.plan.lock');
  for (const [pid, age, recovered] of [[GONE, 31, true], [GONE, 25, false], [process.pid, 3600, false]]) {
    plant(lock, pid, age);
    assert.equal(locked(dir).ok, recovered, `${pid} ${age}`);
    fs.rmSync(lock, { force: true });
  }
});

test('the recovery guard of an orphaned .plan.lock.reap is named from its name, time and content', (t) => {
  const dir = folder(t);
  const reap = path.join(dir, '.plan.lock.reap');
  plant(reap, GONE, 3600);
  const seen = `${fs.statSync(reap).mtimeMs}\n${fs.readFileSync(reap, 'utf8')}`;
  const next = createHash('sha256').update(`.plan.lock.reap\n${seen}`).digest('hex').slice(0, 16);
  assert.deepEqual(takeGuard(reap, `${process.pid}-mine\n`), [reap, `${reap}.${next}`]);
});

test('.plan.txn.json, version 1, keeps its bytes, and the stored sample is understood', (t) => {
  const dir = folder(t);
  fs.mkdirSync(path.join(dir, 'nodes'));
  const at = (name) => path.join(dir, name);
  fs.writeFileSync(at('nodes/a.json'), 'old a\n');
  fs.writeFileSync(at('nodes/b.json'), 'old b\n');
  let written = '';
  const onStep = (name) => { if (name === 'transaction') written = fs.readFileSync(at('.plan.txn.json'), 'utf8'); };
  const changes = [{ file: at('nodes/a.json'), content: 'new a\n' }, { file: at('nodes/b.json'), content: null }, { file: at('plan.json'), content: 'new plan\n' }];
  assert.equal(commitChanges(changes, { ...fs, onStep }, dir).ok, true);
  const sample = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'plan', 'fixture', 'formats', 'plan.txn.json'), 'utf8');
  assert.equal(written.replaceAll(`.${process.pid}.`, '.4711.'), sample);
  // The state in which a process with the ID 4711 would have died just after writing it.
  fs.writeFileSync(at('nodes/a.json'), 'old a\n');
  fs.writeFileSync(at('nodes/b.json'), 'old b\n');
  fs.rmSync(at('plan.json'));
  fs.writeFileSync(at('nodes/a.json.4711.0.tmp'), 'new a\n');
  fs.renameSync(at('nodes/a.json.4711.0.tmp'), at('nodes/a.json'));
  fs.writeFileSync(at('plan.json.4711.1.tmp'), 'new plan\n');
  fs.writeFileSync(at('.plan.txn.json'), sample);
  assert.equal(locked(dir).ok, true);
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).map(String).sort(), ['nodes', path.join('nodes', 'a.json'), 'plan.json']);
  assert.equal(fs.readFileSync(at('plan.json'), 'utf8'), 'new plan\n');
});

test('plan.json and a node file keep their bytes', (t) => {
  const dir = folder(t);
  for (const args of [['init', '--title', 'Sample'], ['add', 'A/1', '--title', 'First', '--group', 'core']]) {
    const result = run([...args, '--plan', dir], { now: NOW });
    assert.equal(result.ok, true, result.error);
  }
  const text = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
  for (const file of ['plan.json', 'nodes/a-1.json']) {
    const value = JSON.parse(text(file));
    assert.equal(text(file), `${JSON.stringify(value, null, 2)}\n`, file);
    assert.deepEqual(Object.keys(value), Object.keys(value).sort(), file);
  }
  assert.equal(JSON.parse(text('plan.json')).schema, 1);
  assert.deepEqual(Object.keys(JSON.parse(text('nodes/a-1.json'))), [
    'acceptance', 'aliases', 'blockedReason', 'depends', 'group', 'id', 'issues', 'kind', 'notes', 'paths', 'prs',
    'repos', 'security', 'securityReason', 'size', 'status', 'title',
  ]);
});

test('--version names the release of the plugin manifests', () => {
  const version = run(['--version']);
  assert.equal(version.ok, true);
  for (const host of ['.claude-plugin', '.codex-plugin']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'imperium-tools', host, 'plugin.json'), 'utf8'));
    assert.equal(version.value, manifest.version, host);
  }
});

test('IMPERIUM_PLAN_* wins over DOCTRINE_PLAN_*, which still works alone', (t) => {
  const [first, second] = [folder(t), folder(t)];
  assert.equal(run(['init', '--title', 'First', '--plan', first]).ok, true);
  assert.equal(run(['init', '--title', 'Second', '--plan', second]).ok, true);
  const listed = (env) => run(['revision'], { env });
  const revisionOf = (dir) => run(['revision', '--plan', dir]).value;
  assert.equal(listed({ DOCTRINE_PLAN_DIR: first }).value, revisionOf(first));
  assert.equal(listed({ DOCTRINE_PLAN_DIR: first, IMPERIUM_PLAN_DIR: second }).value, revisionOf(second));
});

test('FORMATS.md lets a reader without the lock read one file, and several only with the proof', () => {
  const formats = fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'imperium-tools', 'tools', 'plan', 'FORMATS.md'), 'utf8');
  assert.match(formats, /may read without it: one plan file as it is, or several if it proves that no plan file changed/);
});
