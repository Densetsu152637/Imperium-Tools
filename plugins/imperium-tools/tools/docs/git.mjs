// The questions this tool asks Git, as an argument list, without a shell, and by the program's absolute path: given a bare
// name, Windows would look in the current folder first.
import { execFileSync } from 'node:child_process';
import { programPath } from '../lib/helpers.mjs';
import { gitEnv } from '../plan/git.mjs';
import { err, ok } from '../plan/result.mjs';

const programs = new Map();

export const gitWith = (root, { input = '' }, ...args) => {
  try {
    if (!programs.has(root)) programs.set(root, programPath('git', [root]));
    return ok(
      execFileSync(programs.get(root), ['-C', root, ...args], {
        env: { ...gitEnv(), GIT_TERMINAL_PROMPT: '0' },
        input,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120000,
        maxBuffer: 1 << 28,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
  } catch (error) {
    return err(String(error.stderr || error.message).trim().slice(0, 300));
  }
};
