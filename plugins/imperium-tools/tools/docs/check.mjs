// Compares documents with their declared sources. Writes nothing; `sync` applies the returned edits.
import fs from 'node:fs';
import path from 'node:path';
import { err, ok } from '../plan/result.mjs';
import { lineOf, locate, readConfig, reader } from './config.mjs';
import { byName, globRegExp, insideRoot, isDoc, listFiles, matcher } from './files.mjs';
import { codeSpans, readLines } from './parse.mjs';
import { deletedAmong, isAbsent, isExact, namedPaths, presence } from './paths.mjs';
import { sectionsOf } from './parse.mjs';
import { isPart } from './values.mjs';

const MARKER = /<!--\s*fact:([\w.-]+)\s*-->(?:((?:(?!<!--)[^])*)<!--\s*\/fact\s*-->)?/gd;
const IGNORE = /<!--\s*docs-ignore(?![\w-]):?\s*(.*?)\s*-->|^\s*\.\. docs-ignore(?![\w-]):?\s*(.*?)\s*$/g;
const READER = /<!--\s*docs-reader-paths(?![\w-]):?\s*(.*?)\s*-->|^\s*\.\. docs-reader-paths(?![\w-]):?\s*(.*?)\s*$/g;
/** Templates are copied into the reader's project, so their unlinked paths are that project's. */
const TEMPLATE = /(?:^|\/)templates\//;
const PARTIAL = 'the pattern or marker covers only part of a value; widen it';
/** A value is written into documents, so it may not break a line, close a marker or hide text. */
const UNSAFE = /[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2066-\u2069]|<!--|-->/;

const outsideSpans = (line, matches) => {
  const spans = codeSpans(line);
  return matches.filter((match) => !spans.some((span) => match.index >= span.start && match.index < span.end));
};

const readDocument = (read, file) => {
  const text = read(file);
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
  const reader = new Set();
  const problems = [];
  const reasoned = (pattern, name, use) =>
    lines.forEach(({ raw, code }, i) => {
      if (code) return;
      for (const match of outsideSpans(raw, [...raw.matchAll(pattern)])) {
        if (match[1] ?? match[2]) use(i);
        else problems.push({ rule: 'ignore', id: name, file, line: i + 1, fix: `write the reason: <!-- ${name}: reason -->` });
      }
    });
  reasoned(IGNORE, 'docs-ignore', (i) => {
    const next = lines.findIndex((line, j) => j > i && line.raw.trim() !== '');
    silenced.add(i + 1).add(next + 1);
  });
  // Under a heading the marker covers that section with its subsections; before the first heading, the whole document.
  reasoned(READER, 'docs-reader-paths', (i) => {
    const section = sectionsOf(file, lines).findLast((s) => s.level > 0 && s.start <= i && i < s.ownEnd);
    for (let line = section?.start ?? 0; line < (section?.end ?? lines.length); line += 1) reader.add(line + 1);
  });
  return { silenced, reader, problems };
};

const sources = (root, read, facts) => {
  const values = new Map();
  for (const [name, fact] of facts) {
    const found = locate(root, read, fact.source, `facts.${name}.source`, { source: true });
    if (!found.ok) return found;
    const [{ value, start }] = found.value.matches;
    if (UNSAFE.test(value)) return err(`facts.${name}.source: the value holds a line break, a marker or a hidden character`);
    values.set(name, { value, at: `${found.value.file}:${lineOf(found.value.text, start)}` });
  }
  return ok(values);
};

/** One place that holds a copy of a fact: a finding when it differs or is only part of a value, and an edit when provable. */
const copyAt = ({ name, source, file, line, found, part, start, end, writable, owner }) => {
  const span = { file, start, end, line, owner };
  if (found === source.value && !part) return { span };
  const finding = { rule: 'fact', id: name, file, line, expected: source.value, found, source: source.at };
  if (part) return { span, finding: { ...finding, partial: true, fix: PARTIAL } };
  if (!writable) return { span, finding: { ...finding, fix: 'edit by hand: sync writes only documents' } };
  return { span, finding: { ...finding, fix: 'docs sync' }, edit: { file, line, start, end, from: found, to: source.value, id: name } };
};

const markerResults = (document, values) => {
  const { file, text, lines } = document;
  const starts = lineStarts(text);
  return lines.flatMap(({ raw, code }, i) => {
    if (code) return [];
    return outsideSpans(raw, [...raw.matchAll(MARKER)]).map((match) => {
      const [whole, name, found] = match;
      const at = { id: name, file, line: i + 1 };
      if (found === undefined) return { finding: { rule: 'marker', ...at, fix: 'close it with <!-- /fact --> on the same line' } };
      const source = values.get(name);
      if (!source) return { finding: { rule: 'marker', ...at, fix: 'no fact of this name in docs.config.json' } };
      const [start, end] = match.indices[2].map((column) => starts[i] + column);
      // The value and what touches the marker from outside must together be one value.
      const [from, to] = match.indices[0];
      const around = raw.slice(0, from) + found + raw.slice(to);
      const part = found !== '' && isPart(around, from, from + found.length);
      const region = { start: starts[i] + from, end: starts[i] + from + whole.length };
      const result = copyAt({ name, source, file, line: i + 1, found, part, start, end, writable: true, owner: `marker ${name}` });
      return { ...result, span: { ...result.span, ...region } };
    });
  });
};

const copyResults = (root, read, facts, values) => {
  const results = [];
  for (const [name, fact] of facts) {
    for (const [i, copy] of (fact.copies ?? []).entries()) {
      const found = locate(root, read, copy, `facts.${name}.copies[${i}]`);
      if (!found.ok) return found;
      const { file, text, matches: [{ value, start, end }] } = found.value;
      const line = lineOf(text, start);
      results.push(copyAt({ name, source: values.get(name), file, line, found: value, part: isPart(text, start, end), start, end, writable: isDoc(file), owner: `copy of ${name}` }));
    }
  }
  return ok(results);
};

/** Two places that claim the same characters would be written over each other. */
const overlap = (spans) => {
  const sorted = [...spans].sort((a, b) => byName(a.file, b.file) || a.start - b.start || a.end - b.end);
  let last = null;
  for (const span of sorted) {
    const same = last && last.file === span.file && last.start === span.start && last.end === span.end && last.owner === span.owner;
    if (last && !same && last.file === span.file && span.start < last.end) return `${span.file}:${span.line}: ${last.owner} and ${span.owner} overlap`;
    if (!last || last.file !== span.file || span.end > last.end) last = span;
  }
  return null;
};

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const setResults = (root, read, sets, documents) => {
  const results = [];
  for (const [name, set] of sets) {
    const found = locate(root, read, set.source, `sets.${name}.source`, { once: false, source: true });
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

const pathResults = (root, files, documents, progress) => {
  const present = presence(root, files);
  const mentions = documents.flatMap(({ file, lines }, n) => {
    progress(`paths named in document ${n + 1} of ${documents.length}`);
    return lines.flatMap(({ visible }, i) =>
      namedPaths(visible).flatMap((named) => {
        const readings = isAbsent(present, file, named);
        return readings ? [{ file, line: i + 1, written: named.value, readings, own: isExact(named) }] : [];
      }),
    );
  });
  progress(`Git history for ${mentions.length} paths that are absent`);
  const removed = deletedAmong(root, mentions);
  if (!removed.ok) return removed;
  const results = removed.value.map(({ file, line, written, own, path: gone, commit, now }) => ({
    own,
    finding: { rule: 'deleted-path', id: gone, file, line, found: written, fix: now ? `renamed to ${now} in ${commit}` : `deleted in ${commit}` },
  }));
  // A line may name one path twice; a link or a path written from the document decides.
  const single = new Map();
  for (const result of results) {
    const key = `${result.finding.file}:${result.finding.line}:${result.finding.id}`;
    if (result.own || !single.has(key)) single.set(key, result);
  }
  return ok([...single.values()]);
};

/**
 * `{ findings, edits, ignored, checked }`, or the error that means the check could not be made. `read` stands in for the
 * disk, so that a sync can check its result before it writes it.
 */
export const check = (root, { paths = true, read = reader(root), progress = () => {} } = {}) => {
  const config = readConfig(root);
  if (!config.ok) return config;
  const { docs, history, facts, sets, ignore } = config.value;
  progress('the list of files');
  const { files } = listFiles(root);
  const chosen = docs ? matcher(docs) : isDoc;
  const isHistory = matcher(history);
  const documents = files
    .filter((file) => chosen(file) && !isHistory(file) && insideRoot(root, root, file) !== null)
    .map((file) => readDocument(read, file));
  const values = sources(root, read, facts);
  if (!values.ok) return values;
  const copies = copyResults(root, read, facts, values.value);
  if (!copies.ok) return copies;
  const places = [...documents.flatMap((document) => markerResults(document, values.value)), ...copies.value];
  const clash = overlap(places.flatMap((place) => (place.span ? [place.span] : [])));
  if (clash) return err(clash);
  const stages = [setResults(root, read, sets, documents), paths ? pathResults(root, files, documents, progress) : ok([])];
  const failed = stages.find((stage) => !stage.ok);
  if (failed) return failed;

  const silenced = new Map(documents.map((document) => [document.file, silencedLines(document)]));
  const results = [...places, ...stages.flatMap((stage) => stage.value)].filter((result) => result.finding);
  const rules = ignore.map((entry) => globRegExp(entry.match));
  const isIgnored = ({ finding, own }) => {
    const document = silenced.get(finding.file);
    const readers = finding.rule === 'deleted-path' && !own && (document?.reader.has(finding.line) || TEMPLATE.test(finding.file));
    return readers || document?.silenced.has(finding.line) || rules.some((rule) => rule.test(finding.id));
  };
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
