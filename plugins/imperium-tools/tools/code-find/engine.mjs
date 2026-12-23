// Finding and running ast-grep. It is never bundled, never downloaded and never started through a shell.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { findProgram, isFile } from '../find-program.mjs';

export const TESTED = ['0.51.4'];
export const ENV_NAME = 'IMPERIUM_AST_GREP';
export const INSTALL_HINT = [
  'Install ast-grep yourself (https://ast-grep.github.io/guide/quick-start.html), for example:',
  '  npm install --global @ast-grep/cli | pip install ast-grep-cli | brew install ast-grep | cargo install ast-grep --locked',
  `Then put it on PATH, set ${ENV_NAME}, or pass --ast-grep <program>.`,
].join('\n');

export class EngineError extends Error {}

/**
 * The program to start, always as an absolute path. A named one (option, then environment) must be a path to a file.
 */
export const locate = ({ option, env, cwd, platform = process.platform }) => {
  const named = option ?? env[ENV_NAME];
  if (named) {
    const by = option ? '--ast-grep' : ENV_NAME;
    if (!/[\\/]/.test(named)) throw new EngineError(`${by} needs a path to the program, not a bare name.`);
    const path = resolve(cwd, named);
    if (!isFile(path)) throw new EngineError(`ast-grep was not found at the path given by ${by}.`);
    return path;
  }
  // A global npm install on Windows puts a .cmd shim on PATH, which cannot start without a shell.
  const beside = (folder) =>
    platform === 'win32' && isFile(join(folder, 'ast-grep.cmd')) ? join(folder, 'node_modules', '@ast-grep', 'cli', 'ast-grep.exe') : null;
  const found = findProgram('ast-grep', { env, platform, beside });
  if (found) return found;
  throw new EngineError('ast-grep was not found.');
};

export const spawnEngine = (program, args, { cwd, timeout }) =>
  spawnSync(program, args, {
    cwd,
    timeout,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
  });

/**
 * An engine bound to one program, root and deadline. `run` returns the output lines; when the time limit is reached it
 * returns the complete lines read so far and sets `timedOut`. A failing exit with output sets `failed`.
 */
export const openEngine = ({ program, root, seconds, exec = spawnEngine, now = Date.now }) => {
  const deadline = now() + seconds * 1000;
  const state = { timedOut: false, failed: null, version: null };
  const run = (args) => {
    const left = Math.ceil(deadline - now());
    if (state.timedOut || left <= 0) {
      state.timedOut = true;
      return [];
    }
    const result = exec(program, args, { cwd: root, timeout: left });
    const out = result.stdout ?? '';
    if (result.error?.code === 'ETIMEDOUT') {
      state.timedOut = true;
      return out.slice(0, out.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
    }
    if (result.error) throw new EngineError(`ast-grep could not be run (${result.error.code ?? 'error'}).`);
    if (result.status !== 0) {
      const why = `exit code ${result.status}: ${(result.stderr ?? '').split('\n')[0].slice(0, 200)}`;
      if (!out) throw new EngineError(`ast-grep failed with ${why}`);
      state.failed ??= why;
    }
    return out.split('\n').filter(Boolean);
  };
  const found = /^ast-grep (\d+\.\d+\.\d+\S*)/.exec(run(['--version'])[0] ?? '');
  if (!found && !state.timedOut) throw new EngineError('The program did not identify itself as ast-grep.');
  state.version = found?.[1] ?? null;
  return { run, state };
};
