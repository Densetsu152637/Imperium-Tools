// The manifest entries needed to identify local Cargo dependencies, without running Cargo.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { repositoryPath } from './repository-path.mjs';

const unquote = (text) => text.replace(/^(['"])(.*)\1$/, '$2');
const keyParts = (text) => [...text.matchAll(/"[^"]*"|'[^']*'|[\w-]+/g)].map(([part]) => unquote(part));
const uncomment = (line) => line.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'|#.*/g, (part) => (part.startsWith('#') ? '' : part));
const manifest = (root, pkg) => {
  const path = repositoryPath(root, pkg, 'Cargo.toml');
  if (path === null) return [];
  try {
    let table = [];
    return readFileSync(join(root, path), 'utf8').split(/\r?\n/).flatMap((line) => {
      const text = uncomment(line).trim();
      const heading = /^\[([^\[\]]+)\]$/.exec(text);
      if (heading) {
        table = keyParts(heading[1]);
        return [];
      }
      if (text.startsWith('[[')) table = [];
      const assignment = /^((?:[^='" ]|"[^"]*"|'[^']*'|\s)+?)\s*=\s*(.+)$/.exec(text);
      return assignment ? [{ key: [...table, ...keyParts(assignment[1])], value: assignment[2] }] : [];
    });
  } catch {
    return [];
  }
};

const valueOf = (entries, ...key) =>
  entries.find((entry) => entry.key.length === key.length && key.every((part, index) => entry.key[index] === part))?.value;

const knownFields = (entries, key) => {
  const inline = valueOf(entries, ...key);
  const fields = inline?.startsWith('{')
    ? [...inline.matchAll(/(?:[{,])\s*(package|path|workspace)\s*=\s*("[^"]*"|'[^']*'|true|false)(?=\s*[,}])/g)]
    : [];
  return Object.fromEntries(['package', 'path', 'workspace'].flatMap((field) => {
    const value = valueOf(entries, ...key, field) ?? fields.find(([, name]) => name === field)?.[2];
    return value === undefined ? [] : [[field, unquote(value)]];
  }));
};

const findWorkspace = (root, pkg, entries) => {
  const explicit = valueOf(entries, 'package', 'workspace');
  if (explicit) {
    const folder = repositoryPath(root, pkg, unquote(explicit), true);
    return folder === null ? null : { folder, entries: manifest(root, folder) };
  }
  for (let folder = pkg; ; folder = posix.dirname(folder)) {
    const workspace = folder === pkg ? entries : manifest(root, folder);
    if (workspace.some(({ key }) => key[0] === 'workspace')) return { folder, entries: workspace };
    if (folder === '.') return null;
  }
};

const externalName = (name) => name.replaceAll('-', '_');

/** Package and library names are distinct when Cargo sets an explicit library name. */
export const cargoNames = (root, pkg) => {
  const entries = manifest(root, pkg);
  const name = valueOf(entries, 'package', 'name');
  const library = valueOf(entries, 'lib', 'name') ?? name;
  return { name: name && unquote(name), library: library && externalName(unquote(library)) };
};

/** Rust names inherited by the importing member for a local, renamed workspace dependency. */
export const inheritedAliases = (root, pkg, wanted, packageName) => {
  if (!packageName) return [];
  const entries = manifest(root, pkg);
  const dependencyTables = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
  const dependencies = entries.flatMap(({ key }) => {
    const table = key[0] === 'target' ? 2 : 0;
    if (!dependencyTables.has(key[table]) || key.length <= table + 1) return [];
    return [key.slice(0, table + 2)];
  });
  const workspace = findWorkspace(root, pkg, entries);
  if (!workspace) return [];
  return [...new Set(dependencies.flatMap((key) => {
    const alias = key.at(-1);
    if (knownFields(entries, key).workspace !== 'true') return [];
    const inherited = knownFields(workspace.entries, ['workspace', 'dependencies', alias]);
    if (inherited.package !== packageName) return [];
    const pkgPath = inherited.path && repositoryPath(root, workspace.folder, inherited.path, true);
    return inherited.path && pkgPath !== wanted ? [] : [externalName(alias)];
  }))];
};
