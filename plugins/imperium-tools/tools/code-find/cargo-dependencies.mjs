// The manifest entries needed to identify local Cargo dependencies, without running Cargo.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { repositoryPath } from './repository-path.mjs';

const quoted = /"(?:[^"\\]|\\.)*"|'[^']*'/;
const decode = (text) => {
  if (text.startsWith("'")) return text.slice(1, -1);
  if (!text.startsWith('"')) return text;
  try {
    // TOML's eight-digit Unicode escapes express a scalar rather than a JSON UTF-16 code unit.
    const basic = text.replace(/\\\\|\\U([0-9a-fA-F]{8})/g, (escape, digits) =>
      digits ? JSON.stringify(String.fromCodePoint(Number.parseInt(digits, 16))).slice(1, -1) : escape,
    );
    return JSON.parse(basic);
  } catch {
    return null;
  }
};

const keyParts = (text) => [...text.matchAll(new RegExp(quoted.source + '|[\\w-]+', 'g'))].map(([part]) => decode(part));
const uncomment = (line) => line.replace(new RegExp(quoted.source + '|#.*', 'g'), (part) => (part.startsWith('#') ? '' : part));
const valuePattern = new RegExp('^((?:' + quoted.source + '|[\\w.-]|\\s)+?)\\s*=\\s*(.+)$');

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
      const assignment = valuePattern.exec(text);
      return assignment ? [{ key: [...table, ...keyParts(assignment[1])], value: assignment[2] }] : [];
    });
  } catch {
    return [];
  }
};

const valueOf = (entries, ...key) =>
  entries.find((entry) => entry.key.length === key.length && key.every((part, index) => entry.key[index] === part))?.value;

const inlineFields = (text) => {
  if (!text?.startsWith('{') || !text.endsWith('}')) return new Map();
  const tokens = text.slice(1, -1).matchAll(new RegExp(quoted.source + '|[[\\]{},]', 'g'));
  const starts = [1];
  let depth = 0;
  for (const { 0: token, index } of tokens) {
    if (token === '[' || token === '{') depth += 1;
    if (token === ']' || token === '}') depth -= 1;
    if (token === ',' && depth === 0) starts.push(index + 2);
  }
  return new Map(starts.flatMap((start, index) => {
    const field = valuePattern.exec(text.slice(start, (starts[index + 1] ?? text.length) - 1).trim());
    if (!field) return [];
    const [key] = keyParts(field[1]);
    return [[key, field[2].trim()]];
  }));
};

const knownFields = (entries, key) => {
  const inline = inlineFields(valueOf(entries, ...key));
  return Object.fromEntries(['package', 'path', 'workspace'].flatMap((field) => {
    const value = valueOf(entries, ...key, field) ?? inline.get(field);
    return value === undefined ? [] : [[field, decode(value)]];
  }));
};

const findWorkspace = (root, pkg, entries) => {
  const explicit = valueOf(entries, 'package', 'workspace');
  if (explicit) {
    const folder = repositoryPath(root, pkg, decode(explicit), true);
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
  const decodedLibrary = library && decode(library);
  return { name: name && decode(name), library: decodedLibrary && externalName(decodedLibrary) };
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
    if (!alias || knownFields(entries, key).workspace !== 'true') return [];
    const inherited = knownFields(workspace.entries, ['workspace', 'dependencies', alias]);
    if (inherited.package !== packageName) return [];
    if (!inherited.path || repositoryPath(root, workspace.folder, inherited.path, true) !== wanted) return [];
    return [externalName(alias)];
  }))];
};
