// What `--release x.y.z` adds: the manifests and the changelog must name that version.
//   node scripts/check-repo/release.mjs <x.y.z>   prints that version's changelog block, the release notes.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, readText } from './files.mjs';

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// A heading of level 1 to 3 ends a version's block; `####` section headings belong to it.
const BLOCK_END = /^#{1,3}(\s|$)/;

/** `{ ok, value: { file, block } | error }`: the block under `### x.y.z`, the heading line included. */
export const changelogBlock = (root, release) => {
  const version = VERSION.exec(release);
  if (!version) return { ok: false, error: 'release: the version is not of the form x.y.z' };
  const file = `CHANGELOG-${version[1]}.${version[2]}.md`;
  const lines = existsSync(join(root, file)) ? readText(root, file).split('\n') : [];
  const heading = new RegExp(`^### ${release.replaceAll('.', '\\.')}(\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return { ok: false, error: `${file}: release: has no "### ${release}" heading` };
  const end = lines.findIndex((line, index) => index > start && BLOCK_END.test(line));
  return { ok: true, value: { file, block: lines.slice(start, end < 0 ? lines.length : end) } };
};

const blockProblems = ({ file, block }) => {
  const empty = block.slice(1).every((line) => line.trim() === '' || line.startsWith('#'));
  return [
    ...(empty ? [`${file}: release: the version's block is empty`] : []),
    ...(block.some((line) => /\(unreleased\)/i.test(line)) ? [`${file}: release: the version's block says "(unreleased)"`] : []),
  ];
};

export const checkRelease = (root, manifests, release) => {
  const found = changelogBlock(root, release);
  if (!VERSION.test(release)) return [found.error];
  return [
    ...manifests
      .filter(({ value }) => value.version !== release)
      .map(({ path }) => `${path}: release: the version differs from ${release}`),
    ...(found.ok ? blockProblems(found.value) : [found.error]),
  ];
};

if (isMain(import.meta.url)) {
  const found = changelogBlock(fileURLToPath(new URL('../..', import.meta.url)), process.argv[2] ?? '');
  // Notes with nothing in them must fail the release check, not be published.
  const problems = found.ok ? blockProblems(found.value) : [found.error];
  process[problems.length ? 'stderr' : 'stdout'].write(`${problems.length ? problems.join('\n') : found.value.block.join('\n').trimEnd()}\n`);
  process.exitCode = problems.length ? 1 : 0;
}
