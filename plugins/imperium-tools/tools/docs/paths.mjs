// Files and folders that the documents name and Git history shows were deleted or renamed. A path that never existed is
// not a finding, so placeholders, examples and files made at run time stay silent.
import fs from 'node:fs';
import path from 'node:path';
import { err, ok } from '../plan/result.mjs';
import { toPosix } from './files.mjs';
import { gitWith } from './git.mjs';
import { codeSpans } from './parse.mjs';

const LINK = /\]\(\s*<?([^)\s>]+)/g;
const REFERENCE = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)/;
const BARE = /(?<![\w/.-])(?:\.{1,2}\/)?(?:[\w.-]+\/)+[\w.-]*\.[A-Za-z0-9]{1,8}(?![\w/-])/g;
const NOT_A_PATH = /[<>{}*$%|"'=\\\s,;()[\]]|\.\.\.|^[a-z][a-z0-9+.-]*:|^[/~@-]|^#/i;

const cleaned = (written) => written.replace(/[#?].*$/, '').replace(/(?::\d+(?::\d+)?)+$/, '').replace(/[.,:]+$/, '');
const looksLikePath = (value) => !NOT_A_PATH.test(value) && (value.includes('/') || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value));

/** What one line of prose names: whole inline code spans, link targets and words with folders and an extension. */
export const namedPaths = (visible) => {
  const spans = codeSpans(visible);
  let prose = visible;
  for (const span of spans) prose = prose.slice(0, span.start) + ' '.repeat(span.end - span.start) + prose.slice(span.end);
  const reference = REFERENCE.exec(prose);
  const targets = [...[...prose.matchAll(LINK)].map((m) => m[1]), ...(reference ? [reference[1]] : [])];
  const rest = prose.replace(LINK, '](').replace(REFERENCE, '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  const written = [
    ...targets.map((value) => ({ value: cleaned(value).replace(/^\//, ''), link: true })),
    ...spans.map((span) => ({ value: cleaned(span.text.trim()), link: false })),
    ...[...rest.matchAll(BARE)].map((m) => ({ value: cleaned(m[0]), link: false })),
  ];
  return written.filter(({ value }) => looksLikePath(value));
};

/** The places a written path can mean: a link is relative to its document, other mentions may also start at the root. */
const readings = (doc, { value, link }) => {
  const from = path.posix.dirname(doc);
  const all = [path.posix.join(from, value), ...(link ? [] : [path.posix.normalize(value)])];
  return [...new Set(all.map((p) => p.replace(/\/$/, '')))].filter((p) => p !== '.' && p !== '..' && !p.startsWith('../'));
};

/**
 * What exists now, built once per check: every run of names inside a file's path, and each folder's entries read at most
 * once, with exact spelling so that Windows and macOS answer as Linux does.
 */
export const presence = (root, files) => {
  const tails = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let start = 0; start < parts.length; start += 1) {
      for (let end = start + 1; end <= parts.length; end += 1) tails.add(parts.slice(start, end).join('/'));
    }
  }
  const folders = new Map();
  const entries = (folder) => {
    if (!folders.has(folder)) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(root, folder));
      } catch {
        // Not a folder, so nothing is in it.
      }
      folders.set(folder, new Set(names));
    }
    return folders.get(folder);
  };
  const exists = (rel) => rel.split('/').filter(Boolean).every((name, i, parts) => entries(parts.slice(0, i).join('/')).has(name));
  return { exists, endsOne: (tail) => tails.has(tail) };
};

/** A link, and a path written from the document itself (`./`, `../`), name this project's file and no other. */
export const isExact = ({ value, link }) => link || /^\.\.?\//.test(value);

/** Whether the path is absent now. A plain mention may be the end of a longer path, which also counts as present. */
export const isAbsent = (present, doc, named) => {
  const all = readings(doc, named);
  if (!all.length || all.some(present.exists)) return null;
  const tail = toPosix(named.value).replace(/^(?:\.\.?\/)+/, '').replace(/\/$/, '');
  return !isExact(named) && present.endsOne(tail) ? null : all;
};

const history = (root) => {
  const log = gitWith(root, {}, '-c', 'core.quotePath=false', 'log', '--diff-filter=DR', '--name-status', '-M', '--relative', '--format=%x01%h');
  if (!log.ok) return log;
  const gone = new Map();
  let commit = '';
  for (const line of log.value.split('\n')) {
    if (line.startsWith('\x01')) commit = line.slice(1);
    const [status, old, now] = line.split('\t');
    if (!old) continue;
    const parts = old.split('/');
    // The newest commit comes first, so the first record of a path is the one to report.
    parts.forEach((_, i) => {
      const at = parts.slice(0, i + 1).join('/');
      if (!gone.has(at)) gone.set(at, { commit, now: i === parts.length - 1 && status.startsWith('R') ? now : null });
    });
  }
  return ok(gone);
};

/**
 * Of the absent mentions `[{ readings, ... }]`, those that history shows were removed. An ignored path is made at run
 * time and is left out. Without full history the question cannot be answered, and that is an error, not a pass.
 */
export const deletedAmong = (root, mentions) => {
  if (!mentions.length) return ok([]);
  const shallow = gitWith(root, {}, 'rev-parse', '--is-shallow-repository');
  if (!shallow.ok) return err('deleted paths need Git history, and this folder is not a Git repository');
  if (shallow.value.trim() === 'true') return err('deleted paths need full history, and this clone is shallow (git fetch --unshallow)');
  const gone = history(root);
  if (!gone.ok) return err(`deleted paths: ${gone.error}`);
  const removed = mentions.flatMap((mention) => {
    const found = mention.readings.find((p) => gone.value.has(p));
    return found ? [{ ...mention, path: found, ...gone.value.get(found) }] : [];
  });
  if (!removed.length) return ok([]);
  const ignored = gitWith(root, { input: removed.map((m) => `${m.path}\0`).join('') }, 'check-ignore', '-z', '--stdin');
  const runtime = new Set(ignored.ok ? ignored.value.split('\0') : []);
  return ok(removed.filter((mention) => !runtime.has(mention.path)));
};
