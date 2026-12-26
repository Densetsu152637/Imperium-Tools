// The Node entry: it turns a direct call or a request file into one request and hands it to Python through a pipe.
// No expression and no path is ever an argument of a process it starts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECT_EXAMPLES, exampleCall, MATRIX_OPERATIONS } from './direct-examples.mjs';
import { CHANGES, MAX_LENGTH, normalise, Refused } from './normalise.mjs';
import { pythonEnv } from './programs.mjs';
import { ready, remove, setup } from './setup.mjs';

export const MAX_BYTES = 1024 * 1024;
const MAX_OUTPUT = 24 * 1024;
const STDIN_SECONDS = 10;

/** The arguments each function takes as quoted formulas, in order. */
export const FORMULAS = {
  simplify: ['expression'],
  expand: ['expression'],
  factor: ['expression'],
  solve: ['equations'],
  differentiate: ['expression'],
  integrate: ['expression'],
  limit: ['expression'],
  series: ['expression'],
  matrix: ['matrix', 'rhs'],
  evaluate: ['expression'],
  equal: ['left', 'right'],
};
const VALUES = ['variable', 'variables', 'domain', 'lower', 'upper', 'to', 'direction', 'order', 'at', 'digits', 'operation'];
const SET = /^[A-Za-z0-9 _+\-*/^()[\],.=!]*$/;
const USAGE = "usage: cas.mjs <function> '<expression>' [options] --check <mark> | run [--file <request.json>] | functions | setup [--yes] | status | remove";

export class Usage extends Error {}

/** The mark the hook puts on a line it rebuilt: it shows that the text arrived whole. It is not a secret. */
export const mark = (name, formulas, options, changed) =>
  createHash('sha256')
    .update(JSON.stringify([name, formulas.map((text) => text.trim()), Object.keys(options).sort().map((key) => [key, options[key].trim()]), changed]))
    .digest('hex')
    .slice(0, 12);

/** `--name value` pairs and flags out of `argv`; anything that does not start with `--` is positional. */
function split(argv, valued, flags) {
  const found = { positional: [], values: {}, flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (!word.startsWith('--')) {
      found.positional.push(word);
      continue;
    }
    const name = word.slice(2);
    if (Object.hasOwn(found.values, name) || found.flags.has(name)) throw new Usage('an option is given twice');
    if (flags.includes(name)) found.flags.add(name);
    else if (valued.includes(name) && index + 1 < argv.length) found.values[name] = argv[(index += 1)];
    else throw new Usage(USAGE);
  }
  return found;
}

/** The request of a direct call. Every character is checked and the mark recalculated before anything starts. */
export function direct(name, argv) {
  const found = split(argv, [...VALUES, 'check', 'changed', 'outer'], ['json', 'latex', 'gaussian']);
  const { check, changed = '', outer, ...options } = found.values;
  const words = changed ? changed.split(',') : [];
  if (check === undefined) throw new Usage('The direct call arrived without the hook mark. Check `status` for direct-form availability or use `run --file`.');
  const texts = [...found.positional, ...Object.values(options)];
  if (!texts.every((text) => SET.test(text) && text.length <= MAX_LENGTH + 1) || !words.every((word) => CHANGES.includes(word))) {
    throw new Usage('a character is not allowed on the command line; use `run --file`');
  }
  const signed = found.flags.has('gaussian') ? { ...options, gaussian: 'true' } : options;
  if (check !== mark(name, found.positional, signed, words)) throw new Usage('the line did not arrive as the hook wrote it (wrong --check)');
  const slots = FORMULAS[name];
  const formulas = found.positional.map((text) => text.trim());
  const most = name === 'solve' ? 10 : slots.length;
  if (formulas.length < (name === 'equal' ? 2 : 1) || formulas.length > most) throw new Usage(`${name}: wrong number of formulas`);
  const args = name === 'solve' ? { equations: formulas } : Object.fromEntries(formulas.map((text, index) => [slots[index], text]));
  for (const [key, value] of Object.entries(options)) {
    if (Object.hasOwn(args, key)) throw new Usage(`--${key} is given as a formula already`);
    const text = value.trim();
    args[key] = ['order', 'digits'].includes(key) && /^\d+$/.test(text) ? Number(text) : key === 'variables' ? text.split(',').map((part) => part.trim()) : text;
  }
  if (found.flags.has('gaussian')) args.gaussian = true;
  const request = { schema: 'cas-request/1', calculations: [{ id: 'a', function: name, args }] };
  const read = words.length ? new Map([['a', { read: formulas.join(' ; '), changed: words }]]) : new Map();
  return { request: JSON.stringify(request), read, flags: found.flags, outer };
}

/** The bytes of a request file: a normal local file of at most 1 MiB, opened once and checked on the handle. */
export function readRequest(given, platform) {
  const local = (path) => !/^[\\/]{2}/.test(path) && !(platform === 'win32' && /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$) *(\.|:|$)/i.test(basename(path)));
  if (!local(given) || !local(resolve(given))) throw new Usage('the request file must be a local file, not a network path or a device');
  const unfit = new Usage(`the request file must be a normal file of at most ${MAX_BYTES} bytes`);
  let handle;
  try {
    const before = lstatSync(given);
    if (!before.isFile() || before.size > MAX_BYTES) throw unfit;
    handle = openSync(given, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const after = fstatSync(handle);
    if (!after.isFile() || after.size > MAX_BYTES) throw unfit;
    const data = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < data.length; length += read) read = readSync(handle, data, length, data.length - length, null);
    if (length > MAX_BYTES) throw unfit;
    return data.subarray(0, length);
  } catch (error) {
    throw error instanceof Usage ? error : new Usage(`the request file cannot be read (${error.code})`);
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/** Refuses a key written twice in one object, at any depth: `JSON.parse` would silently keep the last one. */
function unrepeated(json) {
  const open = [];
  let string;
  for (const [token] of json.matchAll(/"(?:[^"\\]+|\\.)*"|[{}[\]:,]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '[') open.push(null);
    else if (token === '}' || token === ']') open.pop();
    else if (token === ':') {
      const key = JSON.parse(string);
      if (open.at(-1).has(key)) throw new Usage('the request has a key twice in one object');
      open.at(-1).add(key);
    }
    string = token;
  }
}

/** Every formula of a request, normalised. What is not a formula is left for Python to check. */
export function normalised(bytes) {
  let request;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    request = JSON.parse(text);
  } catch (error) {
    const at = /position (\d+)/.exec(error.message)?.[1];
    throw new Usage(`the request is not valid UTF-8 JSON${at ? ` (at position ${at})` : ''}`);
  }
  unrepeated(text);
  const read = new Map();
  const calculations = Array.isArray(request?.calculations) ? request.calculations : [];
  calculations.forEach((item, index) => {
    const texts = [];
    const changed = new Set();
    const one = (value) => {
      if (Array.isArray(value)) return value.map(one);
      if (typeof value !== 'string') return value;
      const result = normalise(value, { relations: true });
      result.changed.forEach((word) => changed.add(word));
      texts.push(result.text);
      return result.text;
    };
    try {
      for (const key of Object.keys(item?.args ?? {})) item.args[key] = one(item.args[key]);
    } catch (error) {
      throw error instanceof Refused ? new Usage(`calculation ${index + 1}: ${error.message}`) : error;
    }
    if (changed.size) read.set(item.id, { read: texts.join(' ; '), changed: CHANGES.filter((word) => changed.has(word)) });
  });
  return { request: JSON.stringify(request), read };
}

/** Puts `read` and `changed` into the output, without going over the output's limit. */
export function show(output, read, json) {
  if (!read.size || !output) return output;
  const build = (brief) => {
    const of = (entry) => (brief ? { ...entry, read: '(too long to show)' } : entry);
    if (json) {
      const result = JSON.parse(output);
      result.results = result.results.map((item) => (read.has(item.id) ? { ...item, ...of(read.get(item.id)) } : item));
      return `${JSON.stringify(result)}\n`;
    }
    const lines = [...read].map(([id, entry]) => `${id}: read: ${of(entry).read} (changed: ${entry.changed.join(', ')})\n`);
    return lines.join('') + output;
  };
  const full = build(false);
  if (Buffer.byteLength(full) <= MAX_OUTPUT) return full;
  const brief = build(true);
  return Buffer.byteLength(brief) <= MAX_OUTPUT ? brief : cut(output, json);
}

/** With what was changed even the short form is too long: every result is left out whole. */
function cut(output, json) {
  const message = 'with what was changed the output is over 24 KiB; ask for fewer calculations at once';
  if (json) {
    const result = JSON.parse(output);
    result.results = result.results.map(({ id }) => ({ id, ok: false, category: 'cut', message }));
    result.counts = { total: result.results.length, answered: 0, failed: result.results.length };
    return `${JSON.stringify(result)}\n`;
  }
  const total = /complete: \d+ of (\d+), \d+ failed\n$/.exec(output)?.[1];
  return `cut: ${message}\n${total ? `complete: ${total} of ${total}, ${total} failed\n` : ''}`;
}

function fromStdin(stdin) {
  return new Promise((done, fail) => {
    const chunks = [];
    let length = 0;
    const timer = setTimeout(() => (stdin.destroy(), fail(new Usage('standard input did not end in time'))), STDIN_SECONDS * 1000);
    const end = () => (clearTimeout(timer), done(Buffer.concat(chunks)));
    stdin.on('data', (chunk) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length > MAX_BYTES) stdin.destroy(), clearTimeout(timer), fail(new Usage('the request is over 1 MiB'));
    });
    stdin.on('end', end);
    stdin.on('error', () => (clearTimeout(timer), fail(new Usage('standard input cannot be read'))));
  });
}

/** Starts the command of the environment. Its exit status passes through; a killed process is a crash. */
function python(io, argv, input) {
  const found = ready(io);
  if (!found) return { status: 3, stdout: '', stderr: 'not set up: run `cas.mjs setup`\n' };
  const done = io.spawn(found.python, ['-I', '-B', '-m', 'imperium_cas', ...argv], {
    cwd: found.folder,
    // The command ends itself if this process is killed: nothing else could stop it then.
    env: { ...pythonEnv(io), IMPERIUM_CAS_PARENT: String(process.pid) },
    input,
    maxBuffer: 16 * MAX_BYTES,
  });
  return { status: done.status ?? 1, stdout: String(done.stdout ?? ''), stderr: String(done.stderr ?? '') };
}

async function command(io, [name, ...argv]) {
  const passed = (found) => [...['json', 'latex'].filter((flag) => found.flags.has(flag)).map((flag) => `--${flag}`), ...(found.outer ? ['--outer', found.outer] : [])];
  const finish = (result) => (io.err(result.stderr), io.out(result.stdout), result.status);
  if (name === 'setup') return setup(io, split(argv, [], ['yes']).flags.has('yes'));
  if (name === 'remove') return split(argv, [], []), remove(io);
  if (name === 'functions') {
    const found = split(argv, [], ['json']);
    const result = python(io, ['functions', ...passed(found)]);
    if (result.status !== 0 || found.flags.has('json')) return finish(result);
    const examples = Object.keys(DIRECT_EXAMPLES).map((verb) => exampleCall(verb));
    const operations = `Matrix --operation values: ${MATRIX_OPERATIONS.join(', ')}. For solve, pass the right-hand side as a second quoted formula.`;
    return finish({ ...result, stdout: `${result.stdout}\nDirect form examples:\n${examples.join('\n')}\n${operations}\n` });
  }
  if (name === 'status') {
    const found = split(argv, ['check', 'outer'], ['json']);
    const hooked = found.values.check === mark('status', [], {}, []);
    const result = python(io, ['status', ...passed({ ...found, outer: found.values.outer })]);
    if (found.flags.has('json') && result.stdout) result.stdout = `${JSON.stringify({ ...JSON.parse(result.stdout), direct_form: hooked })}\n`;
    else result.stdout += `direct form: ${hooked ? 'yes' : 'no'}\n`;
    return finish(result);
  }
  let call;
  if (name === 'run') {
    const found = split(argv, ['file', 'outer'], ['json', 'latex']);
    if (found.positional.length) throw new Usage(USAGE);
    const bytes = found.values.file === undefined ? await fromStdin(io.stdin) : readRequest(found.values.file, io.platform);
    call = { ...normalised(bytes), flags: found.flags, outer: found.values.outer };
  } else if (Object.hasOwn(FORMULAS, name ?? '')) {
    call = direct(name, argv);
  } else {
    throw new Usage(USAGE);
  }
  const result = python(io, ['run', ...passed(call)], call.request);
  if (result.status === 0 || result.status === 10) {
    const shown = show(result.stdout, call.read, call.flags.has('json'));
    if (shown.includes('with what was changed the output is over')) result.status = 10;
    result.stdout = shown;
  }
  return finish(result);
}

export async function main(argv, given = {}) {
  const io = {
    env: process.env,
    platform: process.platform,
    cwd: process.cwd(),
    source: fileURLToPath(new URL('..', import.meta.url)),
    spawn: spawnSync,
    stdin: process.stdin,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    ...given,
  };
  try {
    return await command(io, argv);
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`${error.message}\n`);
    return 2;
  }
}
