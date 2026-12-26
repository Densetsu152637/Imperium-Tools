// The five questions: each asks ast-grep for syntax nodes and turns its output into results. No rewrite is ever asked for.
import { basename, dirname, extname, isAbsolute, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesUnder, languageOf } from './languages.mjs';
import { pathSlashes, readRepositoryFile, repositoryPath } from './repository-path.mjs';
import { rustModuleGraph, rustModuleSeeds, rustUses } from './rust-imports.mjs';
import { inlineModules, inlineNames } from './rust-module-paths.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = ['-c', join(HERE, 'sgconfig.yml'), '--custom-languages', 'ignore'];
const COMMON = ['--no-ignore', 'hidden', '--json=stream', '-j', '4'];

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byPlace = (a, b) => order(a.path, b.path) || a.line - b.line;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const kinds = (list) => list.map((kind) => ({ kind }));
const firstLine = (text) => text.split('\n')[0].trim();
const matchPath = (reported) => {
  const path = pathSlashes(reported);
  const normalized = posix.normalize(path);
  return !path || path.includes('\0') || isAbsolute(path) || normalized === '..' || normalized.startsWith('../') ? null : normalized;
};
const pathArgument = (path) => path.startsWith('-') ? './' + path : path;

/** Matches of the rules (each `{id, language, rule}`), passed as JSON, which is YAML, so a name stays data. */
const scan = (engine, rules, paths) =>
  engine
    .run(['scan', ...CONFIG, '--inline-rules', rules.map((rule) => JSON.stringify(rule)).join('\n---\n'), ...COMMON, ...paths.map(pathArgument)])
    .map((line) => JSON.parse(line))
    .map((match) => ({
      rule: match.ruleId.split('-')[0],
      language: match.language,
      path: matchPath(match.file),
      line: match.range.start.line + 1,
      start: match.range.byteOffset.start,
      column: match.charCount?.leading ?? match.range.start.column,
      text: match.text,
      lines: match.lines,
      secondary: match.labels?.find(({ style }) => style === 'secondary')?.text,
    }))
    .filter(({ path }) => path !== null);

const gapRule = (language) => ({ id: 'gap-' + language, language, rule: { kind: 'ERROR' } });
const gapPaths = (matches) => [...new Set(matches.filter(({ rule }) => rule === 'gap').map(({ path }) => path))].sort(order);

/** Sorted, unique source paths with an ERROR node reported by ast-grep. */
export const parseGaps = (engine, languages, paths) =>
  gapPaths(scan(engine, languages.map(({ name }) => gapRule(name)), paths));

const chunks = (paths) => {
  const all = [[]];
  let size = 0;
  for (const path of paths) {
    if (size + path.length > 20_000) {
      all.push([]);
      size = 0;
    }
    all.at(-1).push(path);
    size += path.length + 3;
  }
  return all.filter((chunk) => chunk.length);
};

/** `{path, items}` per file from `ast-grep outline`. */
const outlines = (engine, paths) =>
  chunks(paths.map(pathArgument)).flatMap((chunk) =>
    engine
      .run(['outline', ...CONFIG, '--outline-rules', join(HERE, 'outline-fix.yml'), '--items', 'structure', '--view', 'expanded', ...COMMON, ...chunk])
      .map((line) => JSON.parse(line))
      .map((file) => ({ path: matchPath(file.path), items: file.items }))
      .filter(({ path }) => path !== null),
  );

const MODULE_POINTER = /^(pub(\([^)]*\))?\s+)?mod\s+[\p{L}\p{N}_]+\s*;/u;

/** Rules for names declared as a member: a variant, a field or a property. */
const memberRules = (language, members, rule) => [
  ...(members?.length ? [rule('def', { inside: { any: kinds(members), field: 'name', stopBy: 'neighbor' } })] : []),
  ...(['TypeScript', 'Tsx'].includes(language) ? [rule('def', { inside: { kind: 'pair', field: 'key' } }), rule('def', { inside: { kind: 'enum_body' } })] : []),
  ...(language === 'JavaScript'
    ? [rule('def', { inside: { kind: 'pair', field: 'key' } }), rule('def', { inside: { kind: 'field_definition', field: 'property' } })]
    : []),
  ...(language === 'Python'
    ? [rule('def', { inside: { kind: 'assignment', field: 'left', inside: { kind: 'expression_statement', inside: { kind: 'block', inside: { kind: 'class_definition' } } } } })]
    : []),
];

/**
 * How one occurrence is used. Rust macro bodies are not parsed, only split into tokens: `fn name`, `struct name` and
 * `name(` are read from the text, and any other use there is named as such.
 */
const kindOf = (site, name) => {
  if (site.marks.has('def')) return 'def';
  if (site.marks.has('imp')) return 'import';
  const chars = [...site.lines.split('\n')[0]];
  const before = chars.slice(0, site.column).join('');
  const after = chars.slice(site.column).join('').slice(name.length);
  // Not `'static Name` or `*const Name`, which are types.
  if (site.marks.has('mac') && /(?<!['*])\b(fn|struct|enum|trait|union|type|const|static)\s+$/.test(before)) return 'def';
  const called = /^\s*(::\s*<[^()]*>|<[^<>()]*>)?\s*(\?\.)?\(/.test(after) || (site.language === 'Rust' && /^!\s*[([{]/.test(after));
  if (called) return before.endsWith('.') ? 'method-call' : 'call';
  return site.marks.has('mac') ? 'ref (macro)' : 'ref';
};

/** Every identifier spelled `name`, each marked as a definition, an import, a call or another reference. */
const sites = (engine, name, languages, paths, { members: withMembers = false } = {}) => {
  const regex = `^${escape(name)}$`;
  const rules = languages.flatMap(({ name: language, ids, decls, imports, members }) => {
    const node = { any: kinds(ids), regex };
    const rule = (id, extra) => ({ id: `${id}-${language}`, language, rule: { ...node, ...extra } });
    return [
      rule('ref', {}),
      rule('def', { inside: { any: kinds(decls), field: 'name', stopBy: 'neighbor' } }),
      rule('imp', { inside: { any: kinds(imports), stopBy: 'end' } }),
      ...(language === 'Python'
        ? [rule('def', { inside: { kind: 'assignment', field: 'left', inside: { kind: 'expression_statement', inside: { kind: 'module' } } } })]
        : []),
      ...(language === 'Rust' ? [rule('mac', { inside: { kind: 'token_tree', stopBy: 'end' } })] : []),
      ...(withMembers ? memberRules(language, members, rule) : []),
    ];
  });
  const found = new Map();
  for (const match of scan(engine, rules, paths)) {
    const key = `${match.path}:${match.start}`;
    const site = found.get(key) ?? { ...match, marks: new Set() };
    site.marks.add(match.rule);
    found.set(key, site);
  }
  const all = [...found.values()]
    .map((site) => ({ path: site.path, line: site.line, kind: kindOf(site, name), signature: firstLine(site.lines) }))
    .sort(byPlace);
  // `mod name;` only points at a file: it counts as the definition where nothing else defines the name.
  const pointer = (site) => site.kind === 'def' && MODULE_POINTER.test(site.signature);
  return all.some((site) => site.kind === 'def' && !pointer(site)) ? all.filter((site) => !pointer(site)) : all;
};

/** The file a `mod name;` in `path` points at, or null. */
const moduleFile = (root, path, name) => {
  const from = posix.basename(path, '.rs');
  const folder = ['mod', 'lib', 'main'].includes(from) ? posix.dirname(path) : posix.join(posix.dirname(path), from);
  return [posix.join(folder, `${name}.rs`), posix.join(folder, name, 'mod.rs')].map((file) => repositoryPath(root, '.', file)).find((file) => file !== null) ?? null;
};

/** Where only modules carry the name, what was probably meant is inside them: the names declared there, prefixed ones first. */
const moduleNote = (engine, name, pointers, root) => {
  const files = pointers.map(({ path }) => moduleFile(root, path, name)).filter(Boolean);
  const prefixed = (item) => (item.name.toLowerCase().startsWith(name.toLowerCase()) ? 0 : 1);
  const items = (files.length ? outlines(engine, files) : [])
    .flatMap((file) => file.items.filter((item) => !item.isImport).map((item) => ({ name: item.name, path: file.path, line: item.range.start.line + 1 })))
    .sort((a, b) => prefixed(a) - prefixed(b) || byPlace(a, b));
  // An `impl` block repeats the name of its type.
  const seen = new Set();
  const named = items.filter((item) => {
    const key = `${item.path} ${item.name.replace(/<.*/, '')}`;
    return !seen.has(key) && seen.add(key);
  });
  if (!named.length) return `${name} is only a module here.`;
  const shown = named.slice(0, 8).map((item) => `${item.name} (${item.path}:${item.line})`);
  return `${name} is only a module here. Declared in it: ${shown.join(', ')}${named.length > shown.length ? `, and ${named.length - shown.length} more (outline it)` : ''}.`;
};

export const definitions = (engine, name, languages, paths, root) => {
  const found = sites(engine, name, languages, paths, { members: true }).filter(({ kind }) => kind === 'def');
  const results = found.map(({ path, line, signature }) => ({ kind: 'def', path, line, signature }));
  const modulesOnly = results.length > 0 && results.every(({ signature }) => MODULE_POINTER.test(signature));
  return { results, notes: modulesOnly ? [moduleNote(engine, name, results, root)] : [] };
};

/** The innermost outline item around a line (0-based, as ast-grep counts). */
const enclosing = (items, line) => {
  let best;
  for (const item of items ?? []) {
    if (!item.isImport && item.range.start.line <= line && line <= item.range.end.line) best = enclosing(item.members, line) ?? item.name;
  }
  return best;
};

/** Definitions first, then one result per file, calling function and kind of use. */
export const callers = (engine, name, languages, paths) => {
  const all = sites(engine, name, languages, paths);
  const defs = all.filter(({ kind }) => kind === 'def');
  const uses = all.filter(({ kind }) => kind !== 'def');
  const tree = new Map(uses.length ? outlines(engine, [...new Set(uses.map(({ path }) => path))]).map((file) => [file.path, file.items]) : []);
  const groups = new Map();
  for (const { path, line, kind } of uses) {
    const within = kind === 'import' ? null : (enclosing(tree.get(path), line - 1) ?? '(top level)');
    const key = JSON.stringify([path, kind, within]);
    const group = groups.get(key) ?? { kind, path, line, lines: [], in: within };
    group.lines.push(line);
    groups.set(key, group);
  }
  return {
    results: [...defs.map(({ path, line, signature }) => ({ kind: 'def', path, line, signature })), ...groups.values()],
    notes: defs.length > 1 ? [`${defs.length} definitions share this name; uses are not assigned to one of them.`] : [],
  };
};

/** Text without `<...>` (or `[...]`) groups, so that type arguments are not read as base types. */
const bare = (text, open, close) => {
  const group = new RegExp(`${escape(open)}[^${escape(open)}${escape(close)}]*${escape(close)}`, 'g');
  let out = text.replaceAll('->', ' ').replaceAll('=>', ' ');
  for (let next; (next = out.replace(group, '')) !== out; ) out = next;
  return out;
};
const last = (entry) => entry.trim().split(/::|\./).pop().trim();
const names = (list) => list.split(',').map(last);

/** Whether the header of a type declaration names `name` as a base type or implemented trait. */
export const declares = (language, text, name) => {
  if (language === 'Python') {
    const header = /^class\s+\w+\s*\(([\s\S]*?)\)\s*:/.exec(bare(text, '[', ']'));
    return header !== null && names(header[1].split(',').filter((part) => !part.includes('=')).join(',')).includes(name);
  }
  const header = bare(text, '<', '>').split('{')[0];
  if (language === 'Rust') {
    const trait = /^(?:unsafe\s+)?impl\b\s*(.*?)\s+for\s/s.exec(header);
    return trait !== null && last(trait[1]) === name;
  }
  const base = /\bextends\s+([\s\S]*?)(?=\bimplements\b|$)/.exec(header);
  const implemented = /\bimplements\s+([\s\S]*)$/.exec(header);
  return [base, implemented].some((part) => part !== null && names(part[1]).includes(name));
};

const RECEIVER = /^func\s*\(\s*(?:[\p{L}_][\p{L}\p{N}_]*\s+)?\*?\s*([\p{L}_][\p{L}\p{N}_]*)/u;

/** Go has no `implements`: a type implements an interface when it declares all of its methods, compared by name. */
const goImplementations = (engine, name, paths) => {
  const rule = (id, kind, extra = {}) => ({ id: `${id}-Go`, language: 'Go', rule: { kind, ...extra } });
  const declared = scan(engine, [rule('type', 'type_spec'), rule('method', 'method_declaration')], paths);
  const types = declared.filter(({ rule: id }) => id === 'type');
  const asked = types.filter(({ text }) => new RegExp(`^${escape(name)}\\b[^=]*?\\binterface\\s*\\{`).test(text));
  if (!asked.length) return { results: [], notes: [`No Go interface named ${name} is declared here.`] };
  const wanted = [...new Set(asked.flatMap(({ text }) => [...text.slice(text.indexOf('{')).matchAll(/[{;\n]\s*([\p{L}_][\p{L}\p{N}_]*)\s*\(/gu)].map((m) => m[1])))];
  if (!wanted.length) return { results: [], notes: [`Go interface ${name} lists no methods of its own, so every type or an embedded interface decides.`] };
  const methods = new Map();
  for (const method of declared.filter(({ rule: id }) => id === 'method')) {
    const receiver = RECEIVER.exec(method.text)?.[1];
    const called = /\)\s*([\p{L}_][\p{L}\p{N}_]*)\s*[([]/u.exec(method.text)?.[1];
    if (!receiver || !called) continue;
    const key = `${posix.dirname(method.path)}\n${receiver}`;
    methods.set(key, (methods.get(key) ?? new Set()).add(called));
  }
  const results = types
    .filter((type) => {
      const has = methods.get(`${posix.dirname(type.path)}\n${/^[\p{L}_][\p{L}\p{N}_]*/u.exec(type.text)?.[0]}`);
      return has !== undefined && wanted.every((method) => has.has(method));
    })
    .map(({ path, line, lines }) => ({ kind: 'impl', path, line, signature: firstLine(lines) }))
    .sort(byPlace);
  return { results, notes: [`Go: matched by method names only (${wanted.join(', ')}); embedded types and signatures are not checked.`] };
};

export const implementations = (engine, name, languages, paths) => {
  const rules = languages
    .filter(({ name: language }) => language !== 'Go')
    .map(({ name: language, types }) => ({ id: `type-${language}`, language, rule: { any: kinds(types), regex: `\\b${escape(name)}\\b` } }));
  const direct = (rules.length ? scan(engine, rules, paths) : [])
    .filter(({ language, text }) => declares(language, text, name))
    .map(({ path, line, lines }) => ({ kind: 'impl', path, line, signature: firstLine(lines) }));
  const go = languages.some(({ name: language }) => language === 'Go') ? goImplementations(engine, name, paths) : { results: [], notes: [] };
  return {
    results: [...direct, ...go.results].sort(byPlace),
    // The Go note is noise when another language answered and Go has no such interface.
    notes: ['Direct implementations only; derived, macro-made and structurally typed ones are not seen.', ...(go.results.length || !direct.length ? go.notes : [])],
  };
};

const word = (name) => new RegExp(`(?<![\\p{L}\\p{N}_$-])${escape(name)}(?![\\p{L}\\p{N}_$-])`, 'u');

const rustRule = (id, rule) => ({ id: id + '-Rust', language: 'Rust', rule });
const rustModuleRules = (withModulePaths) => [
  rustRule('mod', { kind: 'mod_item', regex: ';$' }),
  rustRule('inline', { kind: 'mod_item', has: { field: 'body', kind: 'declaration_list' } }),
  ...(withModulePaths ? [rustRule('pathmod', {
    kind: 'mod_item',
    follows: {
      kind: 'attribute_item',
      regex: '^#\\s*\\[\\s*path\\s*=',
      stopBy: { not: { any: kinds(['attribute_item', 'line_comment', 'block_comment']) } },
    },
  })] : []),
];

const importRules = (languages, withModulePaths = false) =>
  languages.flatMap(({ name: language }) => {
    const rule = (id, matcher) => ({ id: id + '-' + language, language, rule: matcher });
    if (language === 'Rust') return [rule('use', { kind: 'use_declaration' }), ...rustModuleRules(withModulePaths)];
    if (language === 'Go') return [rule('use', { kind: 'import_spec' })];
    if (language === 'Python') return [rule('use', { any: kinds(['import_statement', 'import_from_statement']) })];
    return [
      rule('use', { kind: 'import_statement' }),
      rule('use', { kind: 'export_statement', has: { field: 'source', kind: 'string' } }),
      rule('use', { kind: 'call_expression', has: { field: 'function', regex: '^(require|import)$' } }),
    ];
  });

const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const stem = (path) => path.slice(0, path.length - extname(path).length);
/** Without a script extension; `./log.test` keeps its ending. */
const scriptStem = (path) => (SCRIPT_EXTENSIONS.includes(extname(path)) ? stem(path) : path);

const pythonModules = (text, from) => {
  const flat = text.replace(/#.*$/gm, ' ').replace(/[()\\]/g, ' ').replace(/\s+/g, ' ').trim();
  const named = (list) => list.split(',').map((part) => part.trim().split(' ')[0]).filter(Boolean);
  const plain = /^import (.*)$/.exec(flat);
  if (plain) return named(plain[1]).map((module) => ({ module }));
  const match = /^from (\.*)([\w.]*) import (.*)$/.exec(flat);
  if (!match) return [];
  const [, dots, base, list] = match;
  const modules = [base, ...named(list).filter((part) => part !== '*').map((part) => (base ? `${base}.${part}` : part))].filter(Boolean);
  if (!dots) return modules.map((module) => ({ module }));
  const folder = posix.join(posix.dirname(from), '../'.repeat(dots.length - 1));
  return (base ? modules : [...modules, '']).map((module) => ({ path: posix.join(folder, ...module.split('.')) }));
};

/** The Go import path of a folder, from the nearest go.mod inside the root; the folder itself where there is none. */
const goPackage = (root, folder) => {
  for (let at = folder; ; at = posix.dirname(at)) {
    const manifest = readRepositoryFile(root, at, 'go.mod');
    const module = manifest && /^module\s+(\S+)/m.exec(manifest)?.[1];
    if (module) return { exact: posix.join(module, posix.relative(at, folder)) };
    if (at === '.') return { suffix: folder };
  }
};

const isFileAt = (root, path) => repositoryPath(root, '.', path) !== null;

/** Whether a relative specifier (already joined to the importer's folder) means the target. */
const scriptMeans = (root, at, target, isFolder) => {
  if (!isFolder && (at === target || at === scriptStem(target))) return true;
  // `./a.js` stands for the TypeScript file `a.ts`.
  if (!isFolder && scriptStem(at) === scriptStem(target) && !isFileAt(root, at)) return true;
  const folder = isFolder ? target : basename(scriptStem(target)) === 'index' ? posix.dirname(target) : null;
  // A folder means its index only where no file has that name.
  return folder !== null && at === (isFolder ? target : folder) && !SCRIPT_EXTENSIONS.some((extension) => isFileAt(root, `${folder}${extension}`))
    ? true
    : folder !== null && at === posix.join(folder, 'index');
};

/** The file an absolute Python module means from one importer: the nearest folder above it (or its `src`) that has it. */
const pythonFile = (root, module, importer) => {
  const parts = module.split('.');
  const above = [posix.dirname(importer)];
  while (above.at(-1) !== '.') above.push(posix.dirname(above.at(-1)));
  // A single word is only a neighbour or a top-level module: `import os` never means a file deeper down.
  const folders = parts.length > 1 ? above : [above[0], '.'];
  for (const folder of folders) {
    for (const base of [folder, posix.join(folder, 'src')]) {
      const at = posix.join(base, ...parts);
      const found = [`${at}.py`, posix.join(at, '__init__.py'), `${at}.pyi`].find((path) => isFileAt(root, path));
      if (found) return found;
    }
  }
  return null;
};

const pythonRefers = (root, text, path, target, isFolder) => {
  const module = isFolder ? target : stem(target).replace(/(^|\/)__init__$/, '');
  return pythonModules(text, path).some((found) => {
    if (found.path !== undefined) return found.path === module;
    const file = pythonFile(root, found.module, path);
    if (file !== null) return file === target || (isFolder && file === posix.join(target, '__init__.py'));
    // Another layout (a configured search path): accept the ending of the path only where one file has it.
    if (!found.module.includes('.') || !module.replaceAll('/', '.').endsWith(found.module)) return false;
    const ending = found.module.replaceAll('.', '/');
    const same = [...filesUnder(root)].map((full) => pathSlashes(relative(root, full))).filter((other) => [`${ending}.py`, `${ending}/__init__.py`].some((end) => other === end || other.endsWith(`/${end}`)));
    return same.length === 1 && same[0] === target;
  });
};

/** Whether one import statement refers to the file or folder `target` (relative to the root). */
const refersTo = (match, target, root, isFolder, rust) => {
  const { language, text, path } = match;
  const targetLanguage = isFolder ? null : languageOf(target)?.name;
  const family = (name) => (['TypeScript', 'Tsx', 'JavaScript'].includes(name) ? 'script' : name);
  if (targetLanguage && family(targetLanguage) !== family(language)) return false;
  if (family(language) === 'script') {
    return [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.[^'"]*)['"]/g)].some(([, spec]) =>
      scriptMeans(root, posix.join(posix.dirname(path), spec).replace(/\/$/, ''), target, isFolder),
    );
  }
  if (language === 'Python') return pythonRefers(root, text, path, target, isFolder);
  if (language === 'Go') {
    const spec = /"([^"]+)"/.exec(text)?.[1];
    const { exact, suffix } = goPackage(root, isFolder ? target : posix.dirname(target));
    return spec !== undefined && (exact !== undefined ? spec === exact : spec === suffix || spec.endsWith(`/${suffix}`));
  }
  return rust(match);
};

const rustImportMetadata = (engine, root, matches, paths, file) => {
  let graph = rustModuleGraph(root, matches);
  if (paths.length === 1 && paths[0] === '.') return { graph, gaps: [] };
  const sources = [...new Set(matches.map(({ path }) => path))];
  const seen = new Set(sources);
  const context = file.folder ? sources : [...sources, file.path];
  let pending = [...new Set([...rustModuleSeeds(root, context, matches), ...graph.files])].filter((path) => !seen.has(path));
  const rules = [...rustModuleRules(true), gapRule('Rust')];
  const metadata = [...matches];
  while (pending.length && !engine.state.timedOut && !engine.state.failed) {
    pending.forEach((path) => seen.add(path));
    const bounded = pending.map((path) => repositoryPath(root, '.', path)).filter((path) => path !== null);
    for (const batch of chunks(bounded)) {
      for (const match of scan(engine, rules, batch)) metadata.push(match);
    }
    graph = rustModuleGraph(root, metadata);
    pending = graph.files.filter((path) => !seen.has(path));
  }
  return { graph, gaps: gapPaths(metadata) };
};

/** Importers of a name, or of a file or folder when the target specifies a path. */
export const importers = (engine, target, languages, paths, root) => {
  const file = typeof target === 'string' ? null : target;
  const rustFile = file && (file.folder || languageOf(file.path)?.name === 'Rust');
  const matches = scan(engine, importRules(languages, rustFile), paths);
  const rustMatches = rustFile ? matches.filter(({ language }) => language === 'Rust') : [];
  const around = inlineModules(rustMatches);
  const metadata = rustMatches.length ? rustImportMetadata(engine, root, rustMatches, paths, file) : null;
  const rust = metadata ? rustUses(root, file.path, file.folder, metadata.graph) : () => false;
  const results = matches
    .filter((match) => !['inline', 'pathmod'].includes(match.rule))
    .filter((match) => (file ? refersTo({ ...match, inline: inlineNames(around(match)) }, file.path, root, file.folder, rust) : word(target).test(match.text)))
    .filter((match) => !(typeof target !== 'string' && match.path === target.path))
    .map(({ path, line, text }) => ({ kind: 'import', path, line, signature: text.replace(/\s+/g, ' ').trim() }))
    .sort(byPlace);
  const unique = [...new Map(results.map((result) => [`${result.path}:${result.line}`, result])).values()];
  const notes = file ? ['Re-exports, script path aliases and computed imports are outside this search.'] : [];
  return { results: unique, notes, metadataGaps: metadata?.gaps };
};

/** One result per outline item, with its depth. Fields and variants of plain data types stay out. */
export const outline = (engine, paths, match) => {
  const results = [];
  for (const file of outlines(engine, paths).sort((a, b) => order(a.path, b.path))) {
    const add = (item, depth) => {
      if (item.isImport) return;
      if (!match || match.test(item.name)) {
        const line = item.range.start.line + 1;
        const signature = firstLine(item.signature || `${item.symbolType} ${item.name}`);
        results.push({ kind: item.symbolType, path: file.path, line, name: item.name, depth, exported: item.isExported === true, signature });
      }
      if (!['struct', 'enum', 'typeParameter'].includes(item.symbolType)) for (const member of item.members ?? []) add(member, depth + 1);
    };
    for (const item of file.items) add(item, 0);
  }
  return { results, notes: [] };
};
