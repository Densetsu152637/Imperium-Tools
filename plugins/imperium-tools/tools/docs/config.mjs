// `docs.config.json` at the project root. Everything in it is data: patterns run with a time limit and every path must
// stay inside the root. Unknown keys are refused, so that a misspelled rule cannot pass silently.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { err, ok } from '../plan/result.mjs';
import { insideRoot } from './files.mjs';
import { isPart, withoutComments } from './values.mjs';

export const CONFIG_FILE = 'docs.config.json';
export const SCHEMA = 'docs/1';
/** Records of the past name removed files and old values, and rightly so. */
export const HISTORY = Object.freeze(['CHANGELOG*.md', 'changelog.d/**']);
const PATTERN_MS = 2000;
const NAME = /^[\w.-]+$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const unknownKeys = (value, keys, where) => Object.keys(value).filter((key) => !keys.includes(key)).map((key) => `${where}: unknown key "${key}"`);

const locatorProblems = (value, where) => {
  if (!isObject(value) || !isText(value.file) || !isText(value.pattern)) return [`${where}: needs "file" and "pattern"`];
  const extra = unknownKeys(value, ['file', 'pattern'], where);
  try {
    // An alternative that always matches shows how many groups the pattern has.
    const groups = new RegExp(`${value.pattern}|`).exec('').length - 1;
    return groups === 1 ? extra : [...extra, `${where}: the pattern needs exactly one group, it has ${groups}`];
  } catch {
    return [...extra, `${where}: the pattern is not a regular expression`];
  }
};

const factProblems = ([name, fact]) => {
  const where = `facts.${name}`;
  if (!NAME.test(name) || !isObject(fact)) return [`${where}: a fact is an object named with letters, digits, ".", "_" or "-"`];
  const copies = fact.copies ?? [];
  return [
    ...unknownKeys(fact, ['source', 'copies'], where),
    ...locatorProblems(fact.source, `${where}.source`),
    ...(Array.isArray(copies) ? copies.flatMap((copy, i) => locatorProblems(copy, `${where}.copies[${i}]`)) : [`${where}.copies: must be a list`]),
  ];
};

const setProblems = ([name, set]) => {
  const where = `sets.${name}`;
  if (!isObject(set)) return [`${where}: a set is an object`];
  return [
    ...unknownKeys(set, ['source', 'rule'], where),
    ...locatorProblems(set.source, `${where}.source`),
    ...(set.rule === 'mentioned' ? [] : [`${where}.rule: the only rule is "mentioned"`]),
  ];
};

const ignoreProblems = (entry, i) => {
  const where = `ignore[${i}]`;
  if (!isObject(entry) || !isText(entry.match)) return [`${where}: needs "match"`];
  return [...unknownKeys(entry, ['match', 'reason'], where), ...(isText(entry.reason) ? [] : [`${where}: needs a "reason"`])];
};

const problemsOf = (config) => {
  if (!isObject(config) || config.schema !== SCHEMA) return [`"schema" must be "${SCHEMA}"`];
  const globs = (key) => (config[key] === undefined || (Array.isArray(config[key]) && config[key].every(isText)) ? [] : [`${key}: must be a list of patterns`]);
  const map = (key, check) => {
    if (config[key] === undefined) return [];
    return isObject(config[key]) ? Object.entries(config[key]).flatMap(check) : [`${key}: must be an object`];
  };
  return [
    ...unknownKeys(config, ['schema', 'docs', 'history', 'facts', 'sets', 'ignore'], 'configuration'),
    ...globs('docs'),
    ...globs('history'),
    ...map('facts', factProblems),
    ...map('sets', setProblems),
    ...(config.ignore === undefined ? [] : Array.isArray(config.ignore) ? config.ignore.flatMap(ignoreProblems) : ['ignore: must be a list']),
  ];
};

/** The configuration with its defaults filled in; without a file, only the deleted-path and marker rules have work. */
export const readConfig = (root) => {
  const file = path.join(root, CONFIG_FILE);
  let config = { schema: SCHEMA };
  const found = fs.existsSync(file);
  if (found) {
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      return err(`${CONFIG_FILE}: ${error.message}`);
    }
  }
  const problems = problemsOf(config);
  if (problems.length) return err(problems.map((problem) => `${CONFIG_FILE}: ${problem}`).join('\n'));
  return ok({
    found,
    docs: config.docs,
    history: [...HISTORY, ...(config.history ?? [])],
    facts: Object.entries(config.facts ?? {}),
    sets: Object.entries(config.sets ?? {}),
    ignore: config.ignore ?? [],
  });
};

/** Every match of a one-group pattern as `{ value, start, end }`, or an error when the pattern runs too long. */
const matchesOf = (text, pattern) => {
  const code = 'Array.from(text.matchAll(new RegExp(pattern, "gmd")), (m) => m.indices[1] && [m[1], ...m.indices[1]]).filter(Boolean)';
  try {
    const found = vm.runInNewContext(code, { text, pattern }, { timeout: PATTERN_MS });
    return ok(Array.from(found, ([value, start, end]) => ({ value, start, end })));
  } catch {
    return err(`the pattern ran longer than ${PATTERN_MS / 1000} seconds or failed`);
  }
};

/** A reader of project files by relative path; `overrides` stands in for files that are about to be written. */
export const reader = (root, overrides = new Map()) => (rel) => overrides.get(rel) ?? fs.readFileSync(path.join(root, rel), 'utf8');

/**
 * Read the file a locator names and match it. `once` refuses a second match. A source is matched without its comments, so
 * that a commented-out line is not the value or a member.
 */
export const locate = (root, read, { file, pattern }, where, { once = true, source = false } = {}) => {
  const rel = insideRoot(root, root, file);
  if (rel === null) return err(`${where}: ${file} is outside the project`);
  let text;
  try {
    text = read(rel);
  } catch {
    return err(`${where}: cannot read ${rel}`);
  }
  const matches = matchesOf(source ? withoutComments(rel, text) : text, pattern);
  if (!matches.ok) return err(`${where}: ${rel}: ${matches.error}`);
  if (!matches.value.length) return err(`${where}: the pattern matches nothing in ${rel}`);
  if (once && matches.value.length > 1) return err(`${where}: the pattern matches ${matches.value.length} times in ${rel}, it must match once`);
  const part = source ? matches.value.find(({ start, end }) => isPart(text, start, end)) : undefined;
  if (part) return err(`${where}: the pattern matches only part of a value at ${rel}:${lineOf(text, part.start)}`);
  return ok({ file: rel, text, matches: matches.value });
};

export const lineOf = (text, offset) => text.slice(0, offset).split('\n').length;
