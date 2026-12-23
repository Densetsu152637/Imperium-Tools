// What `publish` remembers of its batches, in refs and one small blob of the plan's repository; nothing of it is ever pushed.
//   refs/plan/batches/<name>/<n>   the newest batch
//   refs/plan/batch-memory/<name>  a blob: every version that publish ever began to push, by file, and the commits of its
//                                  batches. It only grows, except where root takes a version back from the target branch.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitWith, repositoryAround } from './git.mjs';
import { addVersion, changedFields } from './merge3.mjs';
import { changesIn, contentsOf, fieldReader, filesAt } from './plan-git.mjs';
import { attempt, err, ok } from './result.mjs';

export const batchesOf = (live) => `refs/plan/batches/${live.name}/`;
export const memoryRef = (live) => `refs/plan/batch-memory/${live.name}`;
/** What release 0.2.0 kept instead: the oldest batch, the batches whose push had begun, and a mark after a rewrite. */
const oldRefs = (live) => ({ end: `refs/plan/batch-ends/${live.name}`, begun: `refs/plan/batch-begun/${live.name}/`, unclear: `refs/plan/batch-unclear/${live.name}` });

/**
 * What the repository knows by itself, read with one command: { batches: [{ n, ref, sha }], memory, old, base }. batches are
 * oldest first, old holds the refs of release 0.2.0 as Map<ref, commit>, memory is the blob and base the commit of the target
 * branch; each of these two is null when there is none.
 */
export function refsNow(live) {
  const bases = [`refs/remotes/origin/${live.base}`, `refs/heads/${live.base}`];
  const listed = git(live.worktree, 'for-each-ref', '--format=%(refname) %(objectname)', batchesOf(live), memoryRef(live), ...Object.values(oldRefs(live)), ...bases);
  if (!listed.ok) return listed;
  const refs = new Map(listed.value.split(/\r?\n/).filter(Boolean).map((l) => l.split(' ')));
  const batches = [...refs].filter(([ref]) => ref.startsWith(batchesOf(live))).map(([ref, sha]) => ({ n: Number(ref.slice(batchesOf(live).length)), ref, sha })).sort((a, b) => a.n - b.n);
  const old = new Map([...refs].filter(([ref]) => Object.values(oldRefs(live)).some((x) => ref.startsWith(x))));
  return ok({ batches, memory: refs.get(memoryRef(live)) ?? null, old, base: bases.map((ref) => refs.get(ref)).find(Boolean) ?? null });
}

/** The files of our refs that hold no commit, as after a power cut. Git leaves such refs out of its lists and cannot replace them. */
function damagedRefs(live) {
  const top = repositoryAround(live.worktree)?.commonDir;
  const folder = path.join(top ?? '', batchesOf(live));
  const names = attempt(() => fs.readdirSync(folder)).value ?? [];
  const read = [path.join(top ?? '', memoryRef(live)), ...names.map((n) => path.join(folder, n))].map((file) => ({ file, text: attempt(() => fs.readFileSync(file, 'utf8')) }));
  return read.filter(({ file, text }) => text.ok && !file.endsWith('.lock') && !/^[0-9a-f]{40,64}\s*$/.test(text.value)).map(({ file }) => file);
}

function parseMemory(live, blob) {
  const read = git(live.worktree, 'cat-file', 'blob', blob);
  return !read.ok ? read : attempt(() => {
    const { format, commits, files } = JSON.parse(read.value);
    if (format !== 1) throw new Error(`format ${JSON.stringify(format)} is not known to this version`);
    return { commits: [...commits], ours: new Map(Object.entries(files).map(([name, list]) => [name, list.map(([content, fields, out]) => ({ content: content ?? undefined, fields: [...fields], out: out ? [...out] : null }))])) };
  });
}

/**
 * The memory: { commits: [sha], ours: Map<file name, [{ content, fields, out }]> }, see merge3.mjs for ours. Without one an
 * earlier version of ours could come back unseen. So it is made here only if there never was one: for a plan that was never
 * published, and for one of release 0.2.0.
 */
export function readMemory(live, refs) {
  const stop = (what) => ({ ...err(`what publish remembers of its batches (${memoryRef(live)}) ${what}. Without it, an earlier version of ours could come back unseen, so nothing was changed. "publish --rebuild-memory" makes it again from the batches that are still here`), data: { code: 'memory-lost' } });
  if (damagedRefs(live).length > 0) return stop('is damaged');
  const newest = refs.batches.at(-1)?.sha;
  if (!refs.memory) return newest && refs.old.size === 0 ? stop('is missing') : memoryFrom(live, refs);
  const memory = parseMemory(live, refs.memory);
  if (!memory.ok) return stop(`cannot be read: ${memory.error}`);
  return newest && memory.value.commits.at(-1) !== newest ? stop('does not know the newest batch') : memory;
}

/** Put a memory into the object store. Returns the ID of the blob; a ref has to be moved to it. */
export function writeMemory(live, { commits, ours }) {
  const files = Object.fromEntries([...ours].filter(([, list]) => list.length > 0).map(([name, list]) => [name, list.map((x) => [x.content ?? null, x.fields, ...(x.out ? [x.out] : [])])]));
  const made = gitWith(live.worktree, { input: JSON.stringify({ format: 1, commits, files }) }, 'hash-object', '-w', '--stdin');
  return made.ok ? ok(made.value.trim()) : made;
}

/** Add what commits of ours changed to a memory. */
function addCommits(live, ours, commits) {
  const changes = commits.length ? changesIn(live, `${commits.join('\n')}\n`, '--no-walk=unsorted', '--stdin') : ok([]);
  const contents = changes.ok ? contentsOf(live, changes.value.flatMap(({ changed }) => [...changed.values()].flatMap((c) => [c.before, c.after])).filter(Boolean)) : changes;
  if (!contents.ok) return contents;
  const read = fieldReader(contents.value);
  const changedBy = new Map(changes.value.map((c) => [c.sha, c.changed]));
  for (const sha of commits) for (const [name, { before, after }] of changedBy.get(sha) ?? []) addVersion(ours, name, { content: after, fields: changedFields(read(before), read(after)), out: null });
  return ok(ours);
}

/** The first memory of a live plan: empty, or what release 0.2.0 has kept of its batches. Earlier ones are not known. */
function memoryFrom(live, { batches, old }) {
  const { end, begun } = oldRefs(live);
  const isPushed = (sha) => sha === old.get(end) || batches.some((b) => b.sha === sha && old.has(`${begun}${b.n}`));
  const commits = [...new Set([old.get(end), ...batches.map((b) => b.sha)])].filter(Boolean);
  const head = commits.length ? filesAt(live, 'HEAD') : ok(new Map());
  const ours = head.ok ? addCommits(live, new Map(), commits.filter(isPushed)) : head;
  if (!ours.ok) return ours;
  // What came before the content that the live plan last took in has had its time.
  return ok({ commits, ours: new Map([...ours.value].map(([name, list]) => {
    const at = list.findIndex((x) => x.content === head.value.get(name));
    return [name, list.map((x, i) => ({ ...x, out: i > at ? x.fields : null }))];
  })) });
}

/**
 * publish --rebuild-memory: remember every version in the batches that are still here, and what a readable memory knows. None
 * of them is expected any more, so publish asks too often rather than too rarely.
 */
export function rebuildMemory(live) {
  for (const file of damagedRefs(live)) {
    const removed = attempt(() => fs.rmSync(file));
    if (!removed.ok) return removed;
  }
  const refs = refsNow(live);
  if (!refs.ok) return refs;
  const kept = refs.value.memory ? parseMemory(live, refs.value.memory) : ok(null);
  const { commits: known, ours } = (kept.ok && kept.value) || { commits: [], ours: new Map() };
  const batches = [...new Set([...refs.value.old].filter(([ref]) => ref === oldRefs(live).end).map(([, sha]) => sha).concat(refs.value.batches.map((b) => b.sha)))];
  // A batch has the one before it in the same pull request as its second parent.
  const chain = batches.length ? gitWith(live.worktree, { input: `${[...batches, '^HEAD', ...(refs.value.base ? [`^${refs.value.base}`] : [])].join('\n')}\n` }, 'rev-list', '--reverse', '--topo-order', '--stdin') : ok('');
  const commits = chain.ok ? [...new Set([...chain.value.split(/\r?\n/).filter(Boolean).filter((sha) => !batches.includes(sha)), ...batches])] : [];
  const added = chain.ok ? addCommits(live, ours, commits) : chain;
  if (!added.ok) return err(`the batches of this plan cannot be read either, so nothing was changed: ${added.error}. "git fsck" says more`);
  const blob = writeMemory(live, { commits: [...known.filter((sha) => !commits.includes(sha)), ...commits], ours: new Map([...ours].map(([name, list]) => [name, list.map((x) => ({ ...x, out: null }))])) });
  if (!blob.ok) return blob;
  const moves = ['start', `update ${memoryRef(live)} ${blob.value} ${refs.value.memory ?? '0'.repeat(blob.value.length)}`, ...[...refs.value.old.keys()].map((ref) => `delete ${ref}`), 'prepare', 'commit', ''];
  const moved = gitWith(live.worktree, { input: moves.join('\n') }, 'update-ref', '--stdin');
  return moved.ok ? ok({ batches: commits.length, versions: [...ours.values()].flat().length }) : moved;
}
