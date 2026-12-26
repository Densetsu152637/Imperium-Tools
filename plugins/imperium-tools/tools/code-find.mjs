#!/usr/bin/env node
// Structural code search: definitions, callers, implementations, outlines and importers. See --help.
// It wraps the ast-grep program, which you install yourself. It only reads, and nothing leaves the machine.
import { realpathSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { isMain } from './plan/is-main.mjs';
import { EngineError, ENV_NAME, INSTALL_HINT, locate, openEngine, spawnEngine, TESTED } from './code-find/engine.mjs';
import { languageOf, select, SUPPORTED, unsupported } from './code-find/languages.mjs';
import { insideCanonicalRoot, pathSlashes, repositoryPath } from './code-find/repository-path.mjs';
import * as queries from './code-find/queries.mjs';

export const SCHEMA = 'imperium-code-find/1';
export const EXIT = { answered: 0, nothing: 1, usage: 2, partial: 3, engine: 4 };
const COMMANDS = { def: 'definitions', callers: 'callers', impls: 'implementations', outline: 'outline', importers: 'importers' };
const NAME = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

const HELP = `Usage: code-find.mjs <command> <what> [options]

  def <name>          where the name is defined
  callers <name>      calls and other uses, grouped by the function they are in
  impls <name>        types that implement or extend it
  outline <path>      what a file or folder declares
  importers <what>    who imports a name, a file or a folder

  --root <folder>     the repository to search (default: the current folder)
  --in <path>         return matches from this part of the root
  --lang <language>   ${SUPPORTED}
  --match <regex>     outline: only names that match
  --limit <n>         lines shown (default 60, 0 for all)
  --offset <n>        lines to skip
  --json              the same facts as JSON
  --time-limit <s>    seconds for the whole query (default 30)
  --ast-grep <file>   the ast-grep program (else ${ENV_NAME}, else PATH)

Rust file import resolution can read related module declarations outside --in.
Exit codes: 0 answered, 1 nothing found, 2 wrong use, 3 partial answer (detected syntax error, time limit or ast-grep failure), 4 ast-grep missing or unusable.`;

class UsageError extends Error {}

const VALUED = new Set(['root', 'in', 'lang', 'match', 'limit', 'offset', 'time-limit', 'ast-grep']);

const parse = (argv) => {
  const options = {};
  const words = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-')) words.push(arg);
    else if (arg === '--json' || arg === '--help' || arg === '-h') options[arg === '-h' ? 'help' : arg.slice(2)] = true;
    else if (arg.startsWith('--') && VALUED.has(arg.slice(2))) {
      index += 1;
      if (argv[index] === undefined) throw new UsageError(`${arg} needs a value.`);
      options[arg.slice(2)] = argv[index];
    } else throw new UsageError(`Unknown option ${arg}.`);
  }
  return { options, words };
};

const count = (value, fallback, label) => {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new UsageError(`${label} needs a whole number.`);
  return Number(value);
};

/** `value` as a path below the real root, with `/`; anything that leads outside is refused. */
const within = (root, value, label) => {
  let real;
  try {
    real = realpathSync.native(resolve(root, value));
  } catch {
    throw new UsageError(`${label}: no such file or folder under the root.`);
  }
  if (!insideCanonicalRoot(root, real)) throw new UsageError(`${label} leads outside the root.`);
  const path = pathSlashes(relative(root, real)) || '.';
  if (resolve(root, path) !== real) throw new UsageError(`${label} leads outside the root.`);
  return path;
};

// Text from the repository is data: control and direction characters are shown, not obeyed.
const safe = (text) =>
  text.replaceAll('\t', ' ').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const cut = (text) => (text.length > 160 ? `${text.slice(0, 159)}…` : text);

/** One line of text per result. An outline names each file once, above its lines. */
const lineOf = (result, command, previous) => {
  const signature = safe(cut(result.signature ?? ''));
  if (command === 'outline') {
    const head = previous?.path === result.path ? '' : `${safe(result.path)}\n`;
    return `${head}${'  '.repeat(result.depth + 1)}${result.line}: ${signature}`;
  }
  if (command === 'callers' && result.kind !== 'def') {
    return `${safe(result.path)}:${result.lines.join(',')} ${result.kind}${result.in ? ` in ${safe(result.in)}` : ''}`;
  }
  return `${safe(result.path)}:${result.line}${command === 'callers' ? ' [def]' : ''} ${signature}`;
};

const answer = (argv, { env, cwd, exec }) => {
  const { options, words } = parse(argv);
  if (options.help || words[0] === 'help') return { code: EXIT.answered, out: HELP };
  const [command, what, ...extra] = words;
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new UsageError(command ? `Unknown command ${command}.` : 'Which command?');
  if (what === undefined || extra.length) throw new UsageError(`${command} takes exactly one argument.`);
  const languages = select(options.lang);
  if (!languages.length) throw new UsageError(`Unsupported language: ${options.lang}. This tool reads ${SUPPORTED}; use a text search for the rest.`);
  const limit = count(options.limit, 60, '--limit');
  const offset = count(options.offset, 0, '--offset');
  const seconds = count(options['time-limit'], 30, '--time-limit');

  let root;
  try {
    root = realpathSync.native(resolve(cwd, options.root ?? '.'));
  } catch {
    throw new UsageError('--root: no such folder.');
  }
  if (!statSync(root).isDirectory()) throw new UsageError('--root must be a folder.');
  const scope = options.in === undefined ? '.' : within(root, options.in, '--in');

  let paths = [scope];
  let target = what;
  let match;
  if (command === 'outline') {
    const path = within(root, what, 'outline');
    if (statSync(resolve(root, path)).isFile() && !languageOf(path)) {
      throw new UsageError(`Unsupported language: ${safe(path)}. This tool reads ${SUPPORTED}.`);
    }
    paths = [path];
    try {
      match = options.match === undefined ? undefined : new RegExp(options.match);
    } catch {
      throw new UsageError('--match is not a regular expression.');
    }
  } else if (command === 'importers' && (
    /[\\/]/.test(what) || (what.includes('.') && [false, true].some((folder) => repositoryPath(root, '.', what, folder) !== null))
  )) {
    const path = within(root, what, 'importers');
    const folder = statSync(resolve(root, path)).isDirectory();
    if (!folder && !languageOf(path)) throw new UsageError(`Unsupported language: ${safe(path)}. This tool reads ${SUPPORTED}.`);
    target = { path, folder };
  } else if (!NAME.test(what)) {
    throw new UsageError(`${command} needs one plain name (letters, digits, _ or $), such as open or Store.`);
  }

  const program = locate({ option: options['ast-grep'], env, cwd });
  const engine = openEngine({ program, root, seconds, exec });
  const run = {
    def: () => queries.definitions(engine, target, languages, paths, root),
    callers: () => queries.callers(engine, target, languages, paths),
    impls: () => queries.implementations(engine, target, languages, paths),
    importers: () => queries.importers(engine, target, languages, paths, root),
    outline: () => queries.outline(engine, paths, match),
  };
  const { results, notes, metadataGaps = [] } = run[command]();
  const inScopeGaps = engine.state.failed || engine.state.timedOut ? [] : queries.parseGaps(engine, languages, paths);
  const gaps = [...new Set([...metadataGaps, ...inScopeGaps])].sort();
  for (const path of gaps) notes.push(`PARTIAL: ast-grep found a parse error in ${path}; results may be missing.`);

  const { version, timedOut, failed } = engine.state;
  if (version && !TESTED.includes(version)) notes.push(`ast-grep ${version} is not tested with this tool (tested: ${TESTED.join(', ')}).`);
  const skipped = unsupported(root, resolve(root, command === 'outline' ? paths[0] : scope));
  if (skipped.length) notes.push(`NOT SEARCHED (language not supported): ${skipped.map(([extension, n]) => `${extension} ${n} files`).join(', ')}.`);
  if (timedOut) notes.unshift(`PARTIAL: the time limit of ${seconds} s was reached; results are missing.`);
  if (failed) notes.unshift(`PARTIAL: ast-grep ended with ${failed}; results may be missing.`);
  const partial = timedOut || failed !== null || gaps.length > 0;

  const shown = results.slice(offset, limit ? offset + limit : undefined);
  const shortened = offset + shown.length < results.length;
  const code = partial ? EXIT.partial : results.length ? EXIT.answered : EXIT.nothing;
  const where = command === 'outline' ? paths[0] : scope;
  const read = [...new Set(languages.map(({ name: language }) => (language === 'Tsx' ? 'TypeScript' : language)))];
  if (options.json) {
    const out = JSON.stringify({
      schema: SCHEMA, command, query: what, searched: { folder: where, languages: read }, heuristic: true,
      engine: { version }, total: results.length, offset, shortened, partial, results: shown, notes,
    });
    return { code, out };
  }
  const lines = [`${command} ${safe(what)} | heuristic | ${results.length} ${results.length === 1 ? 'result' : 'results'}`];
  if (!results.length) {
    lines.push(`nothing found. Searched ${read.join(', ')} files under ${safe(where)}, skipping ignored ones.`);
    lines.push('Dynamic uses, reflection, macro output and generated code are not seen; a text search may still find them.');
  } else if (!shown.length) lines.push(`no results after --offset ${offset}.`);
  shown.forEach((result, index) => lines.push(lineOf(result, command, shown[index - 1])));
  if (shortened) lines.push(`SHORTENED: results ${offset + 1}-${offset + shown.length} of ${results.length}; next: --offset ${offset + shown.length}`);
  lines.push(...notes.map(safe));
  return { code, out: lines.join('\n') };
};

/** `{code, out, error}` for one command line; the callers of this module and the tests pass their own surroundings. */
export const main = (argv, { env = process.env, cwd = process.cwd(), exec = spawnEngine } = {}) => {
  try {
    return { ...answer(argv, { env, cwd, exec }), error: '' };
  } catch (error) {
    if (error instanceof UsageError) return { code: EXIT.usage, out: '', error: `${safe(error.message)}\nRun with --help.` };
    if (error instanceof EngineError) return { code: EXIT.engine, out: '', error: `${safe(error.message)}\n${INSTALL_HINT}` };
    throw error;
  }
};

if (isMain(import.meta.url)) {
  const { code, out, error } = main(process.argv.slice(2));
  if (out) process.stdout.write(`${out}\n`);
  if (error) process.stderr.write(`${error}\n`);
  process.exitCode = code;
}
