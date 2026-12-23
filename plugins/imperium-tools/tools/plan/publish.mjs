// `publish` brings the live plan back to Git in batches: one commit for each batch on top of the target branch, pushed to
// one branch of its own, with one pull request. Nothing is ever forced, and no other branch is written.
//
// The publish lock is held from the first step to the last, so there is one publisher at a time on all hosts. The plan lock
// is held without a gap from the comparison until HEAD has moved, and never while the network is used. If anything stops the
// run, the live plan stays usable and the next run goes on from there.
import path from 'node:path';
import { git, gitWith } from './git.mjs';
import { runGh } from './github.mjs';
import { appendHistory, readHistory } from './history.mjs';
import { batchesOf, memoryRef, readMemory, rebuildMemory, refsNow, writeMemory } from './memory.mjs';
import { changedFields, decide, differing, expect, REASON, remember, versionsOf } from './merge3.mjs';
import { resolveOrigin } from './origin.mjs';
import { changesOf, commitFiles, contentsOf, fieldReader, filesAlong, filesAt, filesOnDisk, homeOf, isAncestor, judgeFiles, labelOf, strangersIn } from './plan-git.mjs';
import { attempt, err, idCompare, ok, usageErr } from './result.mjs';
import { nodeRevision } from './revision.mjs';
import { stateDir } from './state.mjs';
import { commitChanges, holdLock, nodeFile, slug, withLock } from './store.mjs';
import { clean, showPair } from './text.mjs';
import { sweepTemps } from './transaction.mjs';

const CONFLICT_EXIT = 5;
const NETWORK_MS = 120000;
/** Longest list of IDs in a pull request, in characters: Windows takes about 32,000 for a whole command line. */
const MAX_LIST = 6000;
const FIELD_RE = /^[A-Za-z]{1,40}$/;
const last = (f, k) => f[k]?.at(-1);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One publisher (or adopt, or verify) at a time. The lock follows the rules of the plan lock. */
export const holdPublishLock = (ctx, fn) => holdLock(path.join(stateDir(ctx.env), `${ctx.live.key}.publish.lock`), fn, {
  lockWaitMs: 1000, busy: (pid) => `the plan is being published by ${pid ? `process ${pid}` : 'another process'}; wait until it has finished`,
});

const branchOf = (live) => `plan/${live.name}-batch`;

/** May the plan go into this repository? Only a private one is fine without being asked for; an internal one is not. */
function checkVisibility({ gh, repo, branch }, live, f) {
  const seen = gh('repo', 'view', repo, '--json', 'visibility,defaultBranchRef');
  const about = seen.ok ? attempt(() => JSON.parse(seen.value)) : seen;
  if (!about.ok || typeof about.value?.visibility !== 'string') return err(`GitHub does not say who can read ${repo}, so nothing was published: ${clean(about.error ?? 'an answer that cannot be read')}`);
  if (about.value.visibility !== 'PRIVATE' && !f['allow-public']) return err(`${repo} is ${clean(about.value.visibility.toLowerCase(), 20)}, not private, and a plan may hold private text. Nothing was published. If everybody who can read that repository may read this plan, add --allow-public`);
  if ([live.base, about.value.defaultBranchRef?.name].includes(branch)) return err(`${branch} is the target or default branch of ${repo}; it is never written`);
  return ok(null);
}

/** Before anything changes: may we push there, what does the target branch hold, and whose is the batch branch? */
function lookAtRemote(ctx, f, memory) {
  const { live } = ctx;
  const where = (ctx.originOf ?? resolveOrigin)(live.worktree);
  if (!where.ok) return where;
  const gh = (...args) => (ctx.github ?? runGh)(args, { timeout: NETWORK_MS });
  // With the host in the name, GH_HOST cannot send gh to another server.
  const remote = { where: where.value, repo: `github.com/${where.value.repo}`, gh, branch: branchOf(live) };
  const allowed = checkVisibility(remote, live, f);
  if (!allowed.ok) return allowed;
  const open = openPull(gh, remote.repo, remote.branch);
  if (!open.ok) return open;
  // First the end of our branch, then the target branch. If our branch is merged and deleted in between, its end is still
  // known; and if it is gone already, everything that it brought is in what is fetched now.
  const listed = gitWith(live.worktree, { timeout: NETWORK_MS }, 'ls-remote', remote.where.push, `refs/heads/${remote.branch}`);
  if (!listed.ok) return err(`the remote repository could not be read, so nothing was published: ${listed.error}`);
  const fetched = gitWith(live.worktree, { timeout: NETWORK_MS }, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', remote.where.fetch, `+refs/heads/${live.base}:refs/remotes/origin/${live.base}`);
  if (!fetched.ok) return err(`branch ${live.base} could not be fetched, so nothing was published: ${fetched.error}`);
  const tip = /^([0-9a-f]+)\t/.exec(listed.value)?.[1] ?? null;
  if (tip && !memory.commits.includes(tip)) return err(`branch ${remote.branch} on origin ends in ${tip.slice(0, 12)}, and that is no batch that this repository remembers. Either somebody else pushed to the branch, or a pull request of an older batch was reopened. Nothing was published. Look at that commit, then delete or rename the branch`);
  // The commit of an old pull request that was reopened may be gone here.
  const hasTip = () => !tip || git(live.worktree, 'cat-file', '-e', `${tip}^{commit}`).ok;
  const got = hasTip() ? ok('') : gitWith(live.worktree, { timeout: NETWORK_MS }, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', remote.where.fetch, `refs/heads/${remote.branch}`);
  if (!got.ok) return err(`the end of branch ${remote.branch} could not be fetched, so nothing was published: ${got.error}`);
  if (!hasTip()) return err(`the end of branch ${remote.branch} was fetched and still cannot be read, so nothing was published. This repository seems to be damaged; "git fsck" says more`);
  return ok({ ...remote, tip, open: open.value });
}

/** Push one commit to the batch branch, after asking once more where that is and who can read it. onRefused runs if it has certainly not arrived. */
function pushBatch(ctx, f, remote, commit, onRefused) {
  const again = (ctx.originOf ?? resolveOrigin)(ctx.live.worktree);
  if (!again.ok) return again;
  if (JSON.stringify(again.value) !== JSON.stringify(remote.where)) return err('origin leads to another address than a moment ago');
  const allowed = checkVisibility(remote, ctx.live, f);
  if (!allowed.ok) return allowed;
  const pushed = gitWith(ctx.live.worktree, { timeout: NETWORK_MS }, 'push', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', remote.where.push, `${commit}:refs/heads/${remote.branch}`);
  // Only a push that git itself ended with a refusal has certainly not arrived.
  if (!pushed.ok && pushed.status === 1) onRefused();
  return pushed;
}

function openPull(gh, repo, branch) {
  const listed = gh('pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url');
  const pulls = listed.ok ? attempt(() => JSON.parse(listed.value)) : listed;
  return pulls.ok && Array.isArray(pulls.value) ? ok(pulls.value[0] ?? null) : err(`GitHub did not list the open pull requests: ${clean(pulls.error ?? 'an answer that cannot be read')}`);
}

/** --take live=<ID,...> and --take base=<ID,...>, as Map<file name, { id, side }>. */
function readTakes(values = []) {
  const take = new Map();
  for (const value of values) {
    const [side, ids] = [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)];
    if (!['live', 'base'].includes(side) || !ids.trim()) return usageErr('--take must look like live=<ID,...> or base=<ID,...>');
    for (const id of ids.split(',').map((x) => x.trim()).filter(Boolean)) take.set(['plan.json', 'policy.json'].includes(id) ? id : `nodes/${slug(id)}.json`, { id, side });
  }
  return ok(take);
}

/** What changed between two sides, by node ID: { changed, added, removed, files, fields: Map<ID, [field]>, bytes: Map<ID, Buffer> }. */
function summarize(from, to, contents) {
  const out = { changed: [], added: [], removed: [], files: [], fields: new Map(), bytes: new Map() };
  const read = fieldReader(contents);
  for (const name of differing(from, to)) {
    const [a, b] = [contents.get(from.get(name)), contents.get(to.get(name))];
    const id = labelOf(name, b, a);
    if (!name.startsWith('nodes/')) { out.files.push(name); continue; }
    (a && b ? out.changed : b ? out.added : out.removed).push(id);
    out.fields.set(id, a && b ? changedFields(read(from.get(name)), read(to.get(name))).filter((k) => FIELD_RE.test(k)).sort() : [b ? 'added' : 'removed']);
    if (a) out.bytes.set(id, a);
  }
  for (const list of [out.changed, out.added, out.removed]) list.sort(idCompare);
  return out;
}

/** Who edited a node since the state that the target branch holds. */
function actorsOf(lines, id, baseBytes) {
  const own = lines.flatMap((l) => l.nodes.filter((n) => n.id === id).map((n) => ({ actor: l.actor, after: n.after })));
  const known = baseBytes ? own.map((x) => x.after).lastIndexOf(nodeRevision(baseBytes)) : -1;
  return [...new Set(own.slice(known + 1).map((x) => clean(x.actor, 60)))].sort();
}

const total = (s) => s.changed.length + s.added.length + s.removed.length;
/** The commit message: nodes, names of fields and actors. Never text of the plan. */
function messageOf(summary, lines) {
  const rows = [...summary.fields].sort(([a], [b]) => idCompare(a, b)).map(([id, fields]) => {
    const by = actorsOf(lines, id, summary.bytes.get(id));
    return `${id}: ${fields.join(', ')}${by.length ? ` (${by.join(', ')})` : ''}`;
  });
  return `Plan update: ${count(total(summary), 'node')}\n\n${[...rows, ...summary.files.map((f) => `${f} changed`)].join('\n')}\n`;
}

/** Title and body of the pull request: counts and node IDs, nothing else of the plan. */
export function pullText(summary) {
  const list = (word, ids) => {
    let length = 0;
    const shown = ids.filter((id) => (length += id.length + 4) <= MAX_LIST).map((id) => `\`${id}\``);
    return ids.length ? [`- ${word} (${ids.length}): ${shown.join(', ')}${shown.length < ids.length ? ` and ${ids.length - shown.length} more` : ''}`] : [];
  };
  const rows = [...list('Changed', summary.changed), ...list('Added', summary.added), ...list('Removed', summary.removed), ...summary.files.map((f) => `- \`${f}\` changed`)];
  return {
    title: `Plan update: ${count(total(summary), 'node')}`,
    body: ['One batch of edits from the live plan. It holds only plan files and passed `check`.', '', ...(rows.length ? rows : ['- No difference is left; this can be closed.']), '', 'Later batches are added to this pull request until it is merged.'].join('\n'),
  };
}

/**
 * The question to root when the target branch does not continue what the live plan last took in. Somebody rewrote it, or the
 * history is only missing here, because the clone is shallow; Git can tell which clones are.
 */
function askAfterRewrite(live, ids) {
  const list = ids.join(', ');
  const isShallow = git(live.worktree, 'rev-parse', '--is-shallow-repository').value === 'true';
  const decide = `Look at each node by itself. One side for all of them can lose work: live may bring back what was removed on ${live.base}, and base drops the edits of the live plan. Then: publish --take live=<ID,...> --take base=<ID,...>`;
  return isShallow
    ? `this clone is shallow, so a part of the history of ${live.base} is missing, and nobody can tell what happened there to: ${list}. Nothing was changed. Run "git fetch --unshallow origin" in ${live.worktree} and publish again; most likely that settles it. If it asks again: ${decide}`
    : `${live.base} was rewritten (a forced push), so nobody can tell what happened there to: ${list}. They need not have changed on both sides. Nothing was changed. ${decide}`;
}

/** What root is asked. conflicts: [{ id, reason, fields, live, base }], the last two as objects of fields, or null for no node. */
function askRoot(live, conflicts) {
  const of = (reason) => conflicts.filter((c) => c.reason === reason);
  const [both, unclear] = [REASON.both, REASON.unclear].map((reason) => of(reason).map((c) => c.id));
  const names = (list) => list.map((c) => c.id).join(', ');
  const values = (list) => list.flatMap((c) => c.fields.map((k) => {
    const [there, here] = showPair(c.base?.[k], c.live?.[k]);
    return `\n  ${c.id} ${FIELD_RE.test(k) ? k : 'another field'}: on ${live.base} ${there} | live ${here}`;
  })).join('');
  const decide = 'Decide for each: publish --take live=<ID,...> or --take base=<ID,...>';
  return [
    ...(unclear.length ? [askAfterRewrite(live, unclear)] : []),
    ...(both.length ? [`changed both in the live plan and on ${live.base}: ${both.join(', ')}. Nothing was changed. ${decide}`] : []),
    ...[[REASON.earlier, (ids) => `${live.base} brings back ${ids}: this is an earlier version of ours that was replaced or discarded`], [REASON.field, (ids) => `${live.base} changed ${ids} in a field that an earlier version of ours had changed too, and that version was replaced or discarded. A part of it may be back`]]
      .filter(([reason]) => of(reason).length).map(([reason, say]) => `${say(names(of(reason)))}. Nothing was changed. ${decide}${values(of(reason))}`),
  ].join('\n');
}

/** Steps under the plan lock: compare, check, commit, take in, move HEAD. Returns what there is to push. */
function prepare(ctx, take, remote, known) {
  const { live } = ctx;
  const step = ctx.onStep ?? (() => {});
  step('plan locked');
  sweepTemps(ctx.dir);
  const head = git(live.worktree, 'rev-parse', '--verify', 'HEAD^{commit}');
  const refs = head.ok ? refsNow(live) : head;
  if (!refs.ok) return refs;
  const { batches } = refs.value;
  // Without the network nobody knows what of ours has arrived, so nothing is taken in then, even if somebody has fetched.
  const target = remote ? refs.value.base : head.value;
  if (!target) return err(`branch ${live.base} is not known here`);
  const old = filesAt(live, head.value);
  const base = !old.ok || target === head.value ? old : filesAt(live, target);
  const now = base.ok ? filesOnDisk(live) : base;
  if (!now.ok) return now;
  const sides = { old: old.value, base: base.value, live: now.value };
  const strangers = strangersIn(ctx, sides.old, sides.live);
  const mainline = target === head.value ? ok(new Map()) : filesAlong(live, head.value, target);
  if (!mainline.ok) return mainline;
  const isRewritten = target !== head.value && !isAncestor(live, head.value, target);
  const tip = remote?.tip ? changesOf(live, remote.tip) : ok(null);
  if (!tip.ok) return tip;
  const sideOf = new Map([...take].map(([name, { side }]) => [name, side]));
  const end = remote?.tip ? filesAt(live, remote.tip) : ok(null);
  if (!end.ok) return end;
  const contents = contentsOf(live, [...[sides.old, sides.base, sides.live, end.value ?? new Map()].flatMap((side) => [...side.values()]), ...[...mainline.value.values()].flat(), ...[...(tip.value?.values() ?? [])].flatMap((c) => [c.before, c.after])].filter(Boolean));
  if (!contents.ok) return contents;
  const read = fieldReader(contents.value);
  const atEnd = tip.value && new Map([...tip.value].map(([name, { before, after }]) => [name, { content: after, fields: changedFields(read(before), read(after)) }]));
  const ours = atEnd && known.commits.at(-1) !== remote.tip ? expect(known.ours, atEnd) : known.ours;
  const { merged, conflicts, takenIn } = decide({ ...sides, read, mainline: mainline.value, ours, take: sideOf, isRewritten });
  const label = (name) => labelOf(name, ...['live', 'base', 'old'].map((s) => contents.value.get(sides[s].get(name))));
  const stray = [...take].filter(([name, { id }]) => !['live', 'base', 'old'].some((s) => sides[s].has(name)) || label(name) !== id).map(([, { id }]) => clean(id, 60));
  if (stray.length) return err(`--take names no node ${stray.join(', ')}; an ID must be written exactly. Nothing was changed`);
  if (conflicts.size) {
    const asked = [...conflicts].map(([name, c]) => ({ ...c, id: label(name), live: read(sides.live.get(name)), base: read(sides.base.get(name)) })).sort((a, b) => idCompare(a.id, b.id));
    return { ...err(askRoot(live, asked)), exit: CONFLICT_EXIT, data: { code: 'publish-conflict', ids: asked.map((c) => c.id) } };
  }
  step('merged');
  const judged = judgeFiles(live, merged, contents.value);
  if (!judged.ok) return judged;
  if (judged.value.wrong) return { ...err(`the live plan together with ${live.base} does not pass check, so nothing was changed: ${judged.value.wrong}`), data: { code: 'merged-invalid' } };
  step('checked');

  const summary = summarize(sides.base, merged, contents.value);
  const tipFiles = remote?.open ? end.value : null;
  // An open pull request that still shows edits which are gone by now needs a commit without them.
  const isStale = Boolean(tipFiles) && !isAncestor(live, remote.tip, target) && differing(tipFiles, merged).length > 0;
  let commit = null;
  let isNew = false;
  if (differing(sides.base, merged).length > 0 || isStale) {
    const newest = batches.at(-1);
    const isSame = newest && differing(filesAt(live, newest.sha).value ?? new Map(), merged).length === 0 && git(live.worktree, 'rev-parse', `${newest.sha}^1`).value === target && (!remote?.tip || isAncestor(live, remote.tip, newest.sha));
    if (isSame) commit = newest.sha;
    else {
      const { value: { lines } } = readHistory(ctx.dir);
      // The end of the batch branch becomes a second parent, so that a normal push is enough.
      const second = remote?.tip && !isAncestor(live, remote.tip, target) ? [remote.tip] : [];
      const made = commitFiles(live, { base: target, baseFiles: sides.base, files: merged, parents: [target, ...second], message: messageOf(summary, lines) });
      if (!made.ok) return made;
      commit = made.value;
      isNew = true;
    }
  }
  step('committed');

  const changes = takenIn.map((name) => ({ file: path.join(ctx.dir, name), content: merged.has(name) ? contents.value.get(merged.get(name)) : null }));
  // policy.json goes alone: the repair of an interrupted change knows only plan.json and the nodes.
  const isPolicy = (c) => c.file.endsWith('policy.json');
  for (const part of [changes.filter(isPolicy), changes.filter((c) => !isPolicy(c))]) {
    const written = part.length ? commitChanges(part, ctx.io, ctx.dir) : ok(0);
    if (!written.ok) return written;
  }
  if (takenIn.length) noteTakenIn(ctx, takenIn, sides.live, merged, contents.value);
  step('written');
  // The memory moves together with HEAD and the batch, before the push, so that no content can arrive without being known.
  const zeros = '0'.repeat(head.value.length);
  const memoryNow = (isRefused) => writeMemory(live, {
    commits: [...new Set([...known.commits, ...(commit ? [commit] : [])])],
    ours: remote ? remember({ ours, old: sides.old, base: sides.base, read, mainline: mainline.value, tip: atEnd, batch: commit ? versionsOf({ files: merged, base: sides.base, over: end.value, read }) : new Map(), isRefused, takenIn }) : known.ours,
  });
  const memory = memoryNow(false);
  if (!memory.ok) return memory;
  // The newest batch always stays: it shows that there has to be a memory.
  const gone = [...(isNew ? batches : batches.slice(0, -1)).map((b) => b.ref), ...refs.value.old.keys()];
  const moves = [
    'start', 'option no-deref', target === head.value ? `verify HEAD ${head.value}` : `update HEAD ${target} ${head.value}`,
    ...(isNew ? [`create ${batchesOf(live)}${(batches.at(-1)?.n ?? 0) + 1} ${commit}`] : []),
    `update ${memoryRef(live)} ${memory.value} ${refs.value.memory ?? zeros}`,
    ...gone.map((ref) => `delete ${ref}`), 'prepare', 'commit', '',
  ];
  const moved = gitWith(live.worktree, { input: moves.join('\n') }, 'update-ref', '--stdin');
  if (!moved.ok) return moved;
  step('moved');
  if (target !== head.value) followBase(ctx, head.value, target);
  const onRefused = () => {
    const without = memoryNow(true);
    if (without.ok) git(live.worktree, 'update-ref', memoryRef(live), without.value, memory.value);
  };
  return ok({ commit, target, summary, takenIn: takenIn.map(label).sort(idCompare), strangers, onRefused });
}

/** The history line for files that came from the target branch. */
function noteTakenIn(ctx, names, before, after, contents) {
  const revision = (side, name) => (side.has(name) ? nodeRevision(contents.get(side.get(name))) : null);
  const nodes = names.filter((n) => n.startsWith('nodes/')).map((n) => ({ id: labelOf(n, contents.get(after.get(n)), contents.get(before.get(n))), fields: ['taken in'], before: revision(before, n), after: revision(after, n) }));
  const plan = names.includes('plan.json') ? { plan: ['taken in'], planAfter: revision(after, 'plan.json') } : {};
  const added = appendHistory(ctx.dir, { v: 1, at: ctx.now.toISOString(), ...ctx.who, command: 'publish', nodes, ...plan });
  if (!added.ok) ctx.onRepair(`the history could not be written: ${added.error}`);
}

/** Bring the index and the other files of the folder to the new HEAD. Only for show, so a failure here stops nothing. */
function followBase(ctx, from, to) {
  const { live } = ctx;
  const { top, inside } = homeOf(live);
  const [a, b] = [filesAt(live, from, true), filesAt(live, to, true)];
  const plain = a.ok && b.ok ? differing(a.value, b.value).filter((n) => !/^(plan|policy)\.json$|^nodes\//.test(n)) : [];
  const untouched = plain.filter((n) => !a.value.has(n) || git(top, 'hash-object', '--', `${inside}/${n}`).value === a.value.get(n));
  const reset = git(top, 'reset', '--quiet');
  const present = untouched.filter((n) => b.value.has(n));
  const out = present.length ? git(top, 'checkout', '--quiet', 'HEAD', '--', ...present.map((n) => `:(top,literal)${inside}/${n}`)) : ok('');
  if (!reset.ok || !out.ok) ctx.onRepair('git status in the live folder may show more than it should until the next publish');
}

function runPublish(ctx, f) {
  const take = readTakes(f.take);
  if (!take.ok) return take;
  return holdPublishLock(ctx, () => {
    const step = ctx.onStep ?? (() => {});
    step('publish locked');
    const refs = refsNow(ctx.live);
    const memory = refs.ok ? readMemory(ctx.live, refs.value) : refs;
    if (!memory.ok) return memory;
    const remote = f['no-push'] ? ok(null) : lookAtRemote(ctx, f, memory.value);
    if (!remote.ok) return remote;
    step('fetched');
    const done = withLock(ctx.dir, () => prepare(ctx, take.value, remote.value, memory.value), ctx);
    if (!done.ok) return done;
    const { commit, target, summary, takenIn, strangers, onRefused } = done.value;
    step('plan released');
    const data = { commit, base: target, nodes: { changed: summary.changed, added: summary.added, removed: summary.removed }, files: summary.files, takenIn, strangers, pushed: false, pullRequest: remote.value?.open?.url ?? null };
    const inText = takenIn.length ? `took in from ${ctx.live.base}: ${takenIn.join(', ')}` : '';
    const strangeText = strangers.length ? `not edited with this tool, look at them: ${strangers.map((s) => clean(s.id)).join(', ')}` : '';
    const say = (...lines) => [...lines, inText, strangeText].filter(Boolean).join('\n');
    if (!commit) return ok({ text: say('nothing to publish'), data });
    const what = `${count(total(summary), 'node')} in ${commit.slice(0, 12)}`;
    if (!remote.value) return ok({ text: say(`committed ${what}, not pushed`), data });

    const { gh, repo, branch, tip } = remote.value;
    const later = 'The live plan is unharmed and the commit is kept; run publish again';
    if (tip !== commit) {
      const pushed = pushBatch(ctx, f, remote.value, commit, onRefused);
      if (!pushed.ok) return { ...err(`the batch could not be pushed to ${branch}: ${pushed.error}. ${later}`), data: { ...data, code: 'push-failed' } };
    }
    data.pushed = true;
    step('pushed');
    const open = openPull(gh, repo, branch);
    const { title, body } = pullText(summary);
    const text = !open.ok ? open : open.value
      ? gh('pr', 'edit', String(open.value.number), '--repo', repo, '--title', title, '--body', body)
      : gh('pr', 'create', '--repo', repo, '--base', ctx.live.base, '--head', branch, '--title', title, '--body', body);
    if (!text.ok) return { ...err(`the batch is pushed to ${branch}, but its pull request could not be written: ${clean(text.error)}. ${later}`), data: { ...data, code: 'pull-request-failed' } };
    data.pullRequest = open.value?.url ?? /https:\/\/\S+/.exec(text.value)?.[0] ?? null;
    step('pull request');
    return ok({ text: say(`published ${what}: ${data.pullRequest ?? branch}`), data });
  });
}

/** Set one node back to what the target branch held when it was last taken in. */
function discard(ctx, f) {
  const [id, note] = [last(f, 'discard').trim(), last(f, 'note')?.trim()];
  if (!note) return usageErr('publish --discard <ID> needs --note <why>');
  return holdPublishLock(ctx, () => withLock(ctx.dir, () => {
    sweepTemps(ctx.dir);
    const [old, now] = [filesAt(ctx.live, 'HEAD'), filesOnDisk(ctx.live)];
    const failed = [old, now].find((r) => !r.ok);
    if (failed) return failed;
    const name = `nodes/${slug(id)}.json`;
    const found = contentsOf(ctx.live, [old, now].map((side) => side.value.get(name)).filter(Boolean));
    if (!found.ok) return found;
    if (![...found.value.values()].some((b) => attempt(() => JSON.parse(b.toString('utf8')).id).value === id)) return err(`no node ${clean(id, 60)}, neither here nor on ${ctx.live.base}; an ID must be written exactly`);
    if (old.value.get(name) === now.value.get(name)) return ok({ text: `${id} is as on ${ctx.live.base} already`, data: { id, changed: false } });
    const files = new Map(now.value);
    if (old.value.has(name)) files.set(name, old.value.get(name)); else files.delete(name);
    const contents = contentsOf(ctx.live, [...files.values(), ...now.value.values()]);
    if (!contents.ok) return contents;
    const judged = judgeFiles(ctx.live, files, contents.value);
    if (!judged.ok) return judged;
    if (judged.value.wrong) return err(`without the edits of ${id} the plan does not pass check, so nothing was changed: ${judged.value.wrong}`);
    const bytes = (side) => contents.value.get(side.get(name));
    const saved = commitChanges([{ file: nodeFile(ctx.dir, id), content: files.has(name) ? bytes(files) : null }], ctx.io, ctx.dir);
    if (!saved.ok) return saved;
    const revision = (b) => (b ? nodeRevision(b) : null);
    const line = { v: 1, at: ctx.now.toISOString(), ...ctx.who, command: 'publish --discard', note: clean(note, 300), nodes: [{ id: labelOf(name, bytes(files), bytes(now.value)), fields: ['discarded'], before: revision(bytes(now.value)), after: revision(bytes(files)) }] };
    const added = appendHistory(ctx.dir, line);
    if (!added.ok) ctx.onRepair(`the history could not be written: ${added.error}`);
    return ok({ text: `${id} is as on ${ctx.live.base} again; the next publish shows it`, data: { id, changed: true } });
  }, ctx));
}

function rebuild(ctx) {
  const made = rebuildMemory(ctx.live);
  return made.ok ? ok({ text: `publish remembers ${count(made.value.versions, 'version')} again, from the batches that are still here (${made.value.batches}). It does not know what other batches held, and may ask more often than needed`, data: made.value }) : made;
}

export function publishCommand(ctx, pos, f) {
  if (!ctx.live) return err('only a live plan is published; give --plan @<name>');
  if (pos.length > 1) return usageErr('publish takes no arguments; it always publishes the whole live plan');
  if (f.discard) return f.discard.length > 1 || f.take || f['no-push'] || f['rebuild-memory'] ? usageErr('--discard takes one node and stands alone') : discard(ctx, f);
  if (f['rebuild-memory']) return f.take || f['no-push'] ? usageErr('--rebuild-memory stands alone') : holdPublishLock(ctx, () => rebuild(ctx));
  return runPublish(ctx, f);
}
