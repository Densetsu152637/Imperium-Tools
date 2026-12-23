// Finds an external program as an absolute path. Start only what this returns: given a bare name, Windows looks in the
// current folder first, so a repository could plant the program that works on it.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative } from 'node:path';

export const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

const runnable = (path, platform) => {
  if (!isFile(path)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const inside = (folder, path) => {
  const rest = relative(folder, path);
  return rest !== '..' && !/^\.\.[\\/]/.test(rest) && !isAbsolute(rest);
};

/**
 * The first of `candidates(folder)` that can run, over the PATH folders, or null. Empty and relative entries are
 * skipped, and so is everything inside one of the `untrusted` folders, links followed.
 */
export const findProgram = (candidates, { env, untrusted, platform = process.platform }) => {
  const barred = untrusted.map(real);
  const trusted = (path) => !barred.some((folder) => inside(folder, real(path)));
  const folders = (env.PATH ?? env.Path ?? '').split(delimiter).filter((folder) => isAbsolute(folder) && trusted(folder));
  for (const folder of folders) {
    const found = candidates(folder, join).find((path) => path !== null && runnable(path, platform) && trusted(path));
    if (found) return found;
  }
  return null;
};
