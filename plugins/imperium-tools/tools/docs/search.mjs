// Ranked sections for a few words. Plain BM25-like scoring: rare words count more, a heading counts more than the text,
// and a long section needs more occurrences than a short one. Nothing is stored between runs.
import { byName } from './files.mjs';

const STOP = new Set('a an and are as at be by can do does for from how i if in into is it its of on or that the there this to was what when where which who why will with'.split(' '));

const stem = (word) => {
  const short = word.length > 3 ? word.replace(/(?<!s)s$/, '') : word;
  const cut = word.length > 4 ? word.replace(/ies$/, 'y').replace(/(?:ing|ed|es|(?<!s)s)$/, '').replace(/([bdgmnprt])\1$/, '$1') : short;
  return cut.length > 3 ? cut.replace(/e$/, '') : cut;
};

/** Words and the parts of identifiers: `maxLoopSize` gives max, loop, size and maxloopsize. */
export const words = (text) =>
  (text.match(/[\p{L}\p{N}]+/gu) ?? []).flatMap((word) => {
    const parts = word.split(/(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u);
    return (parts.length > 1 ? [word, ...parts] : [word]).map((part) => stem(part.toLowerCase()));
  });

export const queryWords = (query) => {
  const all = query.flatMap((part) => (part.match(/[\p{L}\p{N}]+/gu) ?? []));
  const telling = all.filter((word) => !STOP.has(word.toLowerCase()));
  return [...new Set((telling.length ? telling : all).map((word) => stem(word.toLowerCase())))];
};

const counts = (tokens) => tokens.reduce((map, token) => map.set(token, (map.get(token) ?? 0) + 1), new Map());

const SHOWN = 160;
const excerpt = (line, wanted) => {
  const text = line.trim().replace(/\s+/g, ' ');
  if (text.length <= SHOWN) return text;
  const hit = [...text.matchAll(/[\p{L}\p{N}]+/gu)].find((match) => words(match[0]).some((word) => wanted.includes(word)));
  const from = Math.max(0, (hit?.index ?? 0) - 40);
  return `${from ? '...' : ''}${text.slice(from, from + SHOWN)}${from + SHOWN < text.length ? '...' : ''}`;
};

/** `documents` is `[{ file, lines, sections }]`; returns every section that holds at least one word, best first. */
export const rank = (documents, wanted) => {
  const entries = documents.flatMap(({ lines, sections }) =>
    sections.map((section) => {
      const heading = section.level ? 1 : 0;
      const body = lines.slice(section.start + heading, section.ownEnd);
      return {
        section,
        body,
        title: new Set(words(section.title)),
        parents: new Set(words([section.file, ...section.trail.slice(0, -1)].join(' '))),
        text: counts(body.flatMap((line) => words(line.raw))),
      };
    }),
  );
  const holds = (entry, word) => entry.title.has(word) || entry.parents.has(word) || entry.text.has(word);
  const idf = new Map(
    wanted.map((word) => {
      const df = entries.filter((entry) => holds(entry, word)).length;
      return [word, Math.log(1 + (entries.length - df + 0.5) / (df + 0.5))];
    }),
  );
  const length = (entry) => [...entry.text.values()].reduce((sum, n) => sum + n, 0);
  const average = entries.reduce((sum, entry) => sum + length(entry), 0) / (entries.length || 1) || 1;
  const scored = entries.flatMap((entry) => {
    const long = 0.25 + 0.75 * (length(entry) / average);
    const score = wanted.reduce((sum, word) => {
      const tf = entry.text.get(word) ?? 0;
      const body = tf ? (tf * 2.2) / (tf + 1.2 * long) : 0;
      const head = (entry.title.has(word) ? 2.5 : 0) + (entry.parents.has(word) ? 0.75 : 0);
      return sum + idf.get(word) * (body + head);
    }, 0);
    // A heading or its parents alone do not make a section with no text of its own worth reading.
    if (!score || !wanted.some((word) => entry.title.has(word) || entry.text.has(word))) return [];
    return [{ entry, score }];
  });
  scored.sort((a, b) => b.score - a.score || byName(a.entry.section.file, b.entry.section.file) || a.entry.section.start - b.entry.section.start);
  return scored.map(({ entry }) => {
    const weigh = (line) => [...new Set(words(line.raw))].reduce((sum, word) => sum + (idf.get(word) ?? 0), 0);
    const best = entry.body.reduce((top, line) => (weigh(line) > top.weight ? { line, weight: weigh(line) } : top), { line: null, weight: 0 });
    const shown = best.line ?? entry.body.find((line) => line.raw.trim() !== '');
    return { section: entry.section, match: shown ? excerpt(shown.raw, wanted) : '' };
  });
};
