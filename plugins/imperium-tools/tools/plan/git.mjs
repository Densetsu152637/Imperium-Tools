// The few questions the plan tool asks Git, always as an argument list and without a shell.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { attempt, err, ok } from './result.mjs';
import { clean } from './text.mjs';

/** Settings of a surrounding Git command (a hook, a rebase) would point at another repository. */
const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX|OBJECT_DIRECTORY|NAMESPACE)$/i.test(k)));

/** Run git in a folder. Returns its output without the last line break, or its message. */
export function git(cwd, ...args) {
  try {
    return ok(execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: env(), windowsHide: true, timeout: 60000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\r?\n$/, ''));
  } catch (e) {
    return err(e.code === 'ENOENT' ? 'git is not installed or not on PATH' : clean(e.stderr || e.message, 300));
  }
}

/** The one spelling of an existing path: links resolved, the case of the disk, forward slashes. */
export const realPath = (p) => fs.realpathSync.native(p).split(path.sep).join('/');

/** The worktree that holds a folder: { top, gitDir (private to this worktree), commonDir }, or null outside Git. */
export function worktreeOf(folder) {
  const read = git(folder, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir');
  if (!read.ok) return null;
  const [top, gitDir, commonDir] = read.value.split(/\r?\n/);
  const real = attempt(() => ({ top: realPath(top), gitDir: realPath(gitDir), commonDir: realPath(commonDir) }));
  return real.ok ? real.value : null;
}
