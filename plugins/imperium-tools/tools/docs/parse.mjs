// What the tool knows about one document: its headings and sections, and which lines are code or comments.
import path from 'node:path';

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const RST_ADORNMENT = /^([=\-~^"'*+#:._`])\1*[ \t]*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

export const splitLines = (text) => text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/);

/** The ranges of inline code spans in a line: a run of backticks up to the next run of the same length. */
export const codeSpans = (line) => {
  const runs = [...line.matchAll(/`+/g)];
  const spans = [];
  for (let i = 0; i < runs.length; i += 1) {
    const close = runs.findIndex((run, j) => j > i && run[0].length === runs[i][0].length);
    if (close < 0) continue;
    spans.push({ start: runs[i].index, end: runs[close].index + runs[close][0].length, text: line.slice(runs[i].index + runs[i][0].length, runs[close].index) });
    i = close;
  }
  return spans;
};

const insideSpan = (spans, index) => spans.some((span) => index >= span.start && index < span.end);

/** For each line, whether it belongs to a code example or to front matter. */
const markdownCode = (lines) => {
  const code = lines.map(() => false);
  const front = lines[0] === '---' ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line)) : -1;
  let fence = null;
  let indented = false;
  let lastText = '';
  lines.forEach((line, i) => {
    if (i <= front) code[i] = true;
    else if (fence) {
      code[i] = true;
      const close = FENCE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && line.trim() === close[1]) fence = null;
    } else if (FENCE.test(line)) {
      code[i] = true;
      fence = FENCE.exec(line)[1];
      indented = false;
    } else if (/^(?: {4}|\t)/.test(line) && (indented || (i > 0 && lines[i - 1].trim() === '' && !LIST_ITEM.test(lastText)))) {
      code[i] = true;
      indented = true;
    } else if (line.trim() !== '') {
      indented = false;
      if (!/^\s/.test(line) || LIST_ITEM.test(line)) lastText = line;
    }
  });
  return code;
};

/** reStructuredText literal blocks: the indented lines after `::` or a code directive. */
const rstCode = (lines) => {
  const code = lines.map(() => false);
  let from = null;
  lines.forEach((line, i) => {
    const indent = /^\s*/.exec(line)[0].length;
    if (from !== null && (line.trim() === '' || indent > from)) {
      code[i] = true;
      return;
    }
    from = /::\s*$|^\s*\.\. (?:code(?:-block)?|sourcecode)::/.test(line) ? indent : null;
  });
  return code;
};

/** The line with HTML comments blanked, and whether a comment is still open at its end. */
const stripComments = (line, open) => {
  const spans = codeSpans(line);
  let visible = '';
  let inside = open;
  let at = 0;
  while (at < line.length) {
    if (inside) {
      const end = line.indexOf('-->', at);
      if (end < 0) break;
      inside = false;
      at = end + 3;
    } else {
      let start = line.indexOf('<!--', at);
      while (start >= 0 && insideSpan(spans, start)) start = line.indexOf('<!--', start + 4);
      visible += line.slice(at, start < 0 ? line.length : start);
      if (start < 0) break;
      inside = true;
      at = start + 4;
    }
  }
  return { visible, open: inside };
};

/** `{ raw, code, visible }` per line: `visible` is the text a reader sees, empty for code examples. */
export const readLines = (file, text) => {
  const raw = splitLines(text);
  const isRst = path.posix.extname(file).toLowerCase() === '.rst';
  const code = isRst ? rstCode(raw) : markdownCode(raw);
  let open = false;
  return raw.map((line, i) => {
    if (code[i]) return { raw: line, code: true, visible: '' };
    const stripped = stripComments(line, open);
    open = stripped.open;
    return { raw: line, code: false, visible: stripped.visible };
  });
};

const cleanTitle = (title) =>
  title
    .replace(/[ \t]+#+$/, '')
    .replace(/!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .trim();

const markdownHeadings = (lines) =>
  lines.flatMap(({ visible, code }, i) => {
    if (code) return [];
    const atx = ATX.exec(visible);
    if (atx) return [{ line: i, level: atx[1].length, title: cleanTitle(atx[2] ?? '') }];
    const next = lines[i + 1];
    const under = next && !next.code ? SETEXT.exec(next.visible) : null;
    const isParagraph = visible.trim() !== '' && !/^\s*(?:[>|#]|\s{4})/.test(visible) && !LIST_ITEM.test(visible) && !SETEXT.test(visible);
    const startsBlock = i === 0 || lines[i - 1].code || lines[i - 1].visible.trim() === '';
    return under && isParagraph && startsBlock ? [{ line: i, level: under[1][0] === '=' ? 1 : 2, title: cleanTitle(visible.trim()) }] : [];
  });

/** A title underlined (and perhaps overlined) with one punctuation character; levels follow the order the styles appear. */
const rstHeadings = (lines) => {
  const styles = [];
  return lines.flatMap(({ visible, code }, i) => {
    const under = lines[i + 1] ? RST_ADORNMENT.exec(lines[i + 1].visible) : null;
    const title = visible.trim();
    if (code || !under || !title || RST_ADORNMENT.test(visible) || lines[i + 1].visible.trimEnd().length < title.length) return [];
    const over = i > 0 && lines[i - 1].visible.trim() !== '' && lines[i - 1].visible.trimEnd() === lines[i + 1].visible.trimEnd();
    const style = `${under[1]}${over ? 'o' : ''}`;
    if (!styles.includes(style)) styles.push(style);
    return [{ line: over ? i - 1 : i, level: styles.indexOf(style) + 1, title }];
  });
};

export const slugOf = (title) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '')
    .replace(/ /g, '-');

/**
 * The sections of a document. `start` and `ownEnd` bound the text up to the next heading; `end` also covers the
 * subsections. Line numbers are 0-based and ends are exclusive. Text before the first heading is a section of level 0.
 */
export const sectionsOf = (file, lines) => {
  const ext = path.posix.extname(file).toLowerCase();
  const headings = ext === '.rst' ? rstHeadings(lines) : markdownHeadings(lines);
  const slugs = new Map();
  const trail = [];
  const found = headings.map((heading, i) => {
    while (trail.length && trail.at(-1).level >= heading.level) trail.pop();
    const base = slugOf(heading.title);
    const seen = slugs.get(base) ?? 0;
    slugs.set(base, seen + 1);
    const closing = headings.slice(i + 1).find((next) => next.level <= heading.level);
    const section = {
      file,
      level: heading.level,
      title: heading.title,
      slug: seen ? `${base}-${seen}` : base,
      trail: [...trail.map((parent) => parent.title), heading.title],
      start: heading.line,
      ownEnd: headings[i + 1]?.line ?? lines.length,
      end: closing?.line ?? lines.length,
    };
    trail.push(heading);
    return section;
  });
  const first = headings[0]?.line ?? lines.length;
  // Front matter and comments alone are not a section; a document without headings is one section whatever it holds.
  const hasPreamble = lines.slice(0, first).some((line) => (found.length ? line.visible : line.raw).trim() !== '');
  const preamble = { file, level: 0, title: path.posix.basename(file), slug: '', trail: [], start: 0, ownEnd: first, end: first };
  return hasPreamble ? [preamble, ...found] : found;
};
