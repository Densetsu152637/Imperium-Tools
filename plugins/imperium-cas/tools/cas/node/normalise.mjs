// One shared normalising of text copied from a document. A rewriting is made only if it cannot change the meaning;
// otherwise the formula is refused with the clear way to write it.
// A message never repeats the input: a character is named by its number.

export const MAX_LENGTH = 2000;
const SET = /^[A-Za-z0-9 _+\-*/^()[\],.=!]*$/;
const WITH_RELATIONS = /^[A-Za-z0-9 _+\-*/^()[\],.=!<>]*$/;
const SPACES = /[\t\n\v\f\r\u0085\p{Zs}\p{Zl}\p{Zp}]+/gu;
// Invisible characters. U+2062, the invisible times sign, is handled on its own.
const INVISIBLE = /[\p{Cf}\u034f\u180b-\u180f\ufe00-\ufe0f]/u;
const SUPERSCRIPTS = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const REPLACED = [
  [/[\u2212\u2010\u2011\u2012\u2013]/g, '-', 'minus'],
  [/[\u00d7\u22c5\u00b7\u2219]/g, '*', 'times'],
  [/[\u00f7\u2215]/g, '/', 'divide'],
  [/\u03c0/g, ' pi ', 'pi'],
  [/\u221e/g, ' oo ', 'infinity'],
  [/\u2260/g, '!=', 'not-equal'],
];
export const CHANGES = ['invisible', 'superscript', ...REPLACED.map(([, , word]) => word)];

export class Refused extends Error {}

const code = (character) => `U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

const WRITE = 'write it out in plain characters';
// What a rewriting would join or read in a way the document may not mean. Each is refused before anything changes.
const UNCLEAR = [
  [/\u00ad/, 'a soft hyphen may stand for a minus sign: write - or leave it out'],
  [/[\u202a-\u202e\u2066-\u2069]/, 'a direction character changes what is shown: type the formula again'],
  [/\u2063|\u2064/, 'an invisible separator or plus sign: write , or + yourself'],
  [/(?<![A-Za-z_\d.])[\d.]+ *[\u2010-\u2013] *\d/, 'a dash between numbers may be a range: write - for a subtraction'],
  [/\d[\u00b7\u22c5\u2219]\d/, 'a dot between digits may be a decimal point: write . or *'],
  [/[*\u00d7\u22c5\u00b7\u2219][\u00d7\u22c5\u00b7\u2219]|[\u00d7\u22c5\u00b7\u2219]\*/, 'two multiplication signs in a row: write ** or ^ for a power'],
  [/[\u00f7\u2215] *-? *(?:\d[\d.]*(?![\d.]) *[A-Za-z(\u03c0]|[A-Za-z]\w*(?!\w) *[A-Za-z(\u03c0]|\([^()]*\) *[A-Za-z\d(\u03c0])/, 'what is divided by is not clear: write brackets, as in a/(2*x)'],
  [/\u03c0[\d.]/, 'a digit directly after pi: write *'],
  [/[\p{L}\p{N}]\u221e|\u221e[\p{L}\p{N}]/u, 'infinity touches a letter or digit: write * or a space and oo'],
  [/[\u00bc-\u00be\u2150-\u215f\u2189]/, 'a fraction in one character: write it as (1/2)'],
  [/[\u2032-\u2034]/, 'a prime: use differentiate'],
  [/\u00b0/, 'a degree sign: write (x*pi/180)'],
];

function visible(text, changed) {
  const characters = [...text];
  let out = '';
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    if (!INVISIBLE.test(character)) {
      out += character;
      continue;
    }
    changed.add('invisible');
    const next = characters.slice(index + 1).find((other) => !INVISIBLE.test(other)) ?? '';
    if (character === '\u2062') {
      const operands = /[\p{L}\p{N})\]] *$/u.test(out) && /^[\p{L}\p{N}([]/u.test(characters.slice(index + 1).join('').trimStart());
      if (!operands || (/\d$/.test(out) && /^\d/.test(next)) || /[/\u00f7\u2215]/.test(out)) {
        throw new Refused('an invisible times sign whose meaning is not clear: write * and brackets');
      }
      out += '*';
      continue;
    }
    // Removed only where it cannot join two things into one: at an end, or beside a space, bracket or comma.
    if (out && next && !/[ ()[\],]$/.test(out) && !/^[ ()[\],]/.test(next)) {
      throw new Refused(`an invisible character (${code(character)}) stands inside a formula: ${WRITE}`);
    }
  }
  return out;
}

function superscripts(text, changed) {
  return text.replace(new RegExp(`\u207b?[${SUPERSCRIPTS}]+|\u207b`, 'g'), (found, at) => {
    const digits = [...found.replace('\u207b', '')].map((digit) => SUPERSCRIPTS.indexOf(digit)).join('');
    if (digits === '') throw new Refused('a superscript minus stands without its digits');
    const before = text.slice(0, at).trimEnd();
    const after = text.slice(at + found.length).trimStart();
    const touches = new RegExp(`(?:[!^\u207b${SUPERSCRIPTS}]|\\*\\*)$`).test(before) || new RegExp(`^(?:!(?!=)|[\\^.\\d\u207b${SUPERSCRIPTS}]|\\*\\*|[eE][+-]?\\d)`).test(after);
    if (touches) throw new Refused('a superscript touches a digit or another power: write the powers with ^ and brackets');
    // Any name may be a function here: name, superscript, bracket could be a power of its value or a product.
    if (after.startsWith('(') && /\p{L}[\p{L}\p{N}_]*$/u.test(before)) {
      throw new Refused('a superscript between a name and a bracket: write f(x)^2, or x^2*(y)');
    }
    if (/(?:sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|log|ln)$/.test(before)) throw new Refused('a power on a function name: write it as sin(x)^2');
    changed.add('superscript');
    return found.startsWith('\u207b') ? `^(-${digits})` : `^${digits}`;
  });
}

/** `{ text, changed }`, or throws `Refused`. `relations` also lets `<` and `>` through (request files). */
export function normalise(input, { relations = false } = {}) {
  const changed = new Set();
  const spaced = String(input).replace(SPACES, ' ');
  const unclear = UNCLEAR.find(([pattern]) => pattern.test(spaced));
  if (unclear) throw new Refused(unclear[1]);
  let text = visible(spaced, changed);
  text = superscripts(text, changed);
  for (const [pattern, replacement, word] of REPLACED) {
    text = text.replace(pattern, () => (changed.add(word), replacement));
  }
  text = text.replace(/ {2,}/g, ' ').trim();
  if (/\d \d/.test(text)) throw new Refused('a space between digits: write one number, or the sign between two');
  const allowed = relations ? WITH_RELATIONS : SET;
  if (!allowed.test(text)) {
    const bad = [...text].find((character) => !allowed.test(character));
    const hint = '<>'.includes(bad) ? ': write Lt, Le, Gt or Ge' : '"\'\u2018\u2019\u201c\u201d'.includes(bad) ? ': no quote belongs in a formula' : '';
    throw new Refused(`the character ${code(bad)} is not allowed in a formula${hint}`);
  }
  if (text.length > MAX_LENGTH) throw new Refused(`a formula has at most ${MAX_LENGTH} characters`);
  return { text, changed: CHANGES.filter((word) => changed.has(word)) };
}
