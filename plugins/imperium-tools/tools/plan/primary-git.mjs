// Git and filesystem observations for a primary-roadmap write. Git commands here are local.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitWith, realPath, worktreeOf } from './git.mjs';
import { attempt, err, ok } from './result.mjs';
import { TXN_FILE } from './transaction.mjs';

const MAIN = 'refs/heads/main';
const NODE = /^nodes\/[a-z0-9._-]+\.json$/;
const OPERATION_FILES = [
  'index.lock', 'HEAD.lock', 'refs/heads/main.lock', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_AUTOSTASH', 'AUTO_MERGE',
  'SQUASH_MSG', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START',
];
const relative = (dir, file) => path.relative(dir, file).split(path.sep).join('/');
const graphFile = (name) => name === 'plan.json' || NODE.test(name);
const present = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

export function localGit(top, args, input = '') {
  return gitWith(top, { input, noLazyFetch: true }, '--no-optional-locks', '--literal-pathspecs', ...args);
}

const entries = (text) => text.split('\0').filter(Boolean);

function mainTip(top) {
  const symbolic = localGit(top, ['symbolic-ref', '--quiet', 'HEAD']);
  if (symbolic.value?.trim() !== MAIN) return err('the primary roadmap requires HEAD on local main');
  const head = localGit(top, ['rev-parse', '--verify', MAIN + '^{commit}']);
  return head.ok ? ok(head.value.trim()) : head;
}

/** Capture the parent after obtaining the writer lock, before the command reads the graph. */
export function primaryAtLock(dir, live, token) {
  if (live.base !== 'main' || live.branch !== MAIN) return err('the primary roadmap identity must name local main');
  const worktree = worktreeOf(dir);
  if (!worktree.ok) return worktree;
  const real = attempt(() => ({ plan: realPath(live.plan), top: realPath(live.worktree), dir: realPath(dir) }));
  if (!real.ok) return real;
  const at = worktree.value;
  if (!at || at.gitDir !== at.commonDir || at.top !== real.value.top || real.value.plan !== real.value.dir) {
    return err('the primary roadmap is not in the configured primary Git checkout');
  }
  const inside = relative(at.top, real.value.dir);
  const head = mainTip(at.top);
  if (!head.ok) return head;
  const qualify = (name) => inside ? inside + '/' + name : name;
  const isGraphFile = (file) => {
    if (inside && !file.startsWith(inside + '/')) return false;
    return graphFile(inside ? file.slice(inside.length + 1) : file);
  };
  return ok({
    ...at, parent: head.value, dir: real.value.dir, token, qualify, isGraphFile, scope: [qualify('plan.json'), qualify('nodes')],
    marker: path.join(at.gitDir, 'imperium-plan-primary-commit.json'),
  });
}

/** Recheck the writer lock, the attached ref and pending Git or roadmap operations. */
export function checkPrimary(site, parent = site.parent, { allowTransaction = false } = {}) {
  const head = mainTip(site.top);
  if (!head.ok) return head;
  if (head.value !== parent) return err('local main moved during the roadmap edit');
  const state = attempt(() => {
    const pending = OPERATION_FILES.find((name) => present(path.join(site.gitDir, name)));
    return {
      pending: pending ?? (!allowTransaction && present(path.join(site.dir, TXN_FILE)) ? TXN_FILE : null),
      ownsLock: fs.readFileSync(path.join(site.dir, '.plan.lock'), 'utf8') === site.token,
    };
  });
  if (!state.ok) return state;
  if (!state.value.ownsLock) return err('the roadmap writer lock changed during the edit');
  if (state.value.pending) return err('a Git or roadmap operation is pending (' + state.value.pending + ')');
  return ok(null);
}

/** Read all graph bytes without following substituted symlinks or other nonregular files. */
export function primaryGraph(site) {
  const readGraph = attempt(() => {
    const read = (name) => fs.readFileSync(path.join(site.dir, name));
    const isFile = (kind) => kind?.isFile();
    const root = path.join(site.dir, 'nodes');
    const container = present(root);
    const plan = present(path.join(site.dir, 'plan.json'));
    if (!isFile(plan)) return err('primary plan.json is missing or is not a regular file');
    if (container && !container.isDirectory()) return err('primary nodes is not a directory');
    const names = container ? fs.readdirSync(root).filter((name) => name.endsWith('.json')) : [];
    const bad = names.find((name) => !graphFile('nodes/' + name) || !isFile(present(path.join(root, name))));
    if (bad) return err('primary roadmap has an unexpected node file: ' + bad);
    return ok(new Map(['plan.json', ...names.map((name) => 'nodes/' + name)].map((name) => [site.qualify(name), read(name)])));
  });
  return readGraph.ok ? readGraph.value : readGraph;
}

function filesInGit(site, args, syntax) {
  const response = localGit(site.top, [...args, '--', ...site.scope]);
  if (!response.ok) return response;
  const graph = entries(response.value).map((entry) => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), syntax.exec(entry.slice(0, tab))?.[1]];
  }).filter(([name]) => site.isGraphFile(name));
  return graph.some(([, oid]) => !oid)
    ? err('primary roadmap files must be regular tracked files with no assume-unchanged or skip-worktree flags')
    : ok(new Map(graph));
}

export const treeGraph = (site, head) => filesInGit(site, ['ls-tree', '-r', '-z', head], /^100644 blob ([a-f0-9]+)$/);
export const indexGraph = (site) => filesInGit(site, ['ls-files', '-v', '--stage', '-z'], /^H 100644 ([a-f0-9]+) 0$/);

export function blobId(bytes, parent) {
  return createHash(parent.length === 64 ? 'sha256' : 'sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

/** Hash supplied bytes using the repo's path-specific text conversion without writing an object or running an external filter. */
export function canonicalBlobId(site, name, bytes) {
  const attr = localGit(site.top, ['check-attr', '-z', 'filter', '--', name]);
  if (!attr.ok) return attr;
  const [, , value] = attr.value.split('\0');
  if (!['unspecified', 'unset'].includes(value)) return err('an external Git filter prevents verifying the roadmap blob for ' + name);
  const hash = localGit(site.top, ['hash-object', '--path=' + name, '--stdin'], bytes);
  if (!hash.ok) return hash;
  return ok(hash.value.trim());
}

export const sameEntries = (a, b, equal = (value, other) => value === other) =>
  a.size === b.size && [...a].every(([name, value]) => b.has(name) && equal(value, b.get(name)));

export const sameGraph = (a, b) => sameEntries(a, b, (bytes, other) => bytes.equals(other));

/** Accept both a literal blob match and Git's normal CRLF checkout of an LF JSON file. */
export function cleanGraph(disk, baseline, parent) {
  return sameEntries(disk, baseline, (bytes, oid) => {
    if (blobId(bytes, parent) === oid) return true;
    return blobId(Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')), parent) === oid;
  });
}

export const graphPathsChanged = (site, head) => {
  const changed = localGit(site.top, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', site.parent, head]);
  return changed.ok ? ok(entries(changed.value)) : changed;
};
