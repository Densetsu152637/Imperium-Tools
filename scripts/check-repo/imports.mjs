// A plugin is installed by copying its folder, so its modules may import only its own files and `node:` modules.
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pluginOf, readText } from './files.mjs';
import { isInside } from './plugins.mjs';

// Comments, strings, words, white space and single characters, in that order of preference.
const TOKEN = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*")|([A-Za-z_$][\w$]*|\d[\w.]*)|(\s+)|([\s\S])/y;
const REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const TEMPLATE = /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(`|\$\{)/y;
const BEFORE_VALUE = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);

const startsRegex = (previous) =>
  previous === undefined ||
  (previous.type === 'word' ? BEFORE_VALUE.has(previous.text) : previous.type === 'punct' && !')]}'.includes(previous.text));

const matchAt = (pattern, source, index) => {
  pattern.lastIndex = index;
  return pattern.exec(source);
};

/** A minimal JavaScript tokenizer: enough to tell import specifiers from text inside comments and strings. */
const tokenize = (source) => {
  const tokens = [];
  const braces = []; // true for the `${` of a template literal, false for any other `{`
  const readTemplate = (from) => {
    const match = matchAt(TEMPLATE, source, from);
    if (!match) return source.length;
    if (match[1] === '${') braces.push(true);
    const whole = match[1] === '`' && source[from - 1] === '`';
    tokens.push({ type: 'string', text: match[0].slice(0, -match[1].length), whole, at: from });
    return from + match[0].length;
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '`') index = readTemplate(index + 1);
    else if (char === '}' && braces.at(-1) === true) {
      braces.pop();
      index = readTemplate(index + 1);
    } else {
      const regex = char === '/' && startsRegex(tokens.at(-1)) ? matchAt(REGEX, source, index) : null;
      const [all, comment, string, word, space] = regex ?? matchAt(TOKEN, source, index);
      if (char === '{') braces.push(false);
      if (char === '}') braces.pop();
      if (regex) tokens.push({ type: 'regex', text: all, at: index });
      else if (string) tokens.push({ type: 'string', text: string.slice(1, -1), whole: true, at: index });
      else if (word) tokens.push({ type: 'word', text: word, at: index });
      else if (!comment && !space) tokens.push({ type: 'punct', text: all, at: index });
      index += all.length;
    }
  }
  return tokens;
};

/** Literal specifiers of `from`, `import`, `import()` and `require()`, with their line numbers. */
export const specifiers = (source) => {
  const tokens = tokenize(source);
  return tokens.flatMap((token, index) => {
    if (token.type !== 'string' || !token.whole) return [];
    const [before, last] = [tokens[index - 2], tokens[index - 1]];
    const direct = last?.type === 'word' && (last.text === 'from' || last.text === 'import');
    const call = last?.text === '(' && before?.type === 'word' && (before.text === 'import' || before.text === 'require');
    return direct || call ? [{ name: token.text, line: source.slice(0, token.at).split('\n').length }] : [];
  });
};

const stays = (root, plugin, path, name) => {
  if (name.startsWith('node:')) return true;
  if (!/^\.{1,2}(\/|$)/.test(name)) return false;
  try {
    // Node resolves ES module specifiers as URLs, so percent-encoded dots count too.
    return isInside(join(root, plugin), fileURLToPath(new URL(name, pathToFileURL(join(root, path)))));
  } catch {
    return false;
  }
};

export const checkImports = (root, files) =>
  files
    .filter((path) => pluginOf(path) && path.endsWith('.mjs'))
    .flatMap((path) =>
      specifiers(readText(root, path))
        .filter(({ name }) => !stays(root, pluginOf(path), path, name))
        .map(({ name, line }) => `${path}:${line}: imports stay inside: "${name}" is neither inside the plugin nor node:`),
    );
