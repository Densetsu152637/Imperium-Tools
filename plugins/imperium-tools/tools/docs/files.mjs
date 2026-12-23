// Which files the tool reads. Inside a Git repository that is every tracked or untracked file that no ignore file excludes;
// outside one it is every file but those under .git and node_modules. Links are never followed.
import fs from 'node:fs';
import path from 'node:path';
import { gitWith } from '../plan/git.mjs';

export const DOC_EXTENSIONS = Object.freeze(['.md', '.markdown', '.mdx', '.rst', '.txt']);
const SKIPPED_OUTSIDE_GIT = new Set(['.git', 'node_modules']);

export const toPosix = (p) => p.split(path.sep).join('/');
export const isDoc = (file) => DOC_EXTENSIONS.includes(path.posix.extname(file).toLowerCase());

const isPlainFile = (full) => {
  try {
    return fs.lstatSync(full).isFile();
  } catch {
    return false;
  }
};

const walk = (root, folder = '') =>
  fs.readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const rel = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_OUTSIDE_GIT.has(entry.name) ? [] : walk(root, rel);
    return entry.isFile() ? [rel] : [];
  });

/** Every readable file under `root`, as sorted paths with forward slashes, and whether Git chose them. */
export const listFiles = (root) => {
  const listed = gitWith(root, {}, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate');
  const names = listed.ok ? listed.value.split('\0').filter(Boolean) : walk(root);
  return { isGit: listed.ok, files: names.filter((name) => isPlainFile(path.join(root, name))).sort() };
};

/** `**` crosses folders, `*` and `?` stay inside one name. A pattern without a slash matches a file name in any folder. */
export const globRegExp = (glob) => {
  const source = [...glob.matchAll(/\*\*\/|\*\*|\*|\?|[^*?]+/g)]
    .map(([part]) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      if (part === '?') return '[^/]';
      return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(glob.includes('/') ? `^${source}$` : `^(?:.*/)?${source}$`);
};

export const matcher = (globs) => {
  const patterns = globs.map(globRegExp);
  return (file) => patterns.some((pattern) => pattern.test(file));
};

/** The path relative to `root` of a path the user or the configuration wrote, or null when it leaves the root. */
export const insideRoot = (root, from, written) => {
  const full = path.resolve(from, written);
  const relative = (target, base) => {
    const rel = path.relative(base, target);
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : toPosix(rel);
  };
  const lexical = relative(full, root);
  if (lexical === null || !fs.existsSync(full)) return lexical;
  return relative(fs.realpathSync.native(full), fs.realpathSync.native(root)) === null ? null : lexical;
};

/** Whether the path exists with exactly this spelling, so that Windows and macOS answer as Linux does. */
export const existsExactly = (root, rel) => {
  const step = (folder, parts) => {
    if (!parts.length) return true;
    const [first, ...rest] = parts;
    try {
      return fs.readdirSync(folder).includes(first) && step(path.join(folder, first), rest);
    } catch {
      return false;
    }
  };
  return step(root, rel.split('/').filter(Boolean));
};

/** The same order on every system and in every locale. */
export const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
