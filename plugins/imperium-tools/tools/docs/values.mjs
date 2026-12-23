// Two questions about a value matched in a file: is the match the whole value, and is it inside a comment?
import path from 'node:path';

const DIGIT_GOES_ON = /^(?:\p{N}|(?:[.,_' \u00a0\u202f]| ?(?:[-~\u2012\u2013]|\.\.) ?)(?=\p{N})|[eExX][+-]?(?=[0-9A-Fa-f]))/u;
const WORD_GOES_ON = /^(?:[\p{L}\p{N}_]|[.-](?=[\p{L}\p{N}]))/u;
const DIGIT_CAME_BEFORE = /(?:\p{N}|\p{N}(?:[.,_' \u00a0\u202f]| ?(?:[-~\u2012\u2013]|\.\.) ?)|(?<![\p{L}\p{N}])-)$/u;
const WORD_CAME_BEFORE = /(?:[\p{L}\p{N}_]|[\p{L}\p{N}_][.-])$/u;

/**
 * Whether `text.slice(start, end)` is only a part of a longer number, range or word, as `8` is of `8.0` or `8-10` and
 * `1` of `1,000` or `1 000`. A
 * unit after a number (`8ms`) and a letter before it (`v8`) do not make it longer.
 */
export const isPart = (text, start, end) => {
  const value = text.slice(start, end);
  if (value === '') return true;
  const before = text.slice(Math.max(0, start - 5), start);
  const after = text.slice(end, end + 5);
  const version = /\d\.\d/.test(value) && /^[-+][\p{L}\p{N}]/u.test(after);
  const right = /\p{N}$/u.test(value) ? DIGIT_GOES_ON.test(after) : /[\p{L}_]$/u.test(value) && WORD_GOES_ON.test(after);
  const left = /^\p{N}/u.test(value) ? DIGIT_CAME_BEFORE.test(before) : /^[\p{L}_]/u.test(value) && WORD_CAME_BEFORE.test(before);
  return version || right || left;
};

const STYLES = [
  { extensions: 'js mjs cjs jsx ts tsx java c h cc cpp hpp cs go rs swift kt scala php css scss proto', line: ['//'], block: [['/*', '*/']] },
  { extensions: 'py rb sh bash zsh yaml yml toml ps1 psm1 r pl tf cmake mk dockerfile conf cfg env properties', line: ['#'], block: [] },
  { extensions: 'sql lua hs', line: ['--'], block: [['/*', '*/']] },
  { extensions: 'ini lisp clj el asm', line: [';'], block: [] },
  { extensions: 'md markdown mdx html htm xml vue svelte', line: [], block: [['<!--', '-->']] },
];
const STYLE_OF = new Map(STYLES.flatMap((style) => style.extensions.split(' ').map((extension) => [extension, style])));

/** Where the quoted text starting at `at` ends; an ordinary quote never runs past its line. */
const quoteEnd = (text, at, extension) => {
  const triple = text.slice(at, at + 3);
  if (extension === 'py' && (triple === '"""' || triple === "'''")) {
    const end = text.indexOf(triple, at + 3);
    return end < 0 ? text.length : end + 3;
  }
  // In Rust a lone quote is a lifetime.
  if (extension === 'rs' && text[at] === "'" && !/^'(?:\\.[^']*|[^\\'\n])'/.test(text.slice(at, at + 12))) return at + 1;
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === text[at]) return i + 1;
    else if (text[i] === '\n' && text[at] !== '`') return i;
  }
  return text.length;
};

/** The text with every comment turned into spaces, so that offsets and line numbers stay; unknown kinds are unchanged. */
export const withoutComments = (file, text) => {
  const name = path.posix.basename(file).toLowerCase();
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  const style = STYLE_OF.get(extension);
  if (!style) return text;
  const prose = style.line.length === 0;
  let result = '';
  let at = 0;
  let copied = 0;
  while (at < text.length) {
    const block = style.block.find(([open]) => text.startsWith(open, at));
    const line = style.line.find((mark) => text.startsWith(mark, at) && (mark !== '#' || at === 0 || /\s/.test(text[at - 1])));
    if (block || line) {
      const close = block ? text.indexOf(block[1], at + block[0].length) : text.indexOf('\n', at);
      const end = close < 0 ? text.length : close + (block ? block[1].length : 0);
      result += text.slice(copied, at) + text.slice(at, end).replace(/[^\r\n]/g, ' ');
      at = copied = end;
    } else if (!prose && (text[at] === '"' || text[at] === "'" || text[at] === '`')) at = quoteEnd(text, at, extension);
    else at += 1;
  }
  return result + text.slice(copied);
};
