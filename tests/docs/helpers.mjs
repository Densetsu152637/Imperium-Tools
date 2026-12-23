// A made-up project in a temporary folder: a small program for a bakery's order book.
import '../quiet-git.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitEnv } from '../../plugins/imperium-tools/tools/plan/git.mjs';
import { run } from '../../plugins/imperium-tools/tools/docs.mjs';

const identity = { GIT_AUTHOR_NAME: 'Sample', GIT_AUTHOR_EMAIL: 'sample@example.com', GIT_COMMITTER_NAME: 'Sample', GIT_COMMITTER_EMAIL: 'sample@example.com' };

export const git = (root, ...args) =>
  execFileSync('git', ['-C', root, '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...gitEnv(), ...identity } });

export const write = (root, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
};

export const read = (root, path) => readFileSync(join(root, path), 'utf8');

export const commit = (root, message) => {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
};

/** A committed repository holding `files`; `isGit: false` leaves it a plain folder. */
export const project = (t, files = {}, { isGit = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'docs-tool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, files);
  if (isGit) {
    git(root, 'init', '-q', '-b', 'main');
    commit(root, 'start');
  }
  return root;
};

export const docs = (root, ...args) => {
  const { code, out = '', err = '' } = run(args, root);
  return { code, out, err };
};

export const config = (rest) => ({ schema: 'docs/1', ...rest });

export const CODE = 'export const MAX_TRAYS = 8;\nexport const settings = [def("oven.heat"), def("oven.timer")];\n';
export const TRAYS = {
  source: { file: 'src/oven.js', pattern: 'MAX_TRAYS = (\\d+)' },
};
