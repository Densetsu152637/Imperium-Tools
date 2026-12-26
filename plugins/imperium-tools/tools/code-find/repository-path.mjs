import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';

/** Canonical paths preserve the actual filesystem case, including case-sensitive Windows directories. */
export const insideCanonicalRoot = (root, path, separator = sep) =>
  path === root || path.startsWith(root.endsWith(separator) ? root : root + separator);

const linkFree = (root, inside) => {
  let at = root;
  return inside.split(sep).every((component) => {
    at = resolve(at, component);
    return !lstatSync(at).isSymbolicLink();
  });
};

/** Resolve a repository file or directory without following links or crossing the search root. */
export const repositoryPath = (root, base, entry, directory = false) => {
  if (!entry || entry.includes('\0') || (win32.isAbsolute(entry) && !isAbsolute(entry))) return null;
  const candidate = resolve(root, base, entry);
  const inside = relative(root, candidate);
  if (inside === '..' || /^\.\.[\\/]/.test(inside) || isAbsolute(inside)) return null;
  try {
    const canonical = realpathSync.native(candidate);
    if (!insideCanonicalRoot(root, canonical) || relative(candidate, canonical) !== '') return null;
    if (candidate !== canonical && !linkFree(root, inside)) return null;
    const stat = statSync(candidate);
    if (directory ? stat.isDirectory() : stat.isFile()) return relative(root, canonical).replaceAll('\\', '/') || '.';
  } catch {
    // Missing, unreadable or invalid paths do not resolve.
  }
  return null;
};
