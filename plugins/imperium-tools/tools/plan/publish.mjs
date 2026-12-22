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
import { differing, mergeFiles } from './merge3.mjs';
import { commitFiles, contentsOf, filesAt, filesOnDisk, homeOf, judgeFiles, labelOf, strangersIn } from './plan-git.mjs';
import { attempt, err, idCompare, ok, usageErr } from './result.mjs';
import { nodeRevision } from './revision.mjs';
import { normalUrl, stateDir } from './state.mjs';
import { commitChanges, holdLock, nodeFile, slug, withLock } from './store.mjs';
import { clean } from './text.mjs';
import { sweepTemps } from './transaction.mjs';

const CONFLICT_EXIT = 5;
const NETWORK_MS = 120000;
/** Longest list of IDs in a pull request, in characters: Windows takes about 32,000 for a whole command line. */
const MAX_LIST = 6000;
const last = (f, k) => f[k]?.at(-1);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One publisher (or adopt, or verify) at a time. The lock follows the rules of the plan lock. */
export const holdPublishLock = (ctx, fn) => holdLock(path.join(stateDir(ctx.env), `${ctx.live.key}.publish.lock`), fn, {
  lockWaitMs: 1000, busy: (pid) => `the plan is being published by ${pid ? `process ${pid}` : 'another process'}; wait until it has finished`,
});

const branchOf = (live) => `plan/${live.name}-batch`;
const refsOf = (live) => `refs/plan/batches/${live.name}/`;

/** Earlier batches that are still kept, oldest first: [{ n, ref, sha }]. */
export function batchesOf(live) {
  const listed = git(live.worktree, 'for-each-ref', '--format=%(refname) %(objectname)', refsOf(live));
  if (!listed.ok) return listed;
  return ok(listed.value.split(/\r?\n/).filter(Boolean).map((l) => l.split(' ')).map(([ref, sha]) => ({ n: Number(ref.slice(refsOf(live).length)), ref, sha })).sort((a, b) => a.n - b.n));
}

const isAncestor = (live, a, b) => git(live.worktree, 'merge-base', '--is-ancestor', a, b).ok;
/** The target branch as this repository knows it. */
export const baseCommit = (live) => [`refs/remotes/origin/${live.base}`, `refs/heads/${live.base}`].map((ref) => git(live.worktree, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).find((r) => r.ok && r.value) ?? err(`branch ${live.base} is not known here`);

/** Before anything changes: may we push there, what does the target branch hold, and whose is the batch branch? */
function lookAtRemote(ctx, f) {
  const { live } = ctx;
  const branch = branchOf(live);
  // Git pushes to every pushurl, or without one to every url, so all of them must be the repository that is looked at here.
  const urls = ['url', 'pushurl'].flatMap((key) => (git(live.worktree, 'config', '--get-all', `remote.origin.${key}`).value ?? '').split(/\r?\n/).filter(Boolean).map(normalUrl));
  if (new Set(urls).size > 1) return err('origin pushes to another address than it is read from, or to several, so nothing was published; give origin one address');
  const repo = /^github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)$/.exec(urls[0] ?? '')?.[1];
  if (!repo) return err('origin is not a repository on GitHub, so no pull request can be opened; publish --no-push makes the commit only');
  const gh = (...args) => (ctx.github ?? runGh)(args, { timeout: NETWORK_MS });
  const seen = gh('repo', 'view', repo, '--json', 'visibility,defaultBranchRef');
  const about = seen.ok ? attempt(() => JSON.parse(seen.value)) : seen;
  if (!about.ok || typeof about.value?.visibility !== 'string') return err(`GitHub does not say whether ${repo} is public, so nothing was published: ${clean(about.error ?? 'an answer that cannot be read')}`);
  if (about.value.visibility.toUpperCase() === 'PUBLIC' && !f['allow-public']) return err(`${repo} is public, and a plan may hold private text. Nothing was published. If everybody may read this plan, add --allow-public`);
  if ([live.base, about.value.defaultBranchRef?.name].includes(branch)) return err(`${branch} is the target or default branch of ${repo}; it is never written`);
  const fetched = gitWith(live.worktree, { timeout: NETWORK_MS }, 'fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${live.base}:refs/remotes/origin/${live.base}`);
  if (!fetched.ok) return err(`branch ${live.base} could not be fetched, so nothing was published: ${fetched.error}`);
  const remote = gitWith(live.worktree, { timeout: NETWORK_MS }, 'ls-remote', 'origin', `refs/heads/${branch}`);
  if (!remote.ok) return err(`the remote repository could not be read, so nothing was published: ${remote.error}`);
  const tip = /^([0-9a-f]+)\t/.exec(remote.value)?.[1] ?? null;
  const batches = batchesOf(live);
  if (!batches.ok) return batches;
  if (tip && !batches.value.some((b) => b.sha === tip)) return err(`branch ${branch} on origin ends in a commit that publish did not make here (${tip.slice(0, 12)}). Nothing was published. Look at that commit, then delete or rename the branch`);
  const open = openPull(gh, repo, branch);
  return open.ok ? ok({ repo, gh, branch, tip, open: open.value }) : open;
}

function openPull(gh, repo, branch) {
  const listed = gh('pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url');
  const pulls = listed.ok ? attempt(() => JSON.parse(listed.value)) : listed;
  return pulls.ok && Array.isArray(pulls.value) ? ok(pulls.value[0] ?? null) : err(`GitHub did not list the open pull requests: ${clean(pulls.error ?? 'an answer that cannot be read')}`);
}

/** --take live=<ID,...> and --take base=<ID,...>, as Map<file name, side>. */
function readTakes(values = []) {
  const take = new Map();
  for (const value of values) {
    const [side, ids] = [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)];
    if (!['live', 'base'].includes(side) || !ids.trim()) return usageErr('--take must look like live=<ID,...> or base=<ID,...>');
    for (const id of ids.split(',').map((x) => x.trim()).filter(Boolean)) take.set(['plan.json', 'policy.json'].includes(id) ? id : `nodes/${slug(id)}.json`, side);
  }
  return ok(take);
}

/** What changed between two sides, by node ID: { changed, added, removed, files, fields: Map<ID, [field]>, bytes: Map<ID, Buffer> }. */
function summarize(from, to, contents) {
  const out = { changed: [], added: [], removed: [], files: [], fields: new Map(), bytes: new Map() };
  for (const name of differing(from, to)) {
    const [a, b] = [contents.get(from.get(name)), contents.get(to.get(name))];
    const id = labelOf(name, b, a);
    if (!name.startsWith('nodes/')) { out.files.push(name); continue; }
    (a && b ? out.changed : b ? out.added : out.removed).push(id);
    const [x, y] = [a, b].map((bytes) => (bytes ? attempt(() => JSON.parse(bytes.toString('utf8'))).value ?? {} : {}));
    out.fields.set(id, a && b ? [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => /^[A-Za-z]{1,40}$/.test(k) && JSON.stringify(x[k]) !== JSON.stringify(y[k])).sort() : [b ? 'added' : 'removed']);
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

/** Steps under the plan lock: compare, check, commit, take in, move HEAD. Returns what there is to push. */
function prepare(ctx, take, remote) {
  const { live } = ctx;
  const step = ctx.onStep ?? (() => {});
  step('plan locked');
  sweepTemps(ctx.dir);
  const head = git(live.worktree, 'rev-parse', '--verify', 'HEAD^{commit}');
  const target = head.ok ? baseCommit(live) : head;
  if (!target.ok) return target;
  const batches = batchesOf(live);
  if (!batches.ok) return batches;
  const strangers = strangersIn(ctx);
  if (!strangers.ok) return strangers;
  const sides = {};
  for (const [name, read] of [['old', () => filesAt(live, head.value)], ['base', () => filesAt(live, target.value)], ['live', () => filesOnDisk(live)]]) {
    const files = read();
    if (!files.ok) return files;
    sides[name] = files.value;
  }
  const published = [];
  for (const b of batches.value) {
    const files = filesAt(live, b.sha);
    if (!files.ok) return files;
    published.push(files.value);
  }
  const { merged, conflicts, takenIn } = mergeFiles({ ...sides, batches: published, take });
  const contents = contentsOf(live, [...sides.old.values(), ...sides.base.values(), ...sides.live.values()]);
  if (!contents.ok) return contents;
  const label = (name) => labelOf(name, ...['live', 'base', 'old'].map((s) => contents.value.get(sides[s].get(name))));
  if (conflicts.length) {
    const ids = conflicts.map(label).sort(idCompare);
    return { ...err(`changed both in the live plan and on ${live.base}: ${ids.join(', ')}. Nothing was changed. Decide for each: publish --take live=<ID,...> or --take base=<ID,...>`), exit: CONFLICT_EXIT, data: { code: 'publish-conflict', ids } };
  }
  step('merged');
  const judged = judgeFiles(live, merged, contents.value);
  if (!judged.ok) return judged;
  if (judged.value.wrong) return { ...err(`the live plan together with ${live.base} does not pass check, so nothing was changed: ${judged.value.wrong}`), data: { code: 'merged-invalid' } };
  step('checked');

  const summary = summarize(sides.base, merged, contents.value);
  const tipFiles = remote?.tip && remote.open ? published[batches.value.findIndex((b) => b.sha === remote.tip)] : null;
  // An open pull request that still shows edits which are gone by now needs a commit without them.
  const isStale = Boolean(tipFiles) && !isAncestor(live, remote.tip, target.value) && differing(tipFiles, merged).length > 0;
  let commit = null;
  let isNew = false;
  if (differing(sides.base, merged).length > 0 || isStale) {
    const newest = batches.value.at(-1);
    const isSame = newest && differing(published.at(-1), merged).length === 0 && git(live.worktree, 'rev-parse', `${newest.sha}^1`).value === target.value && (!remote?.tip || isAncestor(live, remote.tip, newest.sha));
    if (isSame) commit = newest.sha;
    else {
      const { value: { lines } } = readHistory(ctx.dir);
      // The end of the batch branch becomes a second parent, so that a normal push is enough.
      const second = remote?.tip && !isAncestor(live, remote.tip, target.value) ? [remote.tip] : [];
      const made = commitFiles(live, { base: target.value, baseFiles: sides.base, files: merged, parents: [target.value, ...second], message: messageOf(summary, lines) });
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
  const n = (batches.value.at(-1)?.n ?? 0) + 1;
  const moves = ['start', 'option no-deref', target.value === head.value ? `verify HEAD ${head.value}` : `update HEAD ${target.value} ${head.value}`, ...(isNew ? [`create ${refsOf(live)}${n} ${commit}`] : []), 'prepare', 'commit', ''];
  const moved = gitWith(live.worktree, { input: moves.join('\n') }, 'update-ref', '--stdin');
  if (!moved.ok) return moved;
  step('moved');
  if (target.value !== head.value) followBase(ctx, head.value, target.value);
  return ok({ commit, target: target.value, summary, takenIn: takenIn.map(label).sort(idCompare), base: sides.base, strangers: strangers.value });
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

/** Forget batches whose content the target branch holds by now, and everything older. The end of the batch branch stays known. */
function forgetArrived(ctx, target, baseFiles, tip) {
  const { live } = ctx;
  const batches = batchesOf(live);
  if (!batches.ok) return;
  const arrived = batches.value.findLastIndex((b) => {
    if (isAncestor(live, b.sha, target)) return true;
    const [files, parent] = [filesAt(live, b.sha), filesAt(live, `${b.sha}^1`)];
    return files.ok && parent.ok && differing(parent.value, files.value).every((name) => baseFiles.get(name) === files.value.get(name));
  });
  for (const b of batches.value.slice(0, arrived + 1)) if (b.sha !== tip) git(live.worktree, 'update-ref', '-d', b.ref, b.sha);
}

function runPublish(ctx, f) {
  const take = readTakes(f.take);
  if (!take.ok) return take;
  return holdPublishLock(ctx, () => {
    const step = ctx.onStep ?? (() => {});
    step('publish locked');
    const remote = f['no-push'] ? ok(null) : lookAtRemote(ctx, f);
    if (!remote.ok) return remote;
    step('fetched');
    const done = withLock(ctx.dir, () => prepare(ctx, take.value, remote.value), ctx);
    if (!done.ok) return done;
    const { commit, target, summary, takenIn, base, strangers } = done.value;
    step('plan released');
    const data = { commit, base: target, nodes: { changed: summary.changed, added: summary.added, removed: summary.removed }, files: summary.files, takenIn, strangers, pushed: false, pullRequest: remote.value?.open?.url ?? null };
    const inText = takenIn.length ? `took in from ${ctx.live.base}: ${takenIn.join(', ')}` : '';
    const strangeText = strangers.length ? `not edited with this tool, look at them: ${strangers.map((s) => clean(s.id)).join(', ')}` : '';
    const say = (...lines) => [...lines, inText, strangeText].filter(Boolean).join('\n');
    if (!commit) {
      // Without the network nobody knows where the batch branch ends, and that batch must stay known.
      if (remote.value) forgetArrived(ctx, target, base, remote.value.tip);
      step('cleaned');
      return ok({ text: say('nothing to publish'), data });
    }
    const what = `${count(total(summary), 'node')} in ${commit.slice(0, 12)}`;
    if (!remote.value) return ok({ text: say(`committed ${what}, not pushed`), data });

    const { gh, repo, branch, tip } = remote.value;
    const later = 'The live plan is unharmed and the commit is kept; run publish again';
    if (tip !== commit) {
      const pushed = gitWith(ctx.live.worktree, { timeout: NETWORK_MS }, 'push', '--porcelain', '--no-follow-tags', 'origin', `${commit}:refs/heads/${branch}`);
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
    forgetArrived(ctx, target, base, commit);
    step('cleaned');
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
    if (!old.value.has(name) && !now.value.has(name)) return err(`no node ${id}, neither here nor on ${ctx.live.base}`);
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

export function publishCommand(ctx, pos, f) {
  if (!ctx.live) return err('only a live plan is published; give --plan @<name>');
  if (pos.length > 1) return usageErr('publish takes no arguments; it always publishes the whole live plan');
  if (f.discard) return f.discard.length > 1 || f.take || f['no-push'] ? usageErr('--discard takes one node and stands alone') : discard(ctx, f);
  return runPublish(ctx, f);
}
