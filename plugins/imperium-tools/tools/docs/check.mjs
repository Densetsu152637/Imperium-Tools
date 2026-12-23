// Compares documents with their declared sources. Writes nothing; `sync` applies the returned edits.
import fs from 'node:fs';
import path from 'node:path';
import { err, ok } from '../plan/result.mjs';
import { lineOf, locate, readConfig } from './config.mjs';
import { byName, globRegExp, insideRoot, isDoc, listFiles, matcher } from './files.mjs';
import { codeSpans, readLines } from './parse.mjs';
import { deletedAmong, isAbsent, namedPaths } from './paths.mjs';

const MARKER = /<!--\s*fact:([\w.-]+)\s*-->(?:((?:(?!<!--)[^])*)<!--\s*\/fact\s*-->)?/gd;
const IGNORE = /<!--\s*docs-ignore\b:?\s*(.*?)\s*-->|^\s*\.\. docs-ignore\b:?\s*(.*?)\s*$/g;
/** A value is written into documents, so it may not break a line, close a marker or hide text. */
const UNSAFE = /[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2066-\u2069]|<!--|-->/;

const outsideSpans = (line, matches) => {
  const spans = codeSpans(line);
  return matches.filter((match) => !spans.some((span) => match.index >= span.start && match.index < span.end));
};

const readDocument = (root, file) => {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  return { file, text, lines: readLines(file, text) };
};

/** The start offset of every line in the text as it is on disk. */
const lineStarts = (text) => {
  const starts = [text.startsWith('\uFEFF') ? 1 : 0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
};

/** Lines silenced by a docs-ignore comment (its own line and the next one with text), and comments without a reason. */
const silencedLines = ({ file, lines }) => {
  const silenced = new Set();
  const problems = [];
  lines.forEach(({ raw, code }, i) => {
    if (code) return;
    for (const match of outsideSpans(raw, [...raw.matchAll(IGNORE)])) {
      if (!(match[1] ?? match[2])) {
        problems.push({ rule: 'ignore', id: 'docs-ignore', file, line: i + 1, fix: 'write the reason: <!-- docs-ignore: reason -->' });
        continue;
      }
      const next = lines.findIndex((line, j) => j > i && line.raw.trim() !== '');
      silenced.add(i + 1).add(next + 1);
    }
  });
  return { silenced, problems };
};

const sources = (root, facts) => {
  const values = new Map();
  for (const [name, fact] of facts) {
    const found = locate(root, fact.source, `facts.${name}.source`);
    if (!found.ok) return found;
    const [{ value, start }] = found.value.matches;
    if (UNSAFE.test(value)) return err(`facts.${name}.source: the value holds a line break, a marker or a hidden character`);
    values.set(name, { value, at: `${found.value.file}:${lineOf(found.value.text, start)}` });
  }
  return ok(values);
};

const markerResults = (document, values) => {
  const { file, text, lines } = document;
  const starts = lineStarts(text);
  return lines.flatMap(({ raw, code }, i) => {
    if (code) return [];
    return outsideSpans(raw, [...raw.matchAll(MARKER)]).flatMap((match) => {
      const [, name, found] = match;
      const at = { id: name, file, line: i + 1 };
      if (found === undefined) return [{ finding: { rule: 'marker', ...at, fix: 'close it with <!-- /fact --> on the same line' } }];
      const source = values.get(name);
      if (!source) return [{ finding: { rule: 'marker', ...at, fix: `no fact of this name in docs.config.json` } }];
      if (found === source.value) return [];
      const [start, end] = match.indices[2].map((column) => starts[i] + column);
      return [{ finding: { rule: 'fact', ...at, expected: source.value, found, source: source.at, fix: 'docs sync' }, edit: { file, line: i + 1, start, end, from: found, to: source.value, id: name } }];
    });
  });
};

const copyResults = (root, facts, values) => {
  const results = [];
  for (const [name, fact] of facts) {
    for (const [i, copy] of (fact.copies ?? []).entries()) {
      const found = locate(root, copy, `facts.${name}.copies[${i}]`);
      if (!found.ok) return found;
      const { file, text, matches: [{ value, start, end }] } = found.value;
      const source = values.get(name);
      if (value === source.value) continue;
      const line = lineOf(text, start);
      const finding = { rule: 'fact', id: name, file, line, expected: source.value, found: value, source: source.at, fix: isDoc(file) ? 'docs sync' : 'edit by hand: sync writes only documents' };
      results.push({ finding, ...(isDoc(file) ? { edit: { file, line, start, end, from: value, to: source.value, id: name } } : {}) });
    }
  }
  return ok(results);
};

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const setResults = (root, sets, documents) => {
  const results = [];
  for (const [name, set] of sets) {
    const found = locate(root, set.source, `sets.${name}.source`, { once: false });
    if (!found.ok) return found;
    const { file, text, matches } = found.value;
    const searched = documents.filter((document) => document.file !== file);
    for (const [member, { start }] of new Map(matches.map((match) => [match.value, match]))) {
      const whole = new RegExp(`(?<![\\w-]|\\w\\.)${escaped(member)}(?![\\w-]|\\.\\w)`);
      if (searched.some((document) => whole.test(document.text))) continue;
      results.push({ finding: { rule: 'set', id: member, file, line: lineOf(text, start), fix: `name it in the documents (set ${name})` } });
    }
  }
  return ok(results);
};

const pathResults = (root, files, documents) => {
  const mentions = documents.flatMap(({ file, lines }) =>
    lines.flatMap(({ visible }, i) =>
      namedPaths(visible).flatMap((named) => {
        const readings = isAbsent(root, files, file, named);
        return readings ? [{ file, line: i + 1, written: named.value, readings }] : [];
      }),
    ),
  );
  const removed = deletedAmong(root, mentions);
  if (!removed.ok) return removed;
  const results = removed.value.map(({ file, line, written, path: gone, commit, now }) => ({
    finding: { rule: 'deleted-path', id: gone, file, line, found: written, fix: now ? `renamed to ${now} in ${commit}` : `deleted in ${commit}` },
  }));
  // A link and its text may name the same path on one line.
  return ok([...new Map(results.map((r) => [`${r.finding.file}:${r.finding.line}:${r.finding.id}`, r])).values()]);
};

/** `{ findings, edits, ignored, checked }`, or the error that means the check could not be made. */
export const check = (root, { paths = true } = {}) => {
  const config = readConfig(root);
  if (!config.ok) return config;
  const { docs, history, facts, sets, ignore } = config.value;
  const { files } = listFiles(root);
  const chosen = docs ? matcher(docs) : isDoc;
  const isHistory = matcher(history);
  const documents = files
    .filter((file) => chosen(file) && !isHistory(file) && insideRoot(root, root, file) !== null)
    .map((file) => readDocument(root, file));
  const values = sources(root, facts);
  if (!values.ok) return values;
  const stages = [copyResults(root, facts, values.value), setResults(root, sets, documents), paths ? pathResults(root, files, documents) : ok([])];
  const failed = stages.find((stage) => !stage.ok);
  if (failed) return failed;

  const silenced = new Map(documents.map((document) => [document.file, silencedLines(document)]));
  const results = [...documents.flatMap((document) => markerResults(document, values.value)), ...stages.flatMap((stage) => stage.value)];
  const rules = ignore.map((entry) => globRegExp(entry.match));
  const isIgnored = ({ finding }) => silenced.get(finding.file)?.silenced.has(finding.line) || rules.some((rule) => rule.test(finding.id));
  const kept = results.filter((result) => !isIgnored(result));
  const findings = [...[...silenced.values()].flatMap((entry) => entry.problems), ...kept.map((result) => result.finding)];
  findings.sort((a, b) => byName(a.file, b.file) || a.line - b.line);
  const edits = [...new Map(kept.flatMap((result) => (result.edit ? [[`${result.edit.file}:${result.edit.start}`, result.edit]] : []))).values()];
  return ok({
    findings,
    edits,
    ignored: results.length - kept.length,
    checked: { documents: documents.length, facts: facts.length, sets: sets.length, configuration: config.value.found },
  });
};
