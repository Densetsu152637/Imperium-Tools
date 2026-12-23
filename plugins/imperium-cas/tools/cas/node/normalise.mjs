// One shared normalising of text copied from a document. It changes only what has one meaning and refuses the rest.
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
    if (character === '\u2062') {
      out += '*';
      continue;
    }
    const next = characters.slice(index + 1).find((other) => !INVISIBLE.test(other)) ?? '';
    if (/[\p{L}\p{N}]$/u.test(out) && /^[\p{L}\p{N}]/u.test(next)) {
      throw new Refused(`an invisible character (${code(character)}) stands between two letters or digits`);
    }
  }
  return out;
}

function superscripts(text, changed) {
  return text.replace(new RegExp(`\u207b?[${SUPERSCRIPTS}]+|\u207b`, 'g'), (found, at) => {
    const digits = [...found.replace('\u207b', '')].map((digit) => SUPERSCRIPTS.indexOf(digit)).join('');
    if (digits === '') throw new Refused('a superscript minus stands without its digits');
    if (/^[0-9]/.test(text.slice(at + found.length))) throw new Refused('a superscript is directly followed by a digit');
    changed.add('superscript');
    return found.startsWith('\u207b') ? `^(-${digits})` : `^${digits}`;
  });
}

/** `{ text, changed }`, or throws `Refused`. `relations` also lets `<` and `>` through (request files). */
export function normalise(input, { relations = false } = {}) {
  const changed = new Set();
  let text = visible(String(input).replace(SPACES, ' '), changed);
  text = superscripts(text, changed);
  for (const [pattern, replacement, word] of REPLACED) {
    text = text.replace(pattern, () => (changed.add(word), replacement));
  }
  text = text.replace(/ {2,}/g, ' ').trim();
  const allowed = relations ? WITH_RELATIONS : SET;
  if (!allowed.test(text)) {
    const bad = [...text].find((character) => !allowed.test(character));
    const hint = '<>'.includes(bad) ? ': write Lt, Le, Gt or Ge' : '"\'\u2018\u2019\u201c\u201d'.includes(bad) ? ': no quote belongs in a formula' : '';
    throw new Refused(`the character ${code(bad)} is not allowed in a formula${hint}`);
  }
  if (text.length > MAX_LENGTH) throw new Refused(`a formula has at most ${MAX_LENGTH} characters`);
  return { text, changed: CHANGES.filter((word) => changed.has(word)) };
}
