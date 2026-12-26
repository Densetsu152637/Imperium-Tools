// The first of two layers. Safety does not rest on the rewrite: only a line that is already exactly one call is
// accepted, and normalising changes text inside plain quotes only. A line is rewritten only if every option and
// value is in `OPTIONS`; it is assembled in one place, quoted, and read back before it is used.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { CAS_ENTRY as OWN, exampleCall, MATRIX_OPERATIONS } from './direct-examples.mjs';
import { direct, FORMULAS, mark, Usage } from './main.mjs';
import { CHANGES, normalise, Refused } from './normalise.mjs';
import { inside, toolFolder } from './programs.mjs';


const NAMES = [...Object.keys(FORMULAS), 'run', 'functions', 'setup', 'status', 'remove'];
const CALL = new RegExp(`(?<![\\w.-])cas\\.mjs["']?\\s+["']?(?:${NAMES.join('|')})\\b`, 'i');
// PowerShell reads these as quotes.
const TYPOGRAPHIC = /[\u2018-\u201e]/;
const QUOTES = /['"\u2018-\u201e]/;
const PLAIN = /^[A-Za-z0-9_./:\\-]+/;
// Inside double quotes neither shell acts on anything else than these.
const DOUBLE = /^"([^"$`\r\n]*[^"$`\r\n\\])"/;
// The only text a formula may hold on a rewritten line.
const FORMULA = /^[A-Za-z0-9 _+\-*/^()[\],.=!]*$/;

// What an option may hold: no value (`FLAG`), a formula (`EXPRESSION`), or a value of a fixed shape.
const FLAG = 'flag';
const EXPRESSION = 'expression';
const oneOf = (...allowed) => (text) => allowed.includes(text);
const shape = (pattern) => (text) => pattern.test(text);
const NAME = '[A-Za-z](?:_?[A-Za-z0-9])*';
const VARIABLE = shape(new RegExp(`^${NAME}$`));
const NUMBER = shape(/^\d{1,4}$/);
const OUTER = oneOf('broker', 'seatbelt', 'bwrap');
const MARK = shape(/^[0-9a-f]{12}$/);
const changes = (text) => text.split(',').every((word) => CHANGES.includes(word));
const direct_ = (own = {}) => ({ ...own, json: FLAG, latex: FLAG, outer: OUTER, check: MARK, changed: changes });
const OPERATIONS = oneOf(...MATRIX_OPERATIONS);

/** Every verb and every option the hook knows. What is not here is never rewritten or approved. */
export const OPTIONS = {
  simplify: direct_(),
  expand: direct_(),
  factor: direct_({ gaussian: FLAG }),
  solve: direct_({ variables: shape(new RegExp(`^${NAME}(?: *, *${NAME})*$`)), domain: oneOf('complex', 'real') }),
  differentiate: direct_({ variable: VARIABLE, order: NUMBER }),
  integrate: direct_({ variable: VARIABLE, lower: EXPRESSION, upper: EXPRESSION }),
  limit: direct_({ variable: VARIABLE, to: EXPRESSION, direction: oneOf('+', '-', 'both') }),
  series: direct_({ variable: VARIABLE, at: EXPRESSION, order: NUMBER }),
  matrix: direct_({ operation: OPERATIONS }),
  evaluate: direct_({ digits: NUMBER }),
  equal: direct_(),
  status: { json: FLAG, outer: OUTER, check: MARK },
  // These pass as written; the hook never rewrites or approves them.
  run: { file: EXPRESSION, outer: OUTER, json: FLAG, latex: FLAG },
  functions: { json: FLAG },
  setup: { yes: FLAG },
  remove: {},
};

class Deny extends Error {}

const shown = (character) => (/^[!-~]$/.test(character) ? `\`${character}\`` : `the character U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
const HOW = 'write only the formula in single quotes, or use `run --file`';
const wordLabel = (word) => /^[A-Za-z0-9_.,+-]{1,80}$/.test(word) ? `'${word}'` : 'the supplied word';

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

/** The formulas and option values after the verb, or the first problem with an option. */
function parts(rest, known) {
  const formulas = [];
  const values = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const { text, quote } = rest[index];
    if (quote === "'" || !text.startsWith('--')) {
      formulas.push(rest[index]);
      continue;
    }
    const name = text.slice(2);
    if (!Object.hasOwn(known, name)) return { problem: `does not take the option ${wordLabel(text)}`, extra: index };
    if (values.has(name)) throw new Deny(`--${name} is given twice`);
    const kind = known[name];
    if (kind === FLAG) values.set(name, true);
    else if (index + 1 >= rest.length) return { problem: `needs a value for ${wordLabel(text)}`, missing: true };
    else {
      const value = rest[(index += 1)].text;
      if (kind !== EXPRESSION && !kind(value.trim())) return { problem: `does not accept ${wordLabel(value)} for ${wordLabel(text)}` };
      values.set(name, value);
    }
  }
  return { formulas, values };
}

/** One quoting function for each shell: every value goes through it, however harmless it looks. */
const QUOTE = {
  bash: (value) => `'${value.replaceAll("'", "'\\''")}'`,
  powershell: (value) => `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'`,
};

/** The one place a line is put together. `null` if it does not read back as exactly the intended words. */
function assemble(shell, node, verb, items) {
  const plain = (text) => ({ text, quote: '' });
  const quoted = (text) => ({ text, quote: "'" });
  const intended = [
    ...(node && shell === 'powershell' ? [plain('&')] : []),
    node ? quoted(node) : plain('node'),
    quoted(OWN),
    plain(verb),
    ...items.map((item) => (item.option ? plain(`--${item.option}`) : quoted(item.value))),
  ];
  const line = intended.map((word) => (word.quote ? QUOTE[shell](word.text) : word.text)).join(' ');
  try {
    return JSON.stringify(words(line)) === JSON.stringify(intended) ? line : null;
  } catch (error) {
    if (error instanceof Deny) return null;
    throw error;
  }
}

/** `{ items, check }`: the words after the verb of the one accepted form, built from checked values. */
function rebuild(name, { formulas, values }) {
  const changed = new Set();
  const formula = (text) => {
    let result;
    try {
      result = normalise(text);
    } catch (error) {
      throw error instanceof Refused ? new Deny(error.message) : error;
    }
    if (!FORMULA.test(result.text)) throw new Deny(`a character is not allowed in a formula; ${HOW}`);
    result.changed.forEach((item) => changed.add(item));
    return result.text;
  };
  const unquoted = formulas.find((word) => word.quote !== "'");
  if (unquoted) throw new Deny(`write ${wordLabel(unquoted.text)} in plain single quotes`);
  const texts = formulas.map((word) => formula(word.text));
  const signed = {};
  const flags = [];
  for (const [key, value] of values) {
    if (key === 'check' || key === 'changed' || key === 'outer') continue;
    if (value === true) flags.push(key);
    else signed[key] = OPTIONS[name][key] === EXPRESSION ? formula(value) : value.trim();
  }
  if (name === 'status' && texts.length) throw new Deny('`status` takes only --json');
  if (flags.includes('gaussian')) signed.gaussian = 'true';
  // A line the hook wrote before keeps its record of what was changed.
  const record = values.has('check') && values.has('changed') ? values.get('changed').trim().split(',') : [];
  const said = changed.size || !record.length ? [...changed] : record;
  const check = mark(name, texts, name === 'status' ? {} : signed, said);
  const option = (key) => ({ option: key });
  const value = (text) => ({ value: text });
  const outer = values.get('outer')?.trim();
  const items = [
    // The space in front keeps Git Bash from reading a value as a path.
    ...texts.map((text) => value(` ${text}`)),
    ...Object.entries(signed).flatMap(([key, text]) => (key === 'gaussian' ? [] : [option(key), value(` ${text}`)])),
    ...flags.map(option),
    ...(outer === undefined ? [] : [option('outer'), value(outer)]),
    ...(said.length ? [option('changed'), value(said.join(','))] : []),
    option('check'),
    value(check),
  ];
  if (name !== 'status') {
    try {
      direct(name, items.map((item) => (item.option ? `--${item.option}` : item.value)));
    } catch (error) {
      throw error instanceof Usage ? new Deny(error.message) : error;
    }
  }
  return { items, check };
}

// These are the numeric options in the direct form. Python owns complete request validation.
const NUMERIC_MAX = {
  differentiate: { order: 20 },
  series: { order: 50 },
  evaluate: { digits: 1000 },
};

function correctionProblem(name, { formulas, values }) {
  if (name === 'limit' && !values.get('to')?.trim()) return 'limit also needs --to followed by the point of approach.';
  if (name === 'integrate' && values.has('lower') !== values.has('upper')) return 'A definite integral needs both --lower and --upper.';
  if (name === 'matrix' && !values.has('operation')) return 'matrix also needs --operation to select the calculation.';
  if (name === 'matrix' && values.get('operation')?.trim() === 'solve' && !formulas[1]?.text.trim()) return "Matrix solve also needs a second quoted formula for the right-hand side.";
  for (const [key, maximum] of Object.entries(NUMERIC_MAX[name] ?? {})) {
    if (!values.has(key)) continue;
    const number = Number(values.get(key));
    if (number < 1 || number > maximum) return `--${key} must be between 1 and ${maximum}.`;
  }
  const empty = formulas.findIndex((word) => !word.text.trim());
  if (empty >= 0) return `Formula ${empty + 1} is empty.`;
  const emptyOption = [...values].find(([key, value]) => OPTIONS[name][key] === EXPRESSION && !value.trim());
  if (emptyOption) return `--${emptyOption[0]} needs a formula.`;
  return null;
}

/** Recheck and serialize proposed syntax through the same guards as a normal call. */
function correction(name, split) {
  const problem = correctionProblem(name, split);
  if (problem) return { problem };
  if (QUOTES.test(OWN)) return {};
  try {
    const { items } = rebuild(name, split);
    const markIndex = items.findIndex((item) => item.option === 'changed' || item.option === 'check');
    const unsigned = items.slice(0, markIndex).map((item) => item.option ? item : { value: item.value.trim() });
    return { line: assemble('bash', null, name, unsigned) };
  } catch (error) {
    if (error instanceof Deny) return {};
    throw error;
  }
}

function optionCorrection(name, rest, extra) {
  const following = rest[extra + 1];
  const counts = following && (following.quote === "'" || !following.text.startsWith('--')) ? [1, 2] : [1];
  const candidates = counts.flatMap((count) => {
    try {
      const split = parts(rest.toSpliced(extra, count), OPTIONS[name]);
      return split.problem ? [] : [correction(name, split)];
    } catch (error) {
      if (error instanceof Deny) return [];
      throw error;
    }
  });
  const lines = new Set(candidates.map((candidate) => candidate.line).filter(Boolean));
  if (lines.size === 1) return { line: [...lines][0] };
  return { problem: !lines.size ? candidates.find((candidate) => candidate.problem)?.problem : undefined };
}

function matrixCorrection({ formulas, values }) {
  const first = formulas[0]?.text.trim();
  const wrapped = /^Matrix\s*\(/.test(first ?? '');
  const inner = /^Matrix\s*\(\s*(\[\s*\[[\s\S]*\])\s*\)$/.exec(first ?? '')?.[1];
  const bareIndex = formulas.findIndex((word, index) => index > 0 && word.quote !== "'" && OPERATIONS(word.text));
  if (!wrapped && bareIndex < 0) return null;

  const operation = formulas[bareIndex]?.text;
  const duplicate = operation && values.has('operation');
  const wrapperHint = wrapped ? "'Matrix' is an unsupported wrapper. Write the rows in plain nested brackets." : '';
  const operationHint = duplicate
    ? `Remove the positional '${operation}' and choose a single --operation value.`
    : operation ? `Write '${operation}' as --operation '${operation}'.` : '';
  const reason = [wrapperHint, operationHint].filter(Boolean).join(' ');
  if ((wrapped && (!inner || formulas[0].quote !== "'")) || duplicate) return { reason };

  const rows = wrapped ? formulas.with(0, { text: inner, quote: "'" }) : formulas;
  const repaired = operation
    ? { formulas: rows.toSpliced(bareIndex, 1), values: new Map([...values, ['operation', operation]]) }
    : { formulas: rows, values };
  return { reason, ...correction('matrix', repaired) };
}

function correctionReason(name, reason, { line, problem } = {}) {
  const message = `${name}: ${reason}${problem ? ` ${problem}` : ''}`;
  return line ? `${message}\nSuggested syntax (CAS still checks the inputs):\n${line}` : message;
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
  let calculation;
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
    const name = verb.text;
    if (Object.hasOwn(FORMULAS, name)) calculation = name;
    const split = parts(rest, OPTIONS[name]);
    if (split.problem) {
      if (calculation || split.missing) {
        const corrected = calculation && split.extra !== undefined ? optionCorrection(name, rest, split.extra) : undefined;
        throw new Deny(correctionReason(name, split.problem, corrected));
      }
      return null;
    }
    // Non-calculation commands other than status stay as written and keep the host's usual checks.
    if (name !== 'status' && !calculation) return null;
    if (QUOTES.test(OWN)) throw new Deny('the plugin folder has a quote in its name, so the direct form is off; use `run --file`');
    const matrix = name === 'matrix' ? matrixCorrection(split) : null;
    if (matrix) throw new Deny(correctionReason(name, matrix.reason, matrix));
    const built = rebuild(name, split);
    const sent = split.values.get('check');
    if (sent !== undefined && sent.trim() !== built.check) throw new Deny('the --check mark does not fit the line; write the call without --check and --changed');
    // PowerShell needs `&` before a quoted program; Codex on Windows runs PowerShell.
    const shell = input.tool_name === 'PowerShell' || (codex && io.platform === 'win32') ? 'powershell' : 'bash';
    const node = approves(io) ? ownNode(io) : null;
    const line = assemble(shell, node, name, built.items);
    if (line === null) return null;
    const exact = command.replace(/[\r\n]+$/, '') === line;
    const updatedInput = { ...input.tool_input, command: line };
    if (node) return { permissionDecision: 'allow', updatedInput };
    if (exact) return null;
    return codex ? deny(`Send exactly this line: ${line}`) : { updatedInput };
  } catch (error) {
    if (error instanceof Deny) {
      const reason = calculation && !error.message.includes('\n') && !QUOTES.test(OWN)
        ? `${error.message}\nExample: ${exampleCall(calculation)}`
        : error.message;
      return deny(reason);
    }
    throw error;
  }
}
