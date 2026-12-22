// What GitHub shows, kept per repository in a local cache (~/.imperium-tools/plan-cache, or IMPERIUM_PLAN_CACHE_DIR). The
// cache can be deleted at any time. Facts never decide on their own: they count only together with what the plan confirms.
//   facts = { repos: { <repoKey>: { name, fetchedAt, marker, branches, pulls, bases, revertCommits, contained, released } } }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attempt, err, ok } from './result.mjs';
import { revertClaims } from './reverts.mjs';
import { commitChanges } from './store.mjs';

const FORMAT = 1;
/** How far back a base's history is read, in commits. */
export const MAX_HISTORY = 2000;
/** Pull requests read the first time a repository is seen, and at most afterwards. */
const FIRST_WINDOW = 300;
const LATER_WINDOW = 1000;

export const cacheDir = (env) => env.IMPERIUM_PLAN_CACHE_DIR || path.join(os.homedir(), '.imperium-tools', 'plan-cache');
const cacheFile = (dir, repo) => path.join(dir, `${repo.replace('/', '--')}.json`);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SHAPE = ['branches', 'pulls', 'bases', 'contained', 'released'];

/** The cached facts of these repositories (repoKey). A missing, damaged or older file is simply not there. */
export function readFacts(dir, repos) {
  const read = repos.flatMap((repo) => {
    const text = attempt(() => JSON.parse(fs.readFileSync(cacheFile(dir, repo), 'utf8')));
    const f = text.ok ? text.value : null;
    const sound = isObj(f) && f.format === FORMAT && f.name?.toLowerCase() === repo && SHAPE.every((k) => isObj(f[k])) && Array.isArray(f.revertCommits);
    return sound ? [[repo, f]] : [];
  });
  return { repos: Object.fromEntries(read) };
}

export const writeRepoFacts = (dir, repo, repoFacts) => commitChanges([{ file: cacheFile(dir, repo), content: `${JSON.stringify(repoFacts)}\n` }]);

/** Merge what was read now into the pull requests known before. Files stay only on open ones. */
function mergePulls(before, open, recent) {
  const pulls = new Map(Object.values(before).map((p) => [p.number, p]));
  for (const p of open) pulls.set(p.number, p);
  const files = new Map(open.map((p) => [p.number, p]));
  for (const p of recent) {
    const listed = files.get(p.number);
    pulls.set(p.number, p.state === 'OPEN' && listed ? { ...p, files: listed.files, more: { ...p.more, files: listed.more.files } } : p);
  }
  return pulls;
}

/** Read the pull requests: all open ones, those changed since the last time, and the recorded ones that neither shows. */
function readPulls(client, name, before, need) {
  const open = client.openPulls(name);
  if (!open.ok) return open;
  const recent = client.recentPulls(name, before?.marker ?? null, before ? LATER_WINDOW : FIRST_WINDOW);
  if (!recent.ok) return recent;
  const pulls = mergePulls(before?.pulls ?? {}, open.value, recent.value.pulls);
  const seen = new Set([...open.value, ...recent.value.pulls].map((p) => p.number));
  const isStale = (p) => p.state === 'OPEN' && (!seen.has(p.number) || p.files === null);
  const missed = before && !recent.value.complete;
  const wanted = [...new Set([
    ...[...pulls.values()].filter(isStale).map((p) => p.number),
    ...need.recorded.filter((n) => !pulls.has(n) || (missed && !seen.has(n))),
  ])];
  const extra = client.pullsByNumber(name, wanted);
  if (!extra.ok) return extra;
  const found = new Map(extra.value.map((p) => [p.number, p]));
  for (const n of wanted) {
    if (found.has(n)) pulls.set(n, found.get(n));
    else pulls.delete(n);
  }
  for (const [n, p] of pulls) {
    let whole = ok(p);
    if (p.state === 'OPEN' && !need.isBase(p.head)) whole = client.completePull(name, p, 'files');
    if (whole.ok && need.recorded.includes(n)) whole = client.completePull(name, whole.value, 'commits');
    if (!whole.ok) return whole;
    pulls.set(n, whole.value.state === 'OPEN' ? whole.value : { ...whole.value, files: null });
  }
  const times = [...open.value, ...recent.value.pulls].map((p) => p.updatedAt);
  const marker = [before?.marker, ...times].filter(Boolean).sort().at(-1) ?? null;
  return ok({ pulls: Object.fromEntries(pulls), marker });
}

/**
 * Read the new commits of one base. `since` is the oldest merge that matters (null when none does). Going on from the last
 * seen commit uses an exact comparison, so commits with an older date that arrive in a merge are seen too.
 * Returns { base, commits, forward }: forward is true when the last seen commit is still in the branch.
 */
function readBase(client, name, tip, before, since) {
  const covered = before && (since === null || (before.from !== null && before.from <= since));
  if (covered && before.seen === tip) return ok({ base: before, commits: [], forward: true });
  if (covered) {
    const step = client.advance(name, before.seen, tip, MAX_HISTORY);
    if (!step.ok) return step;
    const { forward, commits, complete } = step.value;
    const reason = !forward ? 'its last seen commit is gone (a forced push)' : complete ? before.reason : `it gained more than ${MAX_HISTORY} commits`;
    return ok({ base: { ...before, seen: tip, complete: before.complete && forward && complete, reason }, commits, forward: forward && complete });
  }
  if (since === null) return ok({ base: { seen: tip, from: null, complete: true, reason: '' }, commits: [], forward: false });
  const read = client.history(name, tip, since, MAX_HISTORY);
  if (!read.ok) return read;
  const { commits, complete } = read.value;
  const reason = complete ? before?.reason ?? '' : `more than ${MAX_HISTORY} commits since the oldest merge that matters`;
  return ok({ base: { seen: tip, from: since, complete: complete && (before?.complete ?? true), reason }, commits, forward: false });
}

const pairKey = (commit, tip) => `${commit}..${tip}`;

/** True, false, or undefined when nobody has asked GitHub yet. */
export const isContained = (repoFacts, commit, branch) => repoFacts.contained[pairKey(commit, repoFacts.bases[branch]?.seen)];

/** Which wanted commits each base contains. Known answers are carried along when the branch only moved forward. */
function readContainment(client, name, before, steps, wanted) {
  const contained = {};
  for (const [branch, { base, commits, forward }] of steps) {
    const arrived = new Set(commits.map((c) => c.sha));
    for (const commit of wanted) {
      const old = before?.contained[pairKey(commit, before.bases[branch]?.seen)];
      let answer = ok(true);
      if (!arrived.has(commit) && base.seen !== commit) answer = forward && old !== undefined ? ok(old) : client.contains(name, commit, base.seen);
      if (!answer.ok) return answer;
      contained[pairKey(commit, base.seen)] = answer.value;
    }
  }
  return ok(contained);
}

/** The first published release that contains each wanted merge: { sha: tag or null }. A found release stays. */
function readReleases(client, name, before, pulls) {
  if (pulls.length === 0) return ok(before?.released ?? {});
  const list = client.releases(name);
  if (!list.ok) return list;
  const released = { ...before?.released };
  for (const p of pulls) {
    if (released[p.mergeCommit]) continue;
    released[p.mergeCommit] = null;
    for (const r of list.value.filter((x) => x.at >= p.mergedAt)) {
      const answer = client.contains(name, p.mergeCommit, r.sha);
      if (!answer.ok) return answer;
      if (answer.value) { released[p.mergeCommit] = r.tag; break; }
    }
  }
  return ok(released);
}

/**
 * Bring one repository up to date, all or nothing. need: { name, recorded: [number], isBase(branch), confirmable(pull):
 * its place in the bases matters, oldest(pulls): date or null, released: true when a consumer waits for releases }.
 */
export function refreshRepo(client, before, need, now) {
  const read = readPulls(client, need.name, before, need);
  if (!read.ok) return read;
  const { pulls, marker } = read.value;
  const branches = client.branches(need.name);
  if (!branches.ok) return branches;
  const since = need.oldest(pulls);
  const steps = [];
  for (const branch of Object.keys(branches.value).filter(need.isBase)) {
    const step = readBase(client, need.name, branches.value[branch], before?.bases[branch], since);
    if (!step.ok) return step;
    steps.push([branch, step.value]);
  }
  const merged = Object.values(pulls).filter((p) => p.mergeCommit && need.confirmable(p));
  const contained = readContainment(client, need.name, before, steps, merged.map((p) => p.mergeCommit));
  if (!contained.ok) return contained;
  const released = readReleases(client, need.name, before, need.released ? merged : []);
  if (!released.ok) return released;
  const repo = need.name.toLowerCase();
  const reverts = new Map((before?.revertCommits ?? []).map((c) => [c.sha, c]));
  for (const { sha, message } of steps.flatMap(([, s]) => s.commits)) {
    const [title, ...body] = message.split('\n');
    const claims = revertClaims(repo, title, body.join('\n'));
    if (claims) reverts.set(sha, { sha, reverts: claims });
  }
  return ok({
    format: FORMAT, name: need.name, fetchedAt: now.toISOString(), marker, branches: branches.value, pulls,
    bases: Object.fromEntries(steps.map(([b, s]) => [b, s.base])), revertCommits: [...reverts.values()],
    contained: contained.value, released: released.value,
  });
}

/** Root accepts the history of a base as it is now, after a gap. */
export function acceptHistory(repoFacts, branch) {
  const base = repoFacts.bases[branch];
  if (!base) return err(`no facts about branch ${branch} of ${repoFacts.name}; list it under bases in policy.json and run sync`);
  if (base.complete) return err(`the history of ${branch} in ${repoFacts.name} is complete; there is nothing to accept`);
  return ok({ ...repoFacts, bases: { ...repoFacts.bases, [branch]: { ...base, complete: true, reason: '' } } });
}

/**
 * The open pull requests of a repository with their changed files, release trains left out:
 * [{ ref, number, files, wholeRepo, node, nodes, security }]. `node` is null when no node is known. Needs annotated facts.
 */
export function openPullFiles(facts, repo) {
  const repoFacts = facts.repos[repo];
  if (!repoFacts) return [];
  return Object.values(repoFacts.pulls).filter((p) => p.state === 'OPEN' && !Object.hasOwn(repoFacts.bases, p.head)).map((p) => {
    const owner = facts.owners?.[`${repo}#${p.number}`] ?? { nodes: [], security: false };
    return { ref: `${repoFacts.name}#${p.number}`, number: p.number, files: p.files ?? [], wholeRepo: p.wholeRepo || p.files === null, node: owner.nodes[0] ?? null, nodes: owner.nodes, security: owner.security };
  });
}
