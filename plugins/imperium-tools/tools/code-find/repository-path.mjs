import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Use portable separators without changing a literal POSIX backslash. */
export const pathSlashes = (path, separator = sep) =>
  (separator === '\\' ? path.replaceAll('\\', '/') : path).replace(/^\.\//, '');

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
  if (!entry || entry.includes('\0')) return null;
  const candidate = resolve(root, base, entry);
  const inside = relative(root, candidate);
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return null;
  try {
    const canonical = realpathSync.native(candidate);
    if (!insideCanonicalRoot(root, canonical) || relative(candidate, canonical) !== '') return null;
    if (candidate !== canonical && !linkFree(root, inside)) return null;
    const spelling = pathSlashes(relative(root, canonical)) || '.';
    // Check the path consumers will resolve after the separator conversion.
    if (resolve(root, spelling) !== canonical) return null;
    const stat = statSync(canonical);
    return (directory ? stat.isDirectory() : stat.isFile()) ? spelling : null;
  } catch {
    return null;
  }
};

/** Read a regular file through the same repository path boundary used by metadata scans. */
export const readRepositoryFile = (root, base, entry) => {
  const path = repositoryPath(root, base, entry);
  if (path === null) return null;
  try {
    return readFileSync(resolve(root, path), 'utf8');
  } catch {
    return null;
  }
};
