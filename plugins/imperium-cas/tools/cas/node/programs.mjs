// Where the environment lies and which programs may be started: only absolute paths, never from the current folder.
import { createHash } from 'node:crypto';
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

export const MIN_UV = [0, 14, 0];

/** Whether `path` is `folder` or below it, after links are resolved. */
export function inside(path, folder) {
  const step = relative(realpathSync(folder), realpathSync(path));
  return step === '' || (!isAbsolute(step) && step !== '..' && !step.startsWith(`..${sep}`));
}

/** `uv` from the absolute folders of PATH, or null. On Windows only `uv.exe`. */
export function findUv({ env, platform, cwd }) {
  const windows = platform === 'win32';
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    const folder = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(folder) || (windows && !/^[A-Za-z]:/.test(folder))) continue;
    const file = join(folder, windows ? 'uv.exe' : 'uv');
    try {
      if (!statSync(file).isFile() || (cwd !== null && inside(file, cwd))) continue;
      if (!windows) accessSync(file, constants.X_OK);
      return realpathSync(file);
    } catch {
      continue;
    }
  }
  return null;
}

export const recentEnough = (output) => {
  const found = /^uv (\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!found) return false;
  const version = found.slice(1).map(Number);
  const at = version.findIndex((part, index) => part !== MIN_UV[index]);
  return at === -1 || version[at] > MIN_UV[at];
};

/** The user's data folder for this tool, or null. */
export function toolFolder({ env, platform }) {
  const home = env.HOME;
  let base;
  if (platform === 'win32') base = env.LOCALAPPDATA;
  else if (platform === 'darwin') base = home && join(home, 'Library', 'Application Support');
  else base = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : home && join(home, '.local', 'share');
  return base && isAbsolute(base) ? join(base, 'imperium-tools', 'cas') : null;
}

/** The files the environment is made from, and their digest: another version gets another folder. */
export function project(source) {
  const files = ['.python-version', 'pyproject.toml', 'uv.lock'];
  for (const name of readdirSync(join(source, 'src', 'imperium_cas')).sort()) {
    if (name.endsWith('.py')) files.push(`src/imperium_cas/${name}`);
  }
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(source, file))).update('\0');
  return { files, digest: hash.digest('hex') };
}

const only = (env, names) => Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));

const PASSED_TO_UV = [
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [name, name.toLowerCase()]),
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'UV_NATIVE_TLS',
];

/** The complete environment of `uv`: nothing else of the caller's gets through. */
export const uvEnv = ({ env, platform }, folder, cache) => ({
  ...only(env, platform === 'win32' ? [...PASSED_TO_UV, 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE'] : PASSED_TO_UV),
  UV_CACHE_DIR: cache,
  UV_PYTHON_INSTALL_DIR: join(folder, 'python'),
  UV_PROJECT_ENVIRONMENT: join(folder, 'venv'),
  UV_NO_CONFIG: '1',
  UV_PYTHON_DOWNLOADS: 'automatic',
  UV_PYTHON_INSTALL_REGISTRY: '0',
  UV_PYTHON_INSTALL_BIN: '0',
});

/** The complete environment of the command's Python. */
export const pythonEnv = ({ env, platform }) =>
  only(env, platform === 'win32' ? ['SYSTEMROOT', 'TEMP', 'TMP', 'IMPERIUM_CAS_BROKER'] : ['IMPERIUM_CAS_BROKER']);
