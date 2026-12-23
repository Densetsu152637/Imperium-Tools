#!/usr/bin/env node
// Find passages in a project's documents in few tokens, and find statements that have gone stale (docs/README.md).
// Exit 0: done, or nothing stale; 1: stale statements, or no such section; 2: wrong use, bad configuration or a check
// that could not be made. It runs nothing from the project but git, and no model.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './plan/is-main.mjs';
import { check } from './docs/check.mjs';
import { insideRoot, isDoc, listFiles, toPosix } from './docs/files.mjs';
import { readLines, sectionsOf, slugOf } from './docs/parse.mjs';
import { queryWords, rank } from './docs/search.mjs';
import { sync } from './docs/sync.mjs';

export const USAGE = `usage: docs.mjs outline [<file|folder>] | search <words> [--in <file|folder>] | show <file>#<heading>
       docs.mjs check [--report] [--json] | sync [--dry-run] [--allow-dirty]
       every command takes --root <folder> (default: the current folder) and --limit <n>`;
const LIMITS = { outline: 200, search: 8, show: 300, check: 20 };

const plain = (text) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const done = (lines, code = 0) => ({ code, out: lines.map((line) => `${plain(line)}\n`).join('') });
const fault = (message, code = 2) => ({ code, err: `${plain(message)}\n` });
const limited = (items, limit, what) =>
  items.length <= limit ? items : [...items.slice(0, limit), `[cut: ${items.length - limit} more ${what}; --limit ${items.length} shows all]`];
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The documents at or under `target`, each with its lines and sections; null when the target is outside or missing. */
const load = (root, target) => {
  const rel = insideRoot(root, root, target);
  if (rel === null || !fs.existsSync(path.join(root, rel))) return null;
  const isFile = fs.statSync(path.join(root, rel)).isFile();
  const files = isFile ? [rel] : listFiles(root).files.filter((file) => isDoc(file) && (rel === '' || file.startsWith(`${rel}/`)));
  return files
    .filter((file) => isDoc(file) && insideRoot(root, root, file) !== null)
    .map((file) => {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      const lines = readLines(file, text);
      return { file, lines, sections: sectionsOf(file, lines) };
    });
};

/** A folder's headings within the limit: the deepest levels go first, so that every document still shows. */
const shallow = (rows, limit) => {
  if (rows.length <= limit) return rows.map((row) => row.text);
  const deepest = Math.max(...rows.map((row) => row.level));
  let level = Math.max(1, deepest - 1);
  while (level > 1 && rows.filter((row) => row.level <= level).length > limit) level -= 1;
  const fitting = rows.filter((row) => row.level <= level);
  const shown = fitting.slice(0, limit).map((row) => row.text);
  const which = `those below level ${level}${fitting.length > limit ? ` or past the first ${limit}` : ''}`;
  return [...shown, `[cut: ${rows.length - shown.length} of ${rows.length} headings, ${which}; name a file or folder, or --limit ${rows.length} shows all]`];
};

const outline = (root, [target = '.'], { limit }) => {
  const documents = load(root, target);
  if (!documents) return fault(`no such file or folder inside the project: ${target}`);
  const rows = documents.flatMap(({ file, sections }) =>
    sections.map((s) => ({ level: s.level, text: `${file}:${s.start + 1}  ${s.level ? `${'#'.repeat(s.level)} ${s.title}` : '(text before the first heading)'}  (${count(s.end - s.start, 'line')})` })),
  );
  if (!rows.length) return done([`no headings: searched ${count(documents.length, 'document')} under ${target} (${'.md, .markdown, .mdx, .rst, .txt'}; ignored files skipped)`]);
  const whole = fs.statSync(path.join(root, insideRoot(root, root, target))).isDirectory();
  return done(whole ? shallow(rows, limit) : limited(rows.map((row) => row.text), limit, 'headings'));
};

const search = (root, words, { limit, in: under = '.' }) => {
  const wanted = queryWords(words);
  if (!wanted.length) return fault(USAGE);
  const documents = load(root, under);
  if (!documents) return fault(`no such file or folder inside the project: ${under}`);
  const hits = rank(documents, wanted);
  // A word that is nowhere must be said, or the other words' hits look like an answer to all of them.
  const absent = words.flatMap((part) => part.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => queryWords([word]).some((w) => wanted.includes(w) && !rank(documents, [w]).length));
  if (!hits.length) {
    const sections = documents.reduce((sum, document) => sum + document.sections.length, 0);
    return done([`no section matches "${words.join(' ')}": searched ${count(documents.length, 'document')} (${count(sections, 'section')}) under ${under}; ignored files skipped`]);
  }
  const rows = hits.slice(0, limit).map(({ section, match }) => {
    const trail = section.level ? section.trail.join(' > ') : section.title;
    return `${section.file}:${section.start + 1}  ${trail}  (${count(section.ownEnd - section.start, 'line')})${match ? `\n    ${match}` : ''}`;
  });
  const cut = hits.length > limit ? [`[cut: ${hits.length - limit} more sections match; add a word, or --limit ${hits.length}]`] : [];
  const unmatched = absent.length ? [`no section holds: ${absent.join(', ')}`] : [];
  return done([...unmatched, ...rows.flatMap((row) => row.split('\n')), ...cut]);
};

/** `<file>#<heading>` (anchor or title) or `<file>:<line>`. */
const parseReference = (root, reference) => {
  const hashes = [...reference.matchAll(/#/g)].map((m) => m.index);
  const at = hashes.find((i) => fs.existsSync(path.resolve(root, reference.slice(0, i))));
  if (at !== undefined) return { file: reference.slice(0, at), heading: reference.slice(at + 1) };
  const line = /^(.*):(\d+)$/.exec(reference);
  if (line) return { file: line[1], line: Number(line[2]) };
  return null;
};

const matching = (sections, { heading, line }) => {
  if (line !== undefined) return sections.filter((s) => line > s.start && line <= s.ownEnd);
  const wanted = heading.toLowerCase();
  const attempts = [(s) => s.slug === wanted, (s) => s.title.toLowerCase() === wanted, (s) => s.slug === slugOf(heading), (s) => s.title.toLowerCase().includes(wanted)];
  return attempts.map((test) => sections.filter(test)).find((found) => found.length) ?? [];
};

const show = (root, args, { limit }) => {
  const reference = parseReference(root, args.join(' '));
  if (!reference) return fault(USAGE);
  const documents = load(root, reference.file);
  const document = documents?.length === 1 && documents[0].file === insideRoot(root, root, reference.file) ? documents[0] : null;
  if (!document) return fault(`no such document inside the project: ${reference.file}`);
  const found = matching(document.sections, reference);
  if (found.length !== 1) {
    const listed = (found.length ? found : document.sections).map((s) => `  ${document.file}#${s.slug}  (line ${s.start + 1})`);
    return fault([found.length ? 'several sections match:' : 'no such section; the document has:', ...limited(listed, 20, 'sections')].join('\n'), 1);
  }
  const [section] = found;
  const body = document.lines.slice(section.start, section.end).map((line) => line.raw);
  while (body.length && body.at(-1).trim() === '') body.pop();
  return done([`${document.file}:${section.start + 1}-${section.start + body.length}`, ...limited(body, limit, 'lines')]);
};

const describe = ({ rule, id, line, expected, found, source, fix, partial }) => {
  const what = {
    fact: () => `${id} says "${found}"${partial ? ' as part of a longer value' : ''}, ${source} says "${expected}"`,
    marker: () => `fact marker ${id}`,
    set: () => `${id} is named in no document`,
    'deleted-path': () => `${found} no longer exists`,
    ignore: () => `${id} without a reason`,
  }[rule];
  return `  ${line}  ${rule}: ${what()} (${fix})`;
};

/** Findings under their document, then a count of each kind. */
const grouped = (findings, limit) => {
  const shown = findings.slice(0, limit);
  const rows = shown.flatMap((finding, i) => [...(i && shown[i - 1].file === finding.file ? [] : [finding.file]), describe(finding)]);
  const cut = findings.length > limit ? [`[cut: ${findings.length - limit} more findings; --limit ${findings.length} shows all]`] : [];
  return [...rows, ...cut];
};

const tally = (findings) => {
  const kinds = findings.reduce((map, { rule }) => map.set(rule, (map.get(rule) ?? 0) + 1), new Map());
  const files = new Set(findings.map((finding) => finding.file)).size;
  return `${count(findings.length, 'finding')} in ${count(files, 'file')} (${[...kinds].map(([rule, n]) => `${n} ${rule}`).join(', ')})`;
};

const howToSilence = (findings) => {
  if (!findings.length) return [];
  const paths = findings.some((finding) => finding.rule === 'deleted-path');
  const reader = paths ? "; for paths in the reader's project, <!-- docs-reader-paths: reason --> under the heading" : '';
  return [`to silence one, with a reason: <!-- docs-ignore: reason --> on or above the line${reader}`];
};

/** Says once, after `after` milliseconds, what is being checked, so that a long run does not look hung. */
export const slowNotice = (write, after = 5000, clock = Date.now) => {
  const started = clock();
  let said = false;
  return (what) => {
    if (said || clock() - started <= after) return;
    said = true;
    write(`docs check: still working after ${Math.round(after / 1000)} s, now ${what}\n`);
  };
};

const NOT_COMPARED = [
  'no facts or sets declared: versions, counts and lists were not compared',
  'candidates for facts: version numbers, counts of tools or commands, and lists of settings (declare them in docs.config.json)',
];

const report = (root, _, { limit, report: onlyReport, json }) => {
  const result = check(root, { progress: slowNotice((text) => process.stderr.write(text)) });
  if (!result.ok) return fault(result.error);
  const { findings, ignored, checked } = result.value;
  const code = findings.length && !onlyReport ? 1 : 0;
  if (json) return { code, out: `${JSON.stringify({ schema: 'docs-report/1', findings, ignored, checked })}\n` };
  const scope = `${count(checked.documents, 'document')}, ${count(checked.facts, 'fact')}, ${count(checked.sets, 'set')}${checked.configuration ? '' : ', no docs.config.json'}`;
  const undeclared = checked.facts === 0 && checked.sets === 0;
  const clean = undeclared ? 'no deleted paths found' : 'nothing stale';
  const summary = `${findings.length ? tally(findings) : clean}${ignored ? `, ${ignored} ignored` : ''}; checked ${scope}`;
  return done([...grouped(findings, limit), summary, ...(undeclared ? NOT_COMPARED : []), ...howToSilence(findings)], code);
};

const apply = (root, _, options) => {
  const result = sync(root, { dryRun: options['dry-run'], allowDirty: options['allow-dirty'] });
  if (!result.ok) return fault(result.error);
  const { edits, left } = result.value;
  const verb = options['dry-run'] ? 'would change' : 'changed';
  const rows = edits.map((edit) => `${edit.file}:${edit.line}  ${edit.id}: "${edit.from}" -> "${edit.to}"`);
  const rest = left.length ? [`${count(left.length, 'finding')} that sync does not change; see docs check`] : [];
  return done([...rows, edits.length ? `${verb} ${count(edits.length, 'value')}` : 'no copy to change', ...rest]);
};

const COMMANDS = { outline, search, show, check: report, sync: apply };

export const run = (argv, cwd = process.cwd()) => {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        limit: { type: 'string' },
        in: { type: 'string' },
        report: { type: 'boolean' },
        json: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'allow-dirty': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
  } catch (error) {
    return fault(`${error.message}\n${USAGE}`);
  }
  const [name, ...args] = parsed.positionals;
  if (parsed.values.help) return done([USAGE]);
  if (!Object.hasOwn(COMMANDS, name ?? '')) return fault(USAGE);
  const limit = parsed.values.limit === undefined ? LIMITS[name] : Number(parsed.values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) return fault('--limit takes a whole number above 0');
  const root = path.resolve(cwd, parsed.values.root ?? '.');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return fault(`no such folder: ${toPosix(parsed.values.root ?? '.')}`);
  try {
    return COMMANDS[name](root, args, { ...parsed.values, limit });
  } catch (error) {
    // Exit 1 means stale; an error is never that.
    return fault(error.message);
  }
};

if (isMain(import.meta.url)) {
  const { code, out = '', err = '' } = run(process.argv.slice(2));
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = code;
}
