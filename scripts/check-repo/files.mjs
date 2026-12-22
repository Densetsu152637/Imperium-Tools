// File listing and reading shared by the repository checks.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIPPED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist']);

const walk = (root, folder = '') =>
  readdirSync(join(root, folder), { withFileTypes: true })
    .filter((entry) => !SKIPPED.has(entry.name))
    .flatMap((entry) => {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      return entry.isDirectory() ? walk(root, path) : [path];
    });

/** `{ mode, path }` of every entry of the Git index, or none where `root` is not a checkout. A Git failure throws. */
const readIndex = (root) =>
  existsSync(join(root, '.git'))
    ? execFileSync('git', ['ls-files', '-s', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        .split('\0')
        .filter(Boolean)
        .map((record) => ({ mode: record.slice(0, 6), path: record.slice(record.indexOf('\t') + 1) }))
    : [];

const statOf = (root, path) => lstatSync(join(root, path), { throwIfNoEntry: false });

/**
 * `{ files, links }`: repository-relative paths with `/`. `files` holds every file and link on disk outside the
 * skipped folders, and every tracked one inside them. `links` are those that are links on disk or in the index
 * (Git may check a link out as a plain file). Links are never followed.
 */
export const listFiles = (root) => {
  const index = readIndex(root);
  const tracked = index.map(({ path }) => path).filter((path) => {
    const stat = statOf(root, path);
    return stat !== undefined && !stat.isDirectory();
  });
  const files = [...new Set([...walk(root), ...tracked])].sort();
  const recorded = new Set(index.filter(({ mode }) => mode === '120000').map(({ path }) => path));
  return { files, links: files.filter((path) => recorded.has(path) || statOf(root, path).isSymbolicLink()), index };
};

/**
 * True when the module at `metaUrl` is the script Node was started with. Both sides are resolved: Node resolves links in
 * `import.meta.url` but not in `argv`, and the macOS temp folder is behind a link.
 */
export const isMain = (metaUrl) => {
  try {
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
};

export const readText = (root, path) => readFileSync(join(root, path), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{ ok, value | error }` for a JSON file that must hold an object. Parser messages are dropped: they quote the file. */
export const readJson = (root, path) => {
  if (!existsSync(join(root, path))) return { ok: false, error: 'is missing' };
  try {
    const value = JSON.parse(readText(root, path));
    return isObject(value) ? { ok: true, value } : { ok: false, error: 'is not a JSON object' };
  } catch {
    return { ok: false, error: 'is not valid JSON' };
  }
};

/** The `plugins/<folder>` a repository path lies in, or undefined. */
export const pluginOf = (path) => /^plugins\/[^/]+(?=\/)/.exec(path)?.[0];

/** The lines between the leading `---` fences of a markdown file, or an empty list. */
export const frontMatter = (text) => /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1].split('\n') ?? [];
