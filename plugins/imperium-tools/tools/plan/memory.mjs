// What `publish` remembers of its batches, in refs and one small blob of the plan's repository; nothing of it is ever pushed.
//   refs/plan/batches/<name>/<n>   the newest batch
//   refs/plan/batch-memory/<name>  a blob: every content that publish ever began to push, by file, and the commits of its
//                                  batches. It only grows, except where root takes a content back from the target branch.
import { git, gitWith } from './git.mjs';
import { changesOf, filesAt } from './plan-git.mjs';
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

/** The memory: { commits: [sha], ours: Map<file name, [{ content, isOut }]> }, see merge3.mjs for ours. */
export function readMemory(live, refs) {
  if (!refs.memory) return memoryFromBatches(live, refs);
  const read = git(live.worktree, 'cat-file', 'blob', refs.memory);
  const parsed = read.ok ? attempt(() => {
    const { format, commits, files } = JSON.parse(read.value);
    if (format !== 1) throw new Error(`format ${JSON.stringify(format)} is not known to this version`);
    return { commits: [...commits], ours: new Map(Object.entries(files).map(([name, list]) => [name, list.map(([content, isOut]) => ({ content: content ?? undefined, isOut: isOut === 1 }))])) };
  }) : read;
  return parsed.ok ? parsed : err(`${memoryRef(live)}, which holds what publish remembers of its batches, cannot be read, so nothing was published: ${parsed.error}`);
}

/** Put a memory into the object store. Returns the ID of the blob; a ref has to be moved to it. */
export function writeMemory(live, { commits, ours }) {
  const files = Object.fromEntries([...ours].filter(([, list]) => list.length > 0).map(([name, list]) => [name, list.map((x) => [x.content ?? null, x.isOut ? 1 : 0])]));
  const made = gitWith(live.worktree, { input: JSON.stringify({ format: 1, commits, files }) }, 'hash-object', '-w', '--stdin');
  return made.ok ? ok(made.value.trim()) : made;
}

/** The first memory of a live plan that has none: what release 0.2.0 has kept of its batches. Earlier ones are not known. */
function memoryFromBatches(live, { batches, old }) {
  const { end, begun } = oldRefs(live);
  const commits = [...new Set([old.get(end), ...batches.filter((b) => old.has(`${begun}${b.n}`)).map((b) => b.sha)])].filter(Boolean);
  const [head, changes] = commits.length ? [filesAt(live, 'HEAD'), changesOf(live, commits)] : [ok(new Map()), ok([])];
  const failed = [head, changes].find((r) => !r.ok);
  if (failed) return failed;
  const ours = new Map();
  for (const changed of changes.value) for (const [name, content] of changed) ours.set(name, [...(ours.get(name) ?? []).filter((x) => x.content !== content), { content, isOut: true }]);
  // What came before the content that the live plan last took in has had its time.
  for (const [name, list] of ours) {
    const at = list.findIndex((x) => x.content === head.value.get(name));
    ours.set(name, list.map((x, i) => ({ ...x, isOut: i > at })));
  }
  return ok({ commits, ours });
}
