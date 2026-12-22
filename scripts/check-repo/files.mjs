// File listing and reading shared by the repository checks.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SKIPPED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist']);

/** Repository-relative paths with `/`, of every file and symbolic link. Links are listed, never followed. */
export const listFiles = (root, folder = '') =>
  readdirSync(join(root, folder), { withFileTypes: true })
    .filter((entry) => !SKIPPED.has(entry.name))
    .flatMap((entry) => {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(root, path) : [path];
    })
    .sort();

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
