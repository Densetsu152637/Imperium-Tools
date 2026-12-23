// Two spellings of one folder compare equal in retire, and a link never stands for the folder it leads to.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const TOOLS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'imperium-tools', 'tools');
const load = (file) => import(pathToFileURL(path.join(TOOLS, file)));
const { isInside, samePath } = await load('retire/inspect.mjs');
const { realPath } = await load('lib/real-path.mjs');

function folders(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'short-paths-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const make = (...parts) => {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const link = (target, at) => fs.symlinkSync(target, at, 'junction');
  return { root, make, link };
}

test('a path through a linked parent names the same folder; a link itself does not', (t) => {
  const { root, make, link } = folders(t);
  const wt = make('real', 'worktree');
  const outside = make('outside');
  link(path.join(root, 'real'), path.join(root, 'alias'));
  link(wt, path.join(root, 'to-worktree'));
  link(outside, path.join(wt, 'out'));
  assert.ok(samePath(path.join(root, 'alias', 'worktree'), wt));
  assert.ok(!samePath(path.join(root, 'to-worktree'), wt), 'a link to a worktree does not choose it');
  assert.ok(!samePath(path.join(wt, 'out'), wt));
  assert.ok(!isInside(realPath(path.join(wt, 'out')), realPath(wt)), 'what a link leads to outside is not inside');
  assert.ok(isInside(realPath(path.join(root, 'to-worktree')), realPath(wt)), 'a caller behind a link still counts as inside');
  assert.equal(realPath(path.join(root, 'alias', 'worktree', 'gone', 'x')), path.join(wt, 'gone', 'x'));
});

test('a short (8.3) name is the same folder as the long one', (t) => {
  if (process.platform !== 'win32') return t.skip('short names exist on Windows only');
  const { make } = folders(t);
  const long = make('a folder with a long name');
  const short = execSync(`for %I in ("${long}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim();
  if (short.toLowerCase() === long.toLowerCase()) return t.skip('this disk makes no short names');
  assert.ok(samePath(short, long));
  assert.equal(realPath(path.join(short, 'gone')), path.join(long, 'gone'));
});
