// The tools start git and gh by absolute path: a program planted in the current folder is not run.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runGit } from '../../plugins/imperium-tools/tools/fresh-base.mjs';
import { programPath } from '../../plugins/imperium-tools/tools/lib/helpers.mjs';
import { realTryRun } from '../../plugins/imperium-tools/tools/merge-train/io.mjs';
import { runCheck } from '../../plugins/imperium-tools/tools/publish-check/check.mjs';
import { runCommand } from '../../plugins/imperium-tools/tools/retire.mjs';

let repo;
let saved;
const startedIn = process.cwd();

before(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'planted-')));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  // Not a program at all: starting it fails, so a tool that picked it up reports an error.
  for (const name of ['git', 'git.exe', 'gh', 'gh.exe']) fs.writeFileSync(path.join(repo, name), 'planted', { mode: 0o755 });
  // The relative and empty entries that would name the current folder come first on PATH.
  saved = process.env.PATH;
  process.env.PATH = ['.', '', saved].join(path.delimiter);
  process.chdir(repo);
});
after(() => {
  process.chdir(startedIn);
  process.env.PATH = saved;
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('the program found is absolute and outside the current folder', () => {
  const found = programPath('git');
  assert.ok(path.isAbsolute(found));
  assert.notEqual(path.dirname(found), repo);
});

test('fresh-base, retire and merge-train run the real git from a folder that holds another', () => {
  for (const [name, result] of [
    ['fresh-base', runGit('git', ['-C', repo, '--version'])],
    ['retire', runCommand('git', ['--version'], { cwd: repo })],
    ['merge-train', realTryRun('git', ['--version'], { cwd: repo })],
  ]) {
    assert.equal(result.ok, true, `${name}: ${result.out}`);
    assert.match(result.out, /^git version/, name);
  }
});

test('publish-check runs the real git in a repository that holds another', () => {
  const result = runCheck({ repo, branch: 'main', reviewedHead: 'HEAD' });
  // Every answer in the report comes from git, so a planted program that was started would be an error instead.
  assert.equal(result.ok, true, result.error);
  assert.match(result.value.head, /^[0-9a-f]{40}$/);
});
