// The files of a live plan as Git sees them: at a commit, on disk, and as a new commit. Contents are compared by blob ID, as
// `git add` would compute it, so a checkout with other line endings makes no difference. Only plan files are ever looked at.
import fs from 'node:fs';
import path from 'node:path';
import { checkPlan } from './check.mjs';
import { git, gitWith, repositoryAround } from './git.mjs';
import { readHistory } from './history.mjs';
import { attempt, err, idCompare, ok } from './result.mjs';
import { nodeRevision } from './revision.mjs';
import { ID_RE } from './schema.mjs';
import { readPlanDir, slug } from './store.mjs';

export const isPlanFile = (name) => name === 'plan.json' || name === 'policy.json' || /^nodes\/[^/]+\.json$/.test(name);
/** The worktree of a live plan and the plan folder inside it, with `/`. */
export const homeOf = (live) => ({ top: live.worktree, inside: path.posix.relative(live.worktree, live.plan) });

/** The files below the plan folder at a commit: Map<name, blob ID>. `isAll` includes files that are no plan files. */
export function filesAt(live, commit, isAll = false) {
  const { top, inside } = homeOf(live);
  const listed = git(top, 'ls-tree', '-r', '-z', '--full-tree', commit, '--', `${inside}/`);
  if (!listed.ok) return listed;
  const rows = listed.value.split('\0').filter(Boolean).map((l) => /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(l)).filter(Boolean);
  return ok(new Map(rows.map(([, id, name]) => [name.slice(inside.length + 1), id]).filter(([name]) => isAll || isPlanFile(name))));
}

/** Run git log and read which plan files each commit changed against its first parent: [{ sha, changed: Map<name, blob ID or undefined for a deletion> }]. */
function changesIn(live, input, ...args) {
  const { top, inside } = homeOf(live);
  const log = gitWith(top, { input }, 'log', '--first-parent', '--diff-merges=first-parent', '--format=%x01%H', '--raw', '--no-abbrev', '--no-renames', '-z', ...args, '--', `:(top,literal)${inside}`);
  if (!log.ok) return log;
  return ok(log.value.split('\x01').slice(1).map((part) => {
    const rows = [...part.matchAll(/:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*\0([^\0]+)/g)].map(([, id, name]) => [name.slice(inside.length + 1), /^0+$/.test(id) ? undefined : id]);
    return { sha: /^[0-9a-f]+/.exec(part)[0], changed: new Map(rows.filter(([name]) => isPlanFile(name))) };
  }));
}

/** Changes one after the other, as Map<name, [content after each step]>. */
function along(steps) {
  const out = new Map();
  for (const { changed } of steps) for (const [name, id] of changed) out.set(name, [...(out.get(name) ?? []), id]);
  return out;
}

/**
 * What happened to the plan files on the way from one commit to another, along the first parents, so that a merged pull
 * request is one step: Map<name, [blob ID after each step, or undefined where the file was deleted]>.
 */
export function filesAlong(live, from, to) {
  const steps = changesIn(live, '', '--reverse', `${from}..${to}`);
  return steps.ok ? ok(along(steps.value)) : steps;
}

/** Is commit a the same as b, or under it? */
export const isAncestor = (live, a, b) => git(live.worktree, 'merge-base', '--is-ancestor', a, b).ok;

/**
 * What `decide` has to know of our batches (commit IDs, oldest first): { changed, since }, see merge3.mjs. isUnclear(sha) tells
 * the batches from before a rewrite. The number of Git processes does not grow with the number of batches, because the plan
 * lock is held meanwhile.
 */
export function readBatches(live, shas, head, isUnclear) {
  if (shas.length === 0) return ok([]);
  const input = `${shas.join('\n')}\n`; // not as arguments: Windows allows about 32,000 characters
  const parents = gitWith(live.worktree, { input }, 'rev-list', '--no-walk=unsorted', '--parents', '--stdin');
  if (!parents.ok) return parents;
  const own = changesIn(live, input, '--no-walk=unsorted', '--stdin');
  if (!own.ok) return own;
  const changedBy = new Map(own.value.map((c) => [c.sha, c.changed]));
  const parentOf = new Map(parents.value.split(/\r?\n/).map((row) => row.split(' ')));
  const wanted = [...new Set(shas.filter((sha) => !isUnclear(sha)).map((sha) => parentOf.get(sha)))];
  // The way of the target branch, read once from the oldest commit that a batch was made on; the others are on it.
  const sinceBy = new Map();
  let line = [];
  for (const parent of wanted) {
    const at = line.findIndex((c) => c.sha === parent);
    if (at >= 0) { sinceBy.set(parent, along(line.slice(at + 1))); continue; }
    if (!isAncestor(live, parent, head)) { sinceBy.set(parent, null); continue; }
    // --sparse: also the commits that changed no plan file, because a batch may stand on one of them.
    const steps = changesIn(live, '', '--reverse', '--sparse', `${parent}..${head}`);
    if (!steps.ok) return steps;
    if (line.length === 0) line = steps.value;
    sinceBy.set(parent, along(steps.value));
  }
  return ok(shas.map((sha) => ({ changed: changedBy.get(sha) ?? new Map(), since: isUnclear(sha) ? null : sinceBy.get(parentOf.get(sha)) })));
}

/** The plan files on disk: Map<name, blob ID>. Their contents are in the object store afterwards. */
export function filesOnDisk(live) {
  const { top, inside } = homeOf(live);
  const names = attempt(() => [
    ...['plan.json', 'policy.json'].filter((n) => fs.existsSync(path.join(live.plan, n))),
    ...fs.readdirSync(path.join(live.plan, 'nodes')).map((n) => `nodes/${n}`),
  ].filter(isPlanFile));
  if (!names.ok) return names;
  const ids = gitWith(top, { input: names.value.map((n) => `${inside}/${n}\n`).join('') }, 'hash-object', '-w', '--stdin-paths');
  if (!ids.ok) return ids;
  const list = ids.value.split(/\r?\n/).filter(Boolean);
  return list.length === names.value.length ? ok(new Map(names.value.map((n, i) => [n, list[i]]))) : err('git did not answer for every plan file');
}

/** The contents of blobs: Map<ID, Buffer>. */
export function contentsOf(live, ids) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return ok(new Map());
  const read = gitWith(live.worktree, { input: wanted.map((id) => `${id}\n`).join(''), isBytes: true }, 'cat-file', '--batch');
  if (!read.ok) return read;
  return attempt(() => {
    const out = new Map();
    for (let at = 0; at < read.value.length;) {
      const end = read.value.indexOf(10, at);
      const [id, type, size] = read.value.toString('latin1', at, end).split(' ');
      if (type !== 'blob') throw new Error(`git has no content for ${id}`);
      out.set(id, read.value.subarray(end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
    return out;
  });
}

/** Read a plan from files that need not be on disk, and run `check` on it: { plan, nodes, problems, wrong: first error or null }. */
export function judgeFiles(live, files, contents) {
  const read = readPlanDir(live.plan, { source: {
    hasPlan: () => files.has('plan.json'), plan: () => contents.get(files.get('plan.json')),
    nodeNames: () => [...files.keys()].filter((n) => n.startsWith('nodes/')).map((n) => n.slice(6)), node: (f) => contents.get(files.get(`nodes/${f}`)),
  } });
  if (!read.ok) return ok({ wrong: read.error });
  return ok({ ...read.value, wrong: checkPlan(read.value).find((x) => x.level === 'error')?.message ?? null });
}

/** What a plan file is called for people: the ID of its node, or its name. Nothing that is no ID gets into the answer. */
export function labelOf(name, ...contents) {
  if (!name.startsWith('nodes/')) return name;
  const id = contents.filter(Boolean).map((bytes) => attempt(() => JSON.parse(bytes.toString('utf8')).id)).find((r) => r.ok && typeof r.value === 'string' && ID_RE.test(r.value));
  return id?.value ?? name.slice(6, -5).replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 60);
}

/** Make a commit on top of `base` in which the plan files are exactly `files`. Uses an index of its own; nothing else moves. */
export function commitFiles(live, { base, baseFiles, files, parents, message }) {
  const { top, inside } = homeOf(live);
  const around = repositoryAround(top);
  if (!around) return err(`${top} is not in a Git repository`);
  const indexFile = path.join(around.gitDir, `plan-publish.${process.pid}.index`);
  const run = (input, ...args) => gitWith(top, { indexFile, input }, ...args);
  try {
    const read = run('', 'read-tree', base);
    if (!read.ok) return read;
    const lines = [...new Set([...baseFiles.keys(), ...files.keys()])].filter((n) => baseFiles.get(n) !== files.get(n))
      .map((n) => (files.has(n) ? `100644 ${files.get(n)}\t${inside}/${n}\0` : `0 ${'0'.repeat(base.length)}\t${inside}/${n}\0`));
    const updated = lines.length ? run(lines.join(''), 'update-index', '-z', '--index-info') : ok('');
    if (!updated.ok) return updated;
    const tree = run('', 'write-tree');
    if (!tree.ok) return tree;
    const made = gitWith(top, { input: message }, 'commit-tree', tree.value.trim(), ...parents.flatMap((p) => ['-p', p]), '-F', '-');
    return made.ok ? ok(made.value.trim()) : made;
  } finally {
    attempt(() => fs.rmSync(indexFile, { force: true }));
    attempt(() => fs.rmSync(`${indexFile}.lock`, { force: true }));
  }
}

/**
 * Edits that went past this tool. Compare every file with its last history line, or with the target branch if it has none: [{ id, why }].
 */
export function strangersIn(ctx, head, now) {
  const { value: { lines } } = readHistory(ctx.dir);
  const recorded = new Map(lines.flatMap((l) => l.nodes.filter((n) => !n.fields.includes('announcedPr')).map((n) => [`nodes/${slug(n.id)}.json`, { id: n.id, after: n.after }])));
  const plan = lines.findLast((l) => l.plan);
  if (plan) recorded.set('plan.json', { id: 'plan.json', after: plan.planAfter });
  const bytes = (name) => attempt(() => fs.readFileSync(path.join(ctx.dir, name))).value;
  const found = [];
  for (const name of new Set([...now.keys(), ...head.keys(), ...recorded.keys()])) {
    if (name === 'policy.json') continue; // kept by hand
    const last = recorded.get(name);
    const present = now.has(name) ? nodeRevision(bytes(name) ?? '') : null;
    if (last ? last.after === present : now.get(name) === head.get(name)) continue;
    const why = present === null ? 'its file is gone' : last ? 'its file differs from the last recorded edit' : 'it was changed without a recorded edit';
    found.push({ id: last?.id ?? labelOf(name, bytes(name)), why });
  }
  return found.sort((a, b) => idCompare(a.id, b.id));
}
