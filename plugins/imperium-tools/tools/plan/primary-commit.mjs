// Apply a primary-roadmap edit and commit exactly that edit while the caller holds the writer lock.
import fs from 'node:fs';
import path from 'node:path';
import { attempt, err, ok } from './result.mjs';
import { commitChanges } from './transaction.mjs';
import {
  blobId, checkPrimary, cleanGraph, graphPathsChanged, indexGraph, localGit, pathInput,
  primaryGraph, sameEntries, sameGraph, treeGraph,
} from './primary-git.mjs';

const PATHS_ON_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];

function exactChanges(site, changes) {
  const scoped = changes.map(({ file, content }) => ({
    file,
    name: path.relative(site.top, file).split(path.sep).join('/'),
    bytes: content === null ? null : Buffer.from(content),
  }));
  if (new Set(scoped.map((change) => change.name)).size !== scoped.length || scoped.some(({ name }) => !site.isGraphFile(name))) {
    return err('the primary commit received a duplicate or out-of-scope file');
  }
  return ok(scoped);
}

function workOf(site, changes) {
  const scoped = exactChanges(site, changes);
  if (!scoped.ok) return scoped;
  const baseline = treeGraph(site, site.parent);
  if (!baseline.ok) return baseline;
  const index = indexGraph(site);
  if (!index.ok) return index;
  if (!sameEntries(index.value, baseline.value)) return err('the primary roadmap has staged changes; decide what to do with them before editing');
  const before = primaryGraph(site);
  if (!before.ok) return before;
  if (!cleanGraph(before.value, baseline.value, site.parent)) return err('the primary roadmap has edits outside this command; decide what to do with them before editing');
  const disk = new Map(before.value);
  const tree = new Map(baseline.value);
  const additions = [];
  for (const { name, bytes } of scoped.value) {
    if (bytes === null) {
      disk.delete(name);
      tree.delete(name);
    } else {
      if (!disk.has(name)) additions.push(name);
      disk.set(name, bytes);
      tree.set(name, blobId(bytes, site.parent));
    }
  }
  const paths = scoped.value.map(({ name }) => name);
  const attrs = localGit(site.top, ['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident'], pathInput(paths));
  if (!attrs.ok) return attrs;
  const transformed = attrs.value.split('\0').some((value, index) => index % 3 === 2 && !['unspecified', 'unset'].includes(value));
  if (transformed) return err('a roadmap commit path uses a Git attribute that can transform the authorized bytes');
  const intendedIndex = new Map([...baseline.value, ...additions.map((name) => [name, blobId(Buffer.alloc(0), site.parent)])]);
  return ok({ before: before.value, baseline: baseline.value, disk, tree, paths, additions, intendedIndex, scoped: scoped.value });
}


function inspectGit(site, work, expectedDisk, expectedIndex, tip = site.parent) {
  const ready = checkPrimary(site, tip);
  if (!ready.ok) return ready;
  const read = primaryGraph(site);
  if (!read.ok) return read;
  if (!sameGraph(read.value, expectedDisk)) return err('roadmap files changed during the primary write');
  const index = indexGraph(site);
  if (!index.ok) return index;
  if (!sameEntries(index.value, expectedIndex)) return err('the staged roadmap changed during the primary write');
  // An intent-to-add entry looks like a staged empty blob to ls-files. Git's diff distinguishes them.
  if (tip !== site.parent || work.additions.length === 0) return ok(null);
  const cached = localGit(site.top, ['diff', '--cached', '--ita-invisible-in-index', '--no-ext-diff', '--name-only', '-z', tip, '--', ...site.scope]);
  if (!cached.ok) return cached;
  return cached.value.split('\0').some(site.isGraphFile) ? err('the staged roadmap changed during the primary write') : ok(null);
}

function markerText(site, work) {
  const files = work.paths.map((file) => ({ file, before: work.baseline.get(file) ?? null, after: work.tree.get(file) ?? null }));
  return JSON.stringify({ parent: site.parent, branch: 'refs/heads/main', files }, null, 2) + '\n';
}

function needsInspection(site, why) {
  return {
    ...err('primary roadmap commit needs inspection: ' + why + '. Inspect local main, the index and the recorded files before clearing ' + site.marker),
    exit: 8,
    data: { code: 'primary-commit-pending', marker: site.marker },
  };
}

function closeMarker(site, result) {
  const removed = attempt(() => fs.unlinkSync(site.marker));
  return removed.ok ? result : needsInspection(site, removed.error);
}

function abandonUnwritten(site, work, why) {
  const unchanged = inspectGit(site, work, work.before, work.baseline);
  return unchanged.ok ? closeMarker(site, err(why)) : needsInspection(site, why + ' (' + unchanged.error + ')');
}

/** Undo only a proved pre-commit state. A moved ref, changed index or changed graph keeps the recovery marker. */
function abandonWritten(site, work, why, io, expectedIndex) {
  const canUndo = inspectGit(site, work, work.disk, expectedIndex);
  if (!canUndo.ok) return needsInspection(site, why + ' (' + canUndo.error + ')');
  if (expectedIndex === work.intendedIndex && work.additions.length) {
    const unstaged = localGit(site.top, ['update-index', '--force-remove', '-z', '--stdin'], pathInput(work.additions));
    if (!unstaged.ok) return needsInspection(site, unstaged.error);
    const quiet = inspectGit(site, work, work.disk, work.baseline);
    if (!quiet.ok) return needsInspection(site, quiet.error);
  }
  const restored = commitChanges(work.scoped.map(({ file, name }) => ({ file, content: work.before.get(name) ?? null })), io, site.dir);
  if (!restored.ok) return needsInspection(site, restored.error);
  return abandonUnwritten(site, work, why);
}

function finishCommit(site, work) {
  const head = localGit(site.top, ['rev-list', '--parents', '-n', '1', 'HEAD']);
  if (!head.ok) return head;
  const [tip, ...parents] = head.value.trim().split(' ');
  if (parents.length !== 1 || parents[0] !== site.parent) return err('the commit is not a direct child of the expected local main');
  const changed = graphPathsChanged(site, tip);
  if (!changed.ok) return changed;
  if (changed.value.length !== work.paths.length || work.paths.some((name) => !changed.value.includes(name))) {
    return err('the commit contains a different set of files from the authorized roadmap edit');
  }
  const tree = treeGraph(site, tip);
  if (!tree.ok) return tree;
  if (!sameEntries(tree.value, work.tree)) return err('the commit contains different roadmap bytes from the authorized edit');
  const quiet = inspectGit(site, work, work.disk, work.tree, tip);
  return quiet.ok ? ok(work.paths.length) : quiet;
}

function applyAndCommit(site, work, changes, io) {
  const current = inspectGit(site, work, work.before, work.baseline);
  if (!current.ok) return closeMarker(site, current);
  const written = commitChanges(changes, io, site.dir);
  if (!written.ok) return abandonUnwritten(site, work, written.error);
  const applied = inspectGit(site, work, work.disk, work.baseline);
  if (!applied.ok) return needsInspection(site, applied.error);
  if (work.additions.length) {
    const added = localGit(site.top, ['add', '--intent-to-add', ...PATHS_ON_STDIN], pathInput(work.additions));
    if (!added.ok) {
      return added.status === null ? needsInspection(site, added.error) : abandonWritten(site, work, added.error, io, work.baseline);
    }
    const staged = inspectGit(site, work, work.disk, work.intendedIndex);
    if (!staged.ok) return needsInspection(site, staged.error);
  }
  const made = localGit(site.top, ['commit', '--only', '--message', 'chore(roadmap): save plan edit', ...PATHS_ON_STDIN], pathInput(work.paths));
  if (!made.ok) {
    if (made.status === null) return needsInspection(site, made.error);
    return abandonWritten(site, work, made.error, io, work.intendedIndex);
  }
  const finished = finishCommit(site, work);
  return finished.ok ? closeMarker(site, finished) : needsInspection(site, finished.error);
}

/** Save the exact graph changes supplied by saveState. The existing Git commit hooks run normally. */
export function commitPrimaryChanges(locked, changes, io) {
  if (!locked) return err('the primary roadmap cannot be written outside its writer lock');
  if (!locked.ok) return locked;
  const site = locked.value;
  const pending = attempt(() => fs.lstatSync(site.marker, { throwIfNoEntry: false }));
  if (!pending.ok) return pending;
  if (pending.value) return needsInspection(site, 'an earlier commit attempt is pending');
  const quiet = checkPrimary(site);
  if (!quiet.ok) return quiet;
  if (!changes.length) return ok(0);
  const work = workOf(site, changes);
  if (!work.ok) return work;
  const opened = attempt(() => fs.writeFileSync(site.marker, markerText(site, work.value), { flag: 'wx', mode: 0o600 }));
  if (!opened.ok) return needsInspection(site, opened.error);
  const result = attempt(() => applyAndCommit(site, work.value, changes, io));
  return result.ok ? result.value : needsInspection(site, result.error);
}
