// Track the exact primary roadmap paths owned by a coherent batch of serialized plan-tool edits.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { attempt, err, ok } from './result.mjs';
import { blobId, checkPrimary, cleanGraph, graphPathsChanged, indexGraph, localGit, primaryGraph, sameEntries, treeGraph } from './primary-git.mjs';

const oid = (value) => typeof value === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);

function readCheckpoint(site) {
  const read = attempt(() => {
    const stat = fs.lstatSync(site.marker, { throwIfNoEntry: false });
    return !stat ? null : stat.isFile() ? JSON.parse(fs.readFileSync(site.marker, 'utf8')) : false;
  });
  if (!read.ok || read.value === null) return read;
  const item = read.value;
  const valid = (file) => typeof file?.name === 'string' && site.isGraphFile(file.name) && ((file.after === null && file.disk === null) || (oid(file.after) && oid(file.disk)));
  return item?.format === 2 && oid(item.parent) && Array.isArray(item.files) && item.files.every(valid) &&
    new Set(item.files.map(({ name }) => name)).size === item.files.length ? read : err('the primary roadmap checkpoint is malformed');
}

export function updateGraph(base, updates) {
  const next = new Map(base);
  for (const { name, after } of updates) {
    if (after === null) next.delete(name);
    else next.set(name, after);
  }
  return next;
}

export function ownedFiles(base, goal) {
  return [...new Set([...base.keys(), ...goal.keys()])].sort().filter((name) => base.get(name) !== goal.get(name))
    .map((name) => ({ name, before: base.get(name) ?? null, after: goal.get(name) ?? null }));
}

function reconciled(site, checkpoint, current) {
  const head = localGit(site.top, ['rev-list', '--parents', '-n', '1', site.parent]);
  if (!head.ok) return head;
  const [, ...parents] = head.value.trim().split(' ');
  if (parents.length !== 1 || parents[0] !== checkpoint.parent) return err('local main moved beyond the recorded primary roadmap batch');
  const old = { ...site, parent: checkpoint.parent };
  const paths = graphPathsChanged(old, site.parent);
  if (!paths.ok) return paths;
  const owned = new Set(checkpoint.files.map(({ name }) => name));
  if (paths.value.length !== owned.size || paths.value.some((name) => !owned.has(name))) {
    return err('local main moved with a commit that differs from the recorded roadmap paths');
  }
  const base = treeGraph(old, old.parent);
  if (!base.ok) return base;
  return sameEntries(updateGraph(base.value, checkpoint.files), current)
    ? ok(null) : err('local main moved with bytes that differ from the recorded roadmap batch');
}

/** Verify the batch, current graph and scoped index. Only repair may exclude explicitly recorded interrupted paths. */
export function inspectPrimaryBatch(site, { interrupted = null } = {}) {
  const ready = checkPrimary(site, site.parent, { allowTransaction: interrupted !== null });
  if (!ready.ok) return ready;
  const saved = readCheckpoint(site);
  if (!saved.ok) return saved;
  const base = treeGraph(site, site.parent);
  if (!base.ok) return base;
  const index = indexGraph(site);
  if (!index.ok) return index;
  if (!sameEntries(base.value, index.value)) return err('the primary roadmap has staged changes; retain or resolve them before editing');
  const graph = primaryGraph(site);
  if (!graph.ok) return graph;
  const checkpoint = saved.value;
  const previous = checkpoint && checkpoint.parent !== site.parent;
  if (previous) {
    if (interrupted !== null) return err('local main moved during the interrupted roadmap operation');
    const matched = reconciled(site, checkpoint, base.value);
    if (!matched.ok) return matched;
  }
  const batchFiles = checkpoint && !previous ? checkpoint.files : [];
  const expected = updateGraph(base.value, batchFiles);
  const literal = batchFiles.filter(({ name }) => !interrupted?.has(name));
  const changed = literal.find(({ name, disk }) => {
    const bytes = graph.value.get(name);
    return (bytes === undefined ? null : blobId(bytes, site.parent)) !== disk;
  });
  if (changed) return err('the current roadmap bytes differ from the verified checkpoint at ' + changed.name);
  const guarded = new Set([...literal.map(({ name }) => name), ...(interrupted ?? [])]);
  const unguarded = (files) => new Map([...files].filter(([name]) => !guarded.has(name)));
  const clean = cleanGraph(site, unguarded(graph.value), unguarded(expected));
  if (!clean.ok) return clean;
  if (!clean.value) return err('the primary roadmap has edits outside the verified batch');
  return ok({ base: base.value, expected, disk: graph.value, checkpoint, previous });
}

/** Record only verified batch paths. The marker is local Git metadata and never enters the working index. */
export function storePrimaryBatch(site, base, goal, disk) {
  const files = ownedFiles(base, goal).map((file) => ({
    ...file, disk: file.after === null ? null : blobId(disk.get(file.name), site.parent),
  }));
  return attempt(() => {
    if (!files.length) {
      if (fs.existsSync(site.marker)) fs.unlinkSync(site.marker);
      return files;
    }
    const temp = site.marker + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(temp, JSON.stringify({ format: 2, parent: site.parent, files }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, site.marker);
    return files;
  });
}
