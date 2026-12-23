// Small helpers shared by the context, merge-train, retire, fresh-base and publish-check tools.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findProgram } from '../find-program.mjs';

/** The value when it is a string, else ''. */
export const str = (v) => (typeof v === 'string' ? v : '');

/** True for a plain (non-array, non-null) object. */
export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True for a non-empty string. */
export const isText = (v) => typeof v === 'string' && v.trim() !== '';

/** fn() as a Result: { ok: true, value } or { ok: false, error }. */
export function tryCatch(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

const GIT_LOCATION = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/i;
/** The environment without the variables that send Git to another repository, as Git sets them inside hooks. */
export const withoutGitLocation = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_LOCATION.test(name)));

/** True when the module at metaUrl is the process entry point (so tests can import handlers). */
export function isMain(metaUrl) {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * The absolute path of a program such as git or gh, never one in the current folder or in `folders` (the repository
 * worked on). Throws when there is none, so call it inside the runner's own error handling.
 */
export function programPath(name, folders = []) {
  // A caller that already names the file is not looked up: only a bare name can be taken from the current folder.
  if (path.isAbsolute(name)) return name;
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const found = findProgram((folder, join) => [join(folder, file)], { env: process.env, untrusted: [process.cwd(), ...folders.filter(Boolean)] });
  if (!found) throw new Error(`${name} was not found on PATH outside the current folder and the repository`);
  return found;
}
