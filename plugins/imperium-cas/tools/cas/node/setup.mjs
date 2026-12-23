// `setup`, `remove` and the record of a finished setup. Only `setup` uses the network, through `uv`.
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findUv, inside, MIN_UV, project, recentEnough, toolFolder, uvEnv } from './programs.mjs';

const NOT_SET_UP = 3;

export const SYNC = ['sync', '--frozen', '--no-build', '--no-dev', '--python-preference', 'only-managed', '--compile-bytecode', '--project'];

/** `{ folder, python }` of a finished setup of this version, or null. */
export function ready(io) {
  const root = toolFolder(io);
  if (!root) return null;
  const folder = join(root, project(io.source).digest);
  try {
    const { python } = JSON.parse(readFileSync(join(folder, 'setup.json'), 'utf8'));
    // The environment folder may lie below the current one (a shell in the home folder): that alone is no fault.
    if (!inside(python, folder)) return null;
    return { folder, python: realpathSync(python) };
  } catch {
    return null;
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** One setup at a time for a folder. A lock whose process is gone is taken over. */
export function lock(path) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = openSync(path, 'wx');
      writeFileSync(handle, String(process.pid));
      closeSync(handle);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = Number(readFileSync(path, 'utf8'));
      if (!holder || alive(holder) || !discard(path, holder)) return false;
    }
  }
  return false;
}

/** Removes the lock of a process that is gone. Only the holder of the second lock may: two callers that both
 * read the old holder could otherwise remove each other's new lock. */
function discard(path, holder) {
  const take = `${path}.take`;
  try {
    closeSync(openSync(take, 'wx'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
  try {
    if (Number(readFileSync(path, 'utf8')) !== holder) return false;
    rmSync(path, { force: true });
    return true;
  } finally {
    rmSync(take, { force: true });
  }
}

function build(io, uv, folder, files) {
  const windows = io.platform === 'win32';
  rmSync(folder, { recursive: true, force: true });
  for (const file of files) {
    mkdirSync(dirname(join(folder, 'project', file)), { recursive: true });
    copyFileSync(join(io.source, file), join(folder, 'project', file));
  }
  const cache = mkdtempSync(join(tmpdir(), 'cas-uv-'));
  try {
    const done = io.spawn(uv, [...SYNC, join(folder, 'project')], { cwd: folder, env: uvEnv(io, folder, cache), stdio: 'inherit' });
    if (done.status !== 0) throw new Error('uv could not install the environment');
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
  const home = /^home *= *(.+)$/m.exec(readFileSync(join(folder, 'venv', 'pyvenv.cfg'), 'utf8'))?.[1].trim();
  const python = realpathSync(join(home, windows ? 'python.exe' : 'python3.12'));
  if (!inside(python, folder)) throw new Error('the interpreter is not inside the environment folder');
  const prefix = windows ? dirname(python) : dirname(dirname(python));
  const packages = windows ? ['Lib', 'site-packages'] : ['lib', 'python3.12', 'site-packages'];
  writeFileSync(join(prefix, ...packages, 'imperium_cas.pth'), `${join(folder, 'venv', ...packages)}\n${join(folder, 'project', 'src')}\n`);
  writeFileSync(join(prefix, 'imperium-cas-probe'), 'imperium-cas lock probe\n');
  writeFileSync(join(folder, 'setup.tmp'), JSON.stringify({ python, uv }));
  renameSync(join(folder, 'setup.tmp'), join(folder, 'setup.json')); // last: only now it counts
}

export function setup(io, yes) {
  const root = toolFolder(io);
  if (!root) return io.err('no absolute folder for user data is set\n'), NOT_SET_UP;
  // A finished environment is never built again: another call may be using it.
  if (ready(io)) return io.out('already set up; run `remove` first to build it again\n'), 0;
  const uv = findUv(io);
  if (!uv && findUv({ ...io, cwd: null })) {
    io.err('uv was found only in or below the current folder, which is never used; run setup from another folder\n');
    return NOT_SET_UP;
  }
  const version = uv && io.spawn(uv, ['--version'], { cwd: dirname(uv), env: {}, encoding: 'utf8' }).stdout;
  if (!uv || !recentEnough(version ?? '')) {
    io.err(`uv ${MIN_UV.join('.')} or newer is needed: https://docs.astral.sh/uv/getting-started/installation/\n`);
    return NOT_SET_UP;
  }
  const { files, digest } = project(io.source);
  const folder = join(root, digest);
  io.out(`setup fetches Python 3.12 and the packages sympy and mpmath (about 40 MB) with ${uv}\ninto ${folder}\n`);
  if (!yes) return io.out('nothing was changed; run `setup --yes` after the user agreed\n'), NOT_SET_UP;
  mkdirSync(root, { recursive: true });
  if (!lock(`${folder}.lock`)) return io.err('setup is already running\n'), NOT_SET_UP;
  try {
    // Another setup may have finished between the look above and the lock.
    if (ready(io)) return io.out('ready\n'), 0;
    mkdirSync(folder, { recursive: true });
    build(io, uv, folder, files);
    return io.out('ready\n'), 0;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    return io.err(`setup failed: ${error.code ?? error.message}\n`), NOT_SET_UP;
  } finally {
    rmSync(`${folder}.lock`, { force: true });
  }
}

/** Removes the environments and their locks, and nothing else in the folder. */
export function remove(io) {
  const root = toolFolder(io);
  let names = [];
  try {
    names = readdirSync(root ?? '');
  } catch {
    names = [];
  }
  const own = names.filter((name) => /^[0-9a-f]{64}(\.lock(\.take)?)?$/.test(name));
  for (const name of own) rmSync(join(root, name), { recursive: true, force: true });
  io.out(own.length ? 'removed\n' : 'nothing to remove\n');
  return 0;
}
