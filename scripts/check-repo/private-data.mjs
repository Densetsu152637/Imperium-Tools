// Private data in any text file. Problems name the file, line and kind, never the matched text.
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const ALLOWED_EMAIL = /^(?:noreply@.+|.+@users\.noreply\.github\.com|.+@example\.(?:com|org|net))$/i;
const KINDS = [
  { kind: 'home path', pattern: /\b[A-Za-z]:(?:[\\/]|%5C)+Users(?:[\\/]|%5C)+\w[\w.-]*/gi },
  // A path written as a folder name, with a hyphen for every separator.
  { kind: 'home path', pattern: /\b[A-Za-z]--Users-\w[\w.-]*/gi },
  { kind: 'home path', pattern: /(?<![\w-])-(?:Users|home)-\w[\w.-]*/g },
  // Not preceded by a host name, so that https://host/home/page is not a path.
  { kind: 'home path', pattern: /(?<![\w.~-])(?:\/mnt)?(?:\/[A-Za-z])?\/(?:Users|home)\/\w[\w.-]*/g },
  { kind: 'e-mail address', pattern: /[\w.%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g, allowed: ALLOWED_EMAIL },
  { kind: 'private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: 'GitHub token', pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,})/g },
  { kind: 'Anthropic key', pattern: /(?<![\w-])sk-ant-[\w-]{20,}/g },
  { kind: 'OpenAI key', pattern: /(?<![\w-])sk-(?!ant-)(?:(?:proj|svcacct|admin)-[\w-]{20,}|[A-Za-z0-9]{32,})/g },
  { kind: 'AWS key', pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g },
];

const found = (text, { pattern, allowed }) => [...text.matchAll(pattern)].some(([match]) => !allowed?.test(match));
const kindsIn = (text) => [...new Set(KINDS.filter((entry) => found(text, entry)).map((entry) => entry.kind))];

export const redact = (text) =>
  KINDS.reduce((result, { pattern, allowed }) => result.replace(pattern, (match) => (allowed?.test(match) ? match : '<redacted>')), text);

/** A link's target is what Git stores for it. A file with NUL bytes may be UTF-16, so it is read without them. */
const content = (root, path) => {
  const full = join(root, path);
  if (lstatSync(full).isSymbolicLink()) return readlinkSync(full).replaceAll('\\', '/');
  const bytes = readFileSync(full);
  return bytes.includes(0) ? bytes.toString('latin1').replaceAll('\0', '') : bytes.toString('utf8');
};

export const checkPrivateData = (root, files) =>
  files.flatMap((path) => [
    ...kindsIn(path).map((kind) => `${path}: private data: ${kind} in the file name`),
    ...content(root, path)
      .split('\n')
      .flatMap((line, index) => kindsIn(line).map((kind) => `${path}:${index + 1}: private data: ${kind}`)),
  ]);
