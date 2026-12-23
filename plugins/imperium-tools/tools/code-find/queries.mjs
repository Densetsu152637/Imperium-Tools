// The five questions: each asks ast-grep for syntax nodes and turns its output into results. No rewrite is ever asked for.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { languageOf } from './languages.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = ['-c', join(HERE, 'sgconfig.yml'), '--custom-languages', 'ignore'];
const COMMON = ['--no-ignore', 'hidden', '--json=stream', '-j', '4'];

export const slashes = (path) => path.replaceAll('\\', '/').replace(/^\.\//, '');
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byPlace = (a, b) => order(a.path, b.path) || a.line - b.line;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const kinds = (list) => list.map((kind) => ({ kind }));
const firstLine = (text) => text.split('\n')[0].trim();

/** Matches of the rules (each `{id, language, rule}`), passed as JSON, which is YAML, so a name stays data. */
const scan = (engine, rules, paths) =>
  engine
    .run(['scan', ...CONFIG, '--inline-rules', rules.map((rule) => JSON.stringify(rule)).join('\n---\n'), ...COMMON, ...paths])
    .map((line) => JSON.parse(line))
    .map((match) => ({
      rule: match.ruleId.split('-')[0],
      language: match.language,
      path: slashes(match.file),
      line: match.range.start.line + 1,
      start: match.range.byteOffset.start,
      column: match.charCount?.leading ?? match.range.start.column,
      text: match.text,
      lines: match.lines,
    }));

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
  chunks(paths.map((path) => (path.startsWith('-') ? `./${path}` : path))).flatMap((chunk) =>
    engine
      .run(['outline', ...CONFIG, '--outline-rules', join(HERE, 'outline-fix.yml'), '--items', 'structure', '--view', 'expanded', ...COMMON, ...chunk])
      .map((line) => JSON.parse(line))
      .map((file) => ({ path: slashes(file.path), items: file.items })),
  );

const MODULE_POINTER = /^(pub(\([^)]*\))?\s+)?mod\s+[\p{L}\p{N}_]+\s*;/u;

/** Every identifier spelled `name`, each marked as a definition, an import, a call or another reference. */
const sites = (engine, name, languages, paths) => {
  const regex = `^${escape(name)}$`;
  const rules = languages.flatMap(({ name: language, ids, decls, imports }) => {
    const node = { any: kinds(ids), regex };
    const rule = (id, extra) => ({ id: `${id}-${language}`, language, rule: { ...node, ...extra } });
    return [
      rule('ref', {}),
      rule('def', { inside: { any: kinds(decls), field: 'name', stopBy: 'neighbor' } }),
      rule('imp', { inside: { any: kinds(imports), stopBy: 'end' } }),
      ...(language === 'Python'
        ? [rule('def', { inside: { kind: 'assignment', field: 'left', inside: { kind: 'expression_statement', inside: { kind: 'module' } } } })]
        : []),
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
    .map((site) => {
      const chars = [...site.lines.split('\n')[0]];
      const before = chars.slice(0, site.column).join('');
      const after = chars.slice(site.column).join('').slice(name.length);
      const called = /^\s*(::\s*<[^()]*>|<[^<>()]*>)?\s*(\?\.)?\(/.test(after);
      const kind = site.marks.has('def') ? 'def' : site.marks.has('imp') ? 'import' : called ? (before.endsWith('.') ? 'method-call' : 'call') : 'ref';
      return { path: site.path, line: site.line, kind, signature: firstLine(site.lines) };
    })
    .sort(byPlace);
  // `mod name;` only points at a file: it counts as the definition where nothing else defines the name.
  const pointer = (site) => site.kind === 'def' && MODULE_POINTER.test(site.signature);
  return all.some((site) => site.kind === 'def' && !pointer(site)) ? all.filter((site) => !pointer(site)) : all;
};

export const definitions = (engine, name, languages, paths) => {
  const results = sites(engine, name, languages, paths).filter(({ kind }) => kind === 'def');
  return { results: results.map(({ path, line, signature }) => ({ kind: 'def', path, line, signature })), notes: [] };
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

const importRules = (languages) =>
  languages.flatMap(({ name: language }) => {
    const rule = (id, matcher) => ({ id: `${id}-${language}`, language, rule: matcher });
    if (language === 'Rust') return [rule('use', { kind: 'use_declaration' }), rule('mod', { kind: 'mod_item', regex: ';$' })];
    if (language === 'Go') return [rule('use', { kind: 'import_spec' })];
    if (language === 'Python') return [rule('use', { any: kinds(['import_statement', 'import_from_statement']) })];
    return [
      rule('use', { kind: 'import_statement' }),
      rule('use', { kind: 'export_statement', has: { field: 'source', kind: 'string' } }),
      rule('use', { kind: 'call_expression', has: { field: 'function', regex: '^(require|import)$' } }),
    ];
  });

const stem = (path) => path.slice(0, path.length - extname(path).length);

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
    const file = join(root, at, 'go.mod');
    const module = existsSync(file) ? /^module\s+(\S+)/m.exec(readFileSync(file, 'utf8'))?.[1] : undefined;
    if (module) return { exact: posix.join(module, posix.relative(at, folder)) };
    if (at === '.') return { suffix: folder };
  }
};

/** Whether one import statement refers to the file or folder `target` (relative to the root). */
const refersTo = ({ language, text, path }, target, root, isFolder) => {
  const targetLanguage = isFolder ? null : languageOf(target)?.name;
  const family = (name) => (['TypeScript', 'Tsx', 'JavaScript'].includes(name) ? 'script' : name);
  if (targetLanguage && family(targetLanguage) !== family(language)) return false;
  if (family(language) === 'script') {
    const wanted = new Set([stem(target), target]);
    if (basename(stem(target)) === 'index') wanted.add(posix.dirname(target));
    if (isFolder) wanted.add(posix.join(target, 'index'));
    return [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.[^'"]*)['"]/g)].some(([, spec]) => {
      const at = posix.join(posix.dirname(path), spec).replace(/\/$/, '');
      return wanted.has(at) || wanted.has(stem(at));
    });
  }
  if (language === 'Python') {
    const module = isFolder ? target : stem(target).replace(/(^|\/)__init__$/, '');
    const dotted = module.replaceAll('/', '.');
    return pythonModules(text, path).some((found) => {
      if (found.path !== undefined) return found.path === module;
      // A single word only names a top-level module or a neighbour; deeper files would match any `import os`.
      if (!found.module.includes('.')) return [found.module, posix.join(posix.dirname(path), found.module).replaceAll('/', '.')].includes(dotted);
      return dotted === found.module || dotted.endsWith(`.${found.module}`);
    });
  }
  if (language === 'Go') {
    const spec = /"([^"]+)"/.exec(text)?.[1];
    const { exact, suffix } = goPackage(root, isFolder ? target : posix.dirname(target));
    return spec !== undefined && (exact !== undefined ? spec === exact : spec === suffix || spec.endsWith(`/${suffix}`));
  }
  const module = ['mod', 'lib', 'main'].includes(basename(stem(target))) ? posix.basename(posix.dirname(target)) : basename(stem(target));
  const declared = /\bmod\s+([\p{L}\p{N}_]+)\s*;$/u.exec(text)?.[1];
  if (!declared) return word(module).test(text);
  const from = basename(stem(path));
  const base = ['mod', 'lib', 'main'].includes(from) ? posix.dirname(path) : stem(path);
  return [posix.join(base, `${declared}.rs`), posix.join(base, declared, 'mod.rs')].includes(target);
};

/** Importers of a name, or of a file or folder when `target` is `{path, folder}`. */
export const importers = (engine, target, languages, paths, root) => {
  const results = scan(engine, importRules(languages), paths)
    .filter((match) => (typeof target === 'string' ? word(target).test(match.text) : refersTo(match, target.path, root, target.folder)))
    .filter((match) => !(typeof target !== 'string' && match.path === target.path))
    .map(({ path, line, text }) => ({ kind: 'import', path, line, signature: text.replace(/\s+/g, ' ').trim() }))
    .sort(byPlace);
  const unique = [...new Map(results.map((result) => [`${result.path}:${result.line}`, result])).values()];
  return { results: unique, notes: typeof target === 'string' ? [] : ['Path aliases, package names and computed imports are not resolved.'] };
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
