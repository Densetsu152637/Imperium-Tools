#!/usr/bin/env node
// Repository checks. Plain Node: no dependencies, no network.
//   node scripts/check-repo.mjs [--release <x.y.z>]
// Exit 0: clean; 1: problems, one per line; 2: wrong usage.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listFiles } from './check-repo/files.mjs';
import { checkImports } from './check-repo/imports.mjs';
import { checkPlugins, linkProblems, submoduleProblems } from './check-repo/plugins.mjs';
import { checkPrivateData, redact } from './check-repo/private-data.mjs';
import { checkRelease } from './check-repo/release.mjs';
import { checkSkills } from './check-repo/skills.mjs';

/** Every problem in the repository at `root`, as `{ ok: true, value } | { ok: false, error: string[] }`. */
export const checkRepo = (root, { release } = {}) => {
  const base = realpathSync(resolve(root));
  const { files, links, index } = listFiles(base);
  // Links are refused under plugins/, and only the private-data rule reads what a link holds.
  const plain = files.filter((path) => !links.includes(path));
  const plugins = checkPlugins(base, plain);
  const problems = [
    ...plugins.problems,
    ...linkProblems(links),
    ...submoduleProblems(index),
    ...checkSkills(base, plain),
    ...checkImports(base, plain),
    ...checkPrivateData(base, files),
    ...(release === undefined ? [] : checkRelease(base, plugins.manifests, release)),
  ];
  // A message may quote a value read from a file, and CI logs are public.
  return problems.length
    ? { ok: false, error: problems.map(redact) }
    : { ok: true, value: { files: files.length } };
};

const parseArgs = (args) => {
  if (args.length === 0) return { ok: true, value: {} };
  return args.length === 2 && args[0] === '--release'
    ? { ok: true, value: { release: args[1] } }
    : { ok: false, error: 'usage: node scripts/check-repo.mjs [--release <x.y.z>]' };
};

const main = (args) => {
  const options = parseArgs(args);
  if (!options.ok) {
    process.stderr.write(`${options.error}\n`);
    return 2;
  }
  const result = checkRepo(fileURLToPath(new URL('..', import.meta.url)), options.value);
  process.stdout.write(result.ok ? `check-repo: ${result.value.files} files, no problems\n` : `${result.error.join('\n')}\n`);
  return result.ok ? 0 : 1;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
