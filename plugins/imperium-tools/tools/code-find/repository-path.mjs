import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, win32 } from 'node:path';

/** Resolve a repository file or directory without following links or crossing the search root. */
export const repositoryPath = (root, base, entry, directory = false) => {
  if (!entry || entry.includes('\0') || (win32.isAbsolute(entry) && !isAbsolute(entry))) return null;
  const candidate = resolve(root, base, entry);
  const inside = relative(root, candidate);
  if (inside === '..' || /^\.\.[\\/]/.test(inside) || isAbsolute(inside)) return null;
  try {
    if (relative(candidate, realpathSync.native(candidate)) !== '') return null;
    const stat = statSync(candidate);
    if (directory ? stat.isDirectory() : stat.isFile()) return inside.replaceAll('\\', '/') || '.';
  } catch {
    // Missing, unreadable or invalid paths do not resolve.
  }
  return null;
};
