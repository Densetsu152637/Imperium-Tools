// The first of two layers. Safety does not rest on the rewrite: only a line that is already exactly one call is
// accepted, and normalising changes text inside plain quotes only. The new line is built from the parsed parts.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { direct, FORMULAS, mark, Usage } from './main.mjs';
import { normalise, Refused } from './normalise.mjs';
import { inside, toolFolder } from './programs.mjs';

const OWN = fileURLToPath(new URL('../../cas.mjs', import.meta.url));
const NAMES = [...Object.keys(FORMULAS), 'run', 'functions', 'setup', 'status', 'remove'];
const CALL = new RegExp(`(?<![\\w.-])cas\\.mjs["']?\\s+["']?(?:${NAMES.join('|')})\\b`, 'i');
// PowerShell reads these as quotes.
const TYPOGRAPHIC = /[\u2018-\u201e]/;
const QUOTES = /['"\u2018-\u201e]/;
const PLAIN = /^[A-Za-z0-9_./:\\-]+/;
// Inside double quotes neither shell acts on anything else than these.
const DOUBLE = /^"([^"$`\r\n]*[^"$`\r\n\\])"/;
const FLAGS = ['json', 'latex', 'gaussian', 'yes'];

class Deny extends Error {}

const shown = (character) => (/^[!-~]$/.test(character) ? `\`${character}\`` : `the character U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
const HOW = 'write only the formula in single quotes, or use `run --file`';

/** The words of a line: plain, `'single'` or `"double"`, with nothing but spaces between them. */
function words(line) {
  const found = [];
  let rest = line.replace(/[\r\n]+$/, '');
  if (TYPOGRAPHIC.test(rest)) throw new Deny("use the plain quote ' around the formula; typographic quotes are not allowed");
  rest = rest.replace(/^ +/, '');
  if (rest.startsWith('& ')) {
    found.push({ text: '&', quote: '' });
    rest = rest.slice(2).replace(/^ +/, '');
  }
  while (rest) {
    let match;
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end < 0) throw new Deny(`a quote is not closed; ${HOW}`);
      found.push({ text: rest.slice(1, end), quote: "'" });
      rest = rest.slice(end + 1);
    } else if ((match = DOUBLE.exec(rest))) {
      found.push({ text: match[1], quote: '"' });
      rest = rest.slice(match[0].length);
    } else if ((match = PLAIN.exec(rest))) {
      found.push({ text: match[0], quote: '' });
      rest = rest.slice(match[0].length);
    } else {
      throw new Deny(`${shown([...rest][0])} is not allowed here; ${HOW}`);
    }
    if (rest && !rest.startsWith(' ')) throw new Deny(`${shown([...rest][0])} is not allowed after a word; ${HOW}`);
    rest = rest.replace(/^ +/, '');
  }
  return found;
}

function samePath(given, platform) {
  // Git Bash writes `C:\x` as `/c/x`.
  const local = platform === 'win32' ? given.replace(/^\/([A-Za-z])\//, '$1:/') : given;
  if (!isAbsolute(local)) return false;
  // Links are followed: macOS reaches its temporary folder by one.
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const plain = (path) => (platform === 'win32' ? real(path).toLowerCase() : real(path));
  return plain(local) === plain(OWN);
}

/** The options after the function name: formulas, and `--name value` pairs. */
function parts(rest) {
  const formulas = [];
  const values = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const { text, quote } = rest[index];
    if (quote !== "'" && text.startsWith('--')) {
      const name = text.slice(2);
      if (values.has(name)) throw new Deny(`--${/^[a-z]+$/.test(name) ? name : 'option'} is given twice`);
      if (FLAGS.includes(name)) values.set(name, true);
      else if (index + 1 < rest.length) values.set(name, rest[(index += 1)]);
      else throw new Deny('an option has no value');
    } else formulas.push(rest[index]);
  }
  return { formulas, values };
}

const only = (values, names) => [...values.keys()].every((name) => names.includes(name));

/** The calls that are not a direct one: they pass unchanged when they are the whole line. */
function other(name, { formulas, values }) {
  const allowed = { run: ['file', 'outer', 'json', 'latex'], functions: ['json'], setup: ['yes'], remove: [] }[name];
  if (formulas.length || !only(values, allowed)) throw new Deny(`\`${name}\` takes only ${allowed.map((key) => `--${key}`).join(' ') || 'nothing'}, and no second command`);
}

/** `{ line, changed }`: the line in its one accepted form, without the words before the path. */
function rebuild(name, { formulas, values }, given) {
  const changed = new Set();
  const clean = (word) => {
    try {
      const result = normalise(word.text);
      result.changed.forEach((item) => changed.add(item));
      return result.text;
    } catch (error) {
      throw error instanceof Refused ? new Deny(error.message) : error;
    }
  };
  if (formulas.some((word) => word.quote !== "'")) throw new Deny("write each formula in plain single quotes ' '");
  const texts = formulas.map(clean);
  const options = {};
  const flags = [];
  for (const [key, word] of values) {
    if (key === 'check' || key === 'changed') continue;
    if (!/^[a-z]+$/.test(key)) throw new Deny(`an unknown option; ${HOW}`);
    if (word === true) flags.push(key);
    else options[key] = clean(word);
  }
  if (name === 'status') {
    if (texts.length || !only(values, ['json', 'outer', 'check', 'changed'])) throw new Deny('`status` takes only --json');
  }
  // A line the hook wrote before keeps its record of what was changed.
  const kept = given === undefined ? [] : given.split(',');
  const said = changed.size || !kept.length ? [...changed] : kept;
  const { outer, ...signed } = options;
  if (flags.includes('gaussian')) signed.gaussian = 'true';
  const check = mark(name, texts, name === 'status' ? {} : signed, said);
  const argv = [
    ...texts.map((text) => ` ${text}`),
    ...Object.entries(signed).flatMap(([key, text]) => (key === 'gaussian' ? [] : [`--${key}`, ` ${text}`])),
    ...flags.map((key) => `--${key}`),
    ...(outer === undefined ? [] : ['--outer', outer]),
    ...(said.length ? ['--changed', said.join(',')] : []),
    '--check',
    check,
  ];
  if (name !== 'status') {
    try {
      direct(name, argv);
    } catch (error) {
      throw error instanceof Usage ? new Deny(error.message) : error;
    }
  }
  const written = argv.map((word, index) => (/^--[a-z]+$/.test(word) || argv[index - 1] === '--check' || argv[index - 1] === '--outer' ? word : `'${word}'`));
  return written.join(' ');
}

/** Automatic approval: off unless the user wrote it into the tool's settings file by hand. */
function approves(io) {
  const root = toolFolder(io);
  if (!root) return false;
  try {
    return JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).autoApprove === true;
  } catch {
    return false;
  }
}

/** The absolute path of the running node, if it may be named in an approved line. */
function ownNode(io) {
  try {
    if (QUOTES.test(io.execPath) || inside(io.execPath, io.cwd)) return null;
    return realpathSync(io.execPath) && io.execPath;
  } catch {
    return null;
  }
}

/** The decision for one hook input: `null` leaves the command as it is, without a decision. */
export function answer(input, given = {}) {
  const io = { env: process.env, platform: process.platform, execPath: process.execPath, ...given };
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !CALL.test(command)) return null;
  const codex = io.env.PLUGIN_ROOT !== undefined || input.turn_id !== undefined;
  io.cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const deny = (reason) => ({ permissionDecision: 'deny', permissionDecisionReason: reason });
  try {
    const found = words(command);
    const call = found[0]?.text === '&' ? found.slice(1) : found;
    const [runner, path, verb, ...rest] = call;
    const named = runner?.text === 'node' && runner.quote === '' && found[0] === runner;
    const absolute = runner?.quote === "'" && runner.text === io.execPath;
    if (!(named || absolute) || !path || !verb || !NAMES.includes(verb.text) || verb.quote) {
      throw new Deny("the line must be one call: node '<path of this plugin's cas.mjs>' <function> '<formula>', with nothing before or after it");
    }
    if (!samePath(path.text, io.platform)) throw new Deny(`call this plugin's own file by its full path: ${QUOTES.test(OWN) ? 'the cas.mjs of this plugin' : `'${OWN}'`}`);
    const split = parts(rest);
    const name = verb.text;
    if (name !== 'status' && !Object.hasOwn(FORMULAS, name)) {
      other(name, split);
      return null;
    }
    if (QUOTES.test(OWN)) throw new Deny('the plugin folder has a quote in its name, so the direct form is off; use `run --file`');
    const sent = split.values.get('check');
    const record = split.values.get('changed');
    const body = rebuild(name, split, sent === undefined || record === undefined ? undefined : record.text);
    const tail = `'${OWN}' ${name} ${body}`;
    const node = approves(io) ? ownNode(io) : null;
    // PowerShell needs `&` before a quoted program; Codex on Windows runs PowerShell.
    const powershell = input.tool_name === 'PowerShell' || (codex && io.platform === 'win32');
    const line = node ? `${powershell ? '& ' : ''}'${node}' ${tail}` : `node ${tail}`;
    const exact = command.replace(/[\r\n]+$/, '') === line;
    if (sent !== undefined && !body.endsWith(`--check ${sent.text}`)) throw new Deny('the --check mark does not fit the line; write the call without --check and --changed');
    const updatedInput = { ...input.tool_input, command: line };
    if (node) return { permissionDecision: 'allow', updatedInput };
    if (exact) return null;
    return codex ? deny(`Send exactly this line: ${line}`) : { updatedInput };
  } catch (error) {
    if (error instanceof Deny) return deny(error.message);
    throw error;
  }
}
