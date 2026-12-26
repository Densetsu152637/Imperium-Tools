// The supported languages, their syntax node kinds, and the source files that are in none of them.
import { readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { readRepositoryFile } from './repository-path.mjs';

const TS_IDS = ['identifier', 'property_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'type_identifier'];
const TS_DECLS = [
  'function_declaration', 'generator_function_declaration', 'method_definition', 'class_declaration',
  'abstract_class_declaration', 'interface_declaration', 'type_alias_declaration', 'enum_declaration',
  'variable_declarator', 'method_signature', 'function_signature',
];
const TS_TYPES = ['class_declaration', 'abstract_class_declaration', 'interface_declaration', 'class'];

const script = (extensions) => ({
  extensions,
  ids: TS_IDS,
  decls: TS_DECLS,
  imports: ['import_statement'],
  types: TS_TYPES,
  members: ['public_field_definition', 'property_signature', 'enum_assignment'],
});

/** `name` is what ast-grep calls the language; `id` is what `--lang` accepts. */
export const LANGUAGES = [
  {
    name: 'Rust', id: 'rust', aliases: ['rs'], extensions: ['.rs'],
    ids: ['identifier', 'field_identifier', 'type_identifier'],
    decls: ['function_item', 'function_signature_item', 'struct_item', 'enum_item', 'union_item', 'trait_item', 'type_item', 'const_item', 'static_item', 'mod_item', 'macro_definition'],
    imports: ['use_declaration'],
    types: ['impl_item'],
    members: ['enum_variant', 'field_declaration'],
  },
  { name: 'TypeScript', id: 'typescript', aliases: ['ts'], ...script(['.ts', '.mts', '.cts']) },
  { name: 'Tsx', id: 'typescript', aliases: ['ts', 'tsx'], ...script(['.tsx']) },
  {
    name: 'JavaScript', id: 'javascript', aliases: ['js', 'jsx'], extensions: ['.js', '.mjs', '.cjs', '.jsx'],
    ids: ['identifier', 'property_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'],
    decls: ['function_declaration', 'generator_function_declaration', 'method_definition', 'class_declaration', 'variable_declarator'],
    imports: ['import_statement'],
    types: ['class_declaration', 'class'],
    members: [],
  },
  {
    name: 'Python', id: 'python', aliases: ['py'], extensions: ['.py', '.pyi'],
    ids: ['identifier'],
    decls: ['function_definition', 'class_definition'],
    imports: ['import_statement', 'import_from_statement'],
    types: ['class_definition'],
  },
  {
    name: 'Go', id: 'go', aliases: ['golang'], extensions: ['.go'],
    ids: ['identifier', 'field_identifier', 'type_identifier'],
    decls: ['function_declaration', 'method_declaration', 'type_spec', 'const_spec', 'var_spec', 'method_elem'],
    imports: ['import_declaration'],
    types: ['type_spec', 'method_declaration'],
    members: ['field_declaration'],
  },
];

export const SUPPORTED = 'Rust, TypeScript, JavaScript, Python, Go';

export const languageOf = (path) => LANGUAGES.find((language) => language.extensions.includes(extname(path).toLowerCase()));

/** The languages `--lang` selects, or an empty list for one the tool does not read. */
export const select = (wanted) =>
  wanted === undefined ? LANGUAGES : LANGUAGES.filter(({ id, aliases }) => id === wanted.toLowerCase() || aliases.includes(wanted.toLowerCase()));

const OTHER_SOURCE = new Set(
  ('.c .h .cc .cpp .cxx .hpp .cs .java .kt .kts .scala .swift .m .mm .rb .php .pl .lua .sh .bash .zsh .ps1 .vue .svelte ' +
    '.r .jl .dart .ex .exs .erl .hs .ml .fs .clj .zig .nim .ratio .groovy').split(' '),
);
const SKIPPED = new Set(['.git', 'node_modules', 'target', 'dist', 'build', 'vendor', '.venv', '__pycache__']);

/** Folder names that the root's .gitignore lists plainly; enough to keep this count from naming ignored output. */
const ignoredNames = (root) => {
  const text = readRepositoryFile(root, '.', '.gitignore') ?? '';
  const lines = text.split('\n').map((line) => line.trim().replace(/^\/|\/$/g, ''));
  return lines.filter((line) => line && !/[*?![\]#/]/.test(line));
};

/** The files under `start`, build and dependency folders left out. Links are not followed. */
export function* filesUnder(root, start = root, limit = 50_000) {
  const skip = new Set([...SKIPPED, ...ignoredNames(root)]);
  const queue = [start];
  let seen = 0;
  while (queue.length && seen < limit) {
    const folder = queue.pop();
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (skip.has(entry.name)) continue;
      if (entry.isDirectory()) queue.push(join(folder, entry.name));
      else if (entry.isFile()) yield join(folder, entry.name);
    }
  }
}

/** `[extension, count]` of source files under `start` that no search here can read. */
export const unsupported = (root, start = root) => {
  const counts = new Map();
  for (const path of filesUnder(root, start)) {
    const extension = extname(path).toLowerCase();
    if (OTHER_SOURCE.has(extension)) counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1));
};
