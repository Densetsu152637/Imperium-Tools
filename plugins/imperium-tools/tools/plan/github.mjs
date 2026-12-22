// Everything the plan tool asks GitHub, through the signed-in `gh`. Requests are fixed texts; the only values that go in
// are repository names, pull request numbers, and commits, dates and page cursors that GitHub itself returned. Branch
// patterns, node IDs and every other text of a plan stay here: branches are listed whole and compared on this side.
// Answers come back as plain data. Nothing here writes to GitHub.
import { execFileSync } from 'node:child_process';
import { attempt, err, ok } from './result.mjs';
import { revertClaims } from './reverts.mjs';
import { clean } from './text.mjs';

/** No request is sent while fewer points than this are left in the hour, so other work keeps some. */
export const MIN_POINTS = 500;
/** GitHub's own limit for the files of one pull request; above it the pull request counts as touching everything. */
export const MAX_FILES = 3000;
const MAX_BRANCHES = 5000;
const SHA_RE = /^[0-9a-f]{40}$/;

const LIMIT = 'rateLimit { remaining resetAt }';
const PAGE = 'pageInfo { hasNextPage endCursor }';
const FILES = `files(first: 100) { nodes { path } ${PAGE} }`;
const PULL = `number title body state isDraft headRefName headRefOid baseRefName isCrossRepository authorAssociation mergedAt updatedAt changedFiles
  mergeCommit { oid } commits(first: 100) { nodes { commit { oid } } ${PAGE} }
  last: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  closingIssuesReferences(first: 5) { nodes { number repository { nameWithOwner } } }`;
const inRepo = (variables, body) => `query($owner: String!, $name: String!${variables}) { ${LIMIT} repository(owner: $owner, name: $name) { ${body} } }`.replace(/\s+/g, ' ');

const QUERIES = {
  open: inRepo(', $after: String', `pullRequests(states: [OPEN], first: 25, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) { nodes { ${PULL} ${FILES} } ${PAGE} }`),
  recent: inRepo(', $after: String', `pullRequests(first: 50, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${PULL} } ${PAGE} }`),
  files: inRepo(', $number: Int!, $after: String', `pullRequest(number: $number) { files(first: 100, after: $after) { nodes { path } ${PAGE} } }`),
  commits: inRepo(', $number: Int!, $after: String', `pullRequest(number: $number) { commits(first: 100, after: $after) { nodes { commit { oid } } ${PAGE} } }`),
  branches: inRepo(', $after: String', `refs(refPrefix: "refs/heads/", first: 100, after: $after) { nodes { name target { oid } } ${PAGE} }`),
  releases: inRepo('', 'releases(first: 50, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { tagName isDraft publishedAt tagCommit { oid } } }'),
  history: inRepo(', $commit: GitObjectID!, $since: GitTimestamp!, $after: String', `object(oid: $commit) { ... on Commit { history(first: 100, since: $since, after: $after) { nodes { oid message } ${PAGE} } } }`),
};
const NUMBER_BATCH = 20;
const byNumbers = (count) => {
  const each = Array.from({ length: count }, (_, i) => i);
  return inRepo(each.map((i) => `, $n${i}: Int!`).join(''), each.map((i) => `p${i}: pullRequest(number: $n${i}) { ${PULL} ${FILES} }`).join(' '));
};

/** Run `gh` with an argument list, without a shell. Returns its output, or the failure with whatever it printed. */
export function runGh(args) {
  try {
    return ok(execFileSync('gh', args, {
      encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
    }));
  } catch (e) {
    return { ...err(e.code === 'ENOENT' ? 'gh: not installed' : e.code === 'ETIMEDOUT' ? 'timeout' : String(e.stderr || e.message)), stdout: String(e.stdout ?? '') };
  }
}

const failure = (kind, error) => ({ ...err(error), kind });
/** Turn what gh printed into one of a few causes, each with a sentence a person can act on. */
function explain(text) {
  if (/^gh: not installed/.test(text)) return failure('no-gh', 'the GitHub command line tool gh is not installed or not on PATH');
  if (/rate limit/i.test(text)) return failure('rate-limit', 'GitHub refused the request because of its rate limit; try again later');
  if (/could not resolve to a|HTTP 404|NOT_FOUND/i.test(text)) return failure('not-found', 'GitHub does not show this repository to the signed-in account');
  if (/gh auth login|HTTP 401|bad credentials/i.test(text)) return failure('sign-in', 'gh is not signed in to GitHub; run gh auth login');
  if (/error connecting|dial tcp|no such host|could not resolve host|connection (?:refused|reset)|network is|timeout|timed out|TLS handshake/i.test(text)) return failure('offline', 'GitHub could not be reached');
  return failure('failed', `GitHub gave an error: ${clean(text)}`);
}
/** Causes that would stop the next repository too, so asking again is pointless. */
export const stopsEverything = (kind) => ['no-gh', 'sign-in', 'offline', 'rate-limit'].includes(kind);

const sha = (v) => (typeof v === 'string' && SHA_RE.test(v) ? v : null);
const nodesOf = (connection) => (connection?.nodes ?? []).filter(Boolean);

/** One pull request as plain data. `files` is null when they were not asked for; `more` holds the cursors of unread pages. */
function readPull(raw, repo) {
  const more = (c) => (c?.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null);
  return {
    number: raw.number, title: clean(raw.title, 300), state: raw.state, draft: raw.isDraft === true,
    head: raw.headRefName, headSha: sha(raw.headRefOid), base: raw.baseRefName,
    fork: raw.isCrossRepository !== false, association: raw.authorAssociation ?? 'NONE',
    mergeCommit: raw.state === 'MERGED' ? sha(raw.mergeCommit?.oid) : null, mergedAt: raw.mergedAt ?? null, updatedAt: raw.updatedAt,
    checks: nodesOf(raw.last)[0]?.commit?.statusCheckRollup?.state ?? null,
    commits: nodesOf(raw.commits).map((n) => sha(n.commit?.oid)).filter(Boolean),
    files: raw.files ? nodesOf(raw.files).map((f) => f.path) : null, wholeRepo: raw.changedFiles > MAX_FILES,
    closes: nodesOf(raw.closingIssuesReferences).map((i) => `${i.repository?.nameWithOwner}#${i.number}`),
    reverts: revertClaims(repo.toLowerCase(), String(raw.title ?? ''), String(raw.body ?? '')),
    more: { files: more(raw.files), commits: more(raw.commits) },
  };
}

/** The two ways to ask, each stopping before the hour's points run low. Reads the remaining points first, free of charge. */
function transport(run) {
  const left = {};
  const spend = (pool) => (left[pool].remaining >= MIN_POINTS ? null
    : failure('rate-limit', `only ${left[pool].remaining} of this hour's GitHub requests are left (the tool keeps ${MIN_POINTS}); they return at ${left[pool].resetAt}`));

  function graphql(query, variables, { allowMissing = false } = {}) {
    const stop = spend('graphql');
    if (stop) return stop;
    const fields = Object.entries(variables).filter(([, v]) => v !== null && v !== undefined)
      .flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', `${k}=${v}`]);
    const answer = run(['api', 'graphql', '-f', `query=${query}`, ...fields]);
    const body = attempt(() => JSON.parse(answer.ok ? answer.value : answer.stdout));
    const errors = body.ok ? body.value?.errors ?? [] : [];
    const usable = body.ok && body.value?.data?.repository && (errors.length === 0 || (allowMissing && errors.every((e) => e.type === 'NOT_FOUND')));
    if (!usable) return explain(errors.length ? errors.map((e) => `${e.type ?? ''} ${e.message ?? ''}`).join('; ') : answer.ok ? 'an answer that cannot be read' : answer.error);
    const limit = body.value.data.rateLimit;
    left.graphql = limit ? { remaining: limit.remaining, resetAt: limit.resetAt } : { ...left.graphql, remaining: left.graphql.remaining - 1 };
    return ok(body.value.data.repository);
  }
  function rest(route, jq) {
    const stop = spend('core');
    if (stop) return stop;
    left.core.remaining -= 1;
    const answer = run(['api', route, '--jq', jq]);
    if (!answer.ok) return explain(answer.error);
    const body = attempt(() => JSON.parse(answer.value));
    return body.ok ? body : explain('an answer that cannot be read');
  }
  /** Follow a connection from `after` until it ends or `done(nodes so far)` says so: { nodes, ended }. */
  function pages(query, variables, pick, { after = null, done = () => false } = {}) {
    const nodes = [];
    for (let cursor = after; ;) {
      const answer = graphql(query, { ...variables, after: cursor });
      if (!answer.ok) return answer;
      const connection = pick(answer.value);
      if (!connection) return failure('failed', 'GitHub no longer has a commit or pull request that it listed a moment ago; run sync again');
      nodes.push(...nodesOf(connection));
      if (!connection.pageInfo.hasNextPage) return ok({ nodes, ended: true });
      if (done(nodes)) return ok({ nodes, ended: false });
      cursor = connection.pageInfo.endCursor;
    }
  }

  const limit = run(['api', 'rate_limit']);
  if (!limit.ok) return explain(limit.error);
  const resources = attempt(() => JSON.parse(limit.value).resources);
  for (const pool of ['graphql', 'core']) {
    const found = resources.ok ? resources.value?.[pool] : null;
    if (!Number.isInteger(found?.remaining)) return explain('an answer that cannot be read');
    left[pool] = { remaining: found.remaining, resetAt: new Date(found.reset * 1000).toISOString() };
  }

  return ok({ graphql, rest, pages });
}

const names = (repo) => ({ owner: repo.split('/')[0], name: repo.split('/')[1] });
const pullsFrom = (repo) => (nodes) => nodes.map((n) => readPull(n, repo));

/**
 * Connect to GitHub. `run` takes an argument list for `gh` and returns a Result of its output. Every call of the client
 * returns a Result; a failed one has a `kind`.
 */
export function connect(run) {
  const opened = transport(run);
  if (!opened.ok) return opened;
  const { graphql, rest, pages } = opened.value;
  return ok({
    /** Every open pull request, with the first page of its files. */
    openPulls(repo) {
      const read = pages(QUERIES.open, names(repo), (r) => r.pullRequests);
      return read.ok ? ok(pullsFrom(repo)(read.value.nodes)) : read;
    },
    /** Pull requests updated at or after `since`, newest first, at most about `max`: { pulls, complete }. */
    recentPulls(repo, since, max) {
      const passed = (nodes) => since !== null && nodes.at(-1).updatedAt < since;
      const read = pages(QUERIES.recent, names(repo), (r) => r.pullRequests, { done: (nodes) => nodes.length >= max || passed(nodes) });
      if (!read.ok) return read;
      const { nodes, ended } = read.value;
      return ok({ pulls: pullsFrom(repo)(nodes), complete: ended || passed(nodes) });
    },
    /** Pull requests by number. A number GitHub does not know as a pull request is left out. */
    pullsByNumber(repo, numbers) {
      const pulls = [];
      for (let i = 0; i < numbers.length; i += NUMBER_BATCH) {
        const batch = numbers.slice(i, i + NUMBER_BATCH);
        const answer = graphql(byNumbers(batch.length), { ...names(repo), ...Object.fromEntries(batch.map((n, j) => [`n${j}`, n])) }, { allowMissing: true });
        if (!answer.ok) return answer;
        pulls.push(...pullsFrom(repo)(batch.map((_, j) => answer.value[`p${j}`]).filter(Boolean)));
      }
      return ok(pulls);
    },
    /** The pull request with the unread pages of its files or commits added. */
    completePull(repo, pull, what) {
      if (!pull.more[what]) return ok(pull);
      const enough = (nodes) => what === 'files' && nodes.length + 100 >= MAX_FILES;
      const read = pages(QUERIES[what], { ...names(repo), number: pull.number }, (r) => r.pullRequest?.[what], { after: pull.more[what], done: enough });
      if (!read.ok) return read;
      const extra = read.value.nodes.map((n) => (what === 'files' ? n.path : sha(n.commit?.oid))).filter(Boolean);
      return ok({ ...pull, [what]: [...pull[what], ...extra], wholeRepo: pull.wholeRepo || !read.value.ended, more: { ...pull.more, [what]: null } });
    },
    /** All branches with their newest commits: { name: sha }. */
    branches(repo) {
      const read = pages(QUERIES.branches, names(repo), (r) => r.refs, { done: (nodes) => nodes.length >= MAX_BRANCHES });
      if (!read.ok) return read;
      if (!read.value.ended) return failure('failed', `the repository has more than ${MAX_BRANCHES} branches`);
      return ok(Object.fromEntries(read.value.nodes.filter((n) => sha(n.target?.oid)).map((n) => [n.name, n.target.oid])));
    },
    /** Published releases, oldest first: [{ tag, sha, at }]. */
    releases(repo) {
      const answer = graphql(QUERIES.releases, names(repo));
      if (!answer.ok) return answer;
      const published = nodesOf(answer.value.releases).filter((r) => !r.isDraft && r.publishedAt && sha(r.tagCommit?.oid));
      return ok(published.map((r) => ({ tag: r.tagName, sha: r.tagCommit.oid, at: r.publishedAt })).sort((a, b) => (a.at < b.at ? -1 : 1)));
    },
    /** Commits of a branch from its newest one back to a date: { commits: [{ sha, message }], complete }. */
    history(repo, tip, since, max) {
      const read = pages(QUERIES.history, { ...names(repo), commit: tip, since }, (r) => r.object?.history, { done: (nodes) => nodes.length >= max });
      return read.ok ? ok({ commits: read.value.nodes.map((n) => ({ sha: n.oid, message: String(n.message) })), complete: read.value.ended }) : read;
    },
    /** What `to` has beyond `from`: { forward, commits, complete }. `forward` is false when `from` is no ancestor of `to`. */
    advance(repo, from, to, max) {
      const commits = [];
      for (let page = 1; ; page += 1) {
        const read = rest(`repos/${repo}/compare/${from}...${to}?per_page=100&page=${page}`,
          '{status: .status, ahead: .ahead_by, commits: [.commits[] | {sha: .sha, message: .commit.message}]}');
        if (!read.ok) return read.kind === 'not-found' ? ok({ forward: false, commits: [], complete: false }) : read;
        const { status, ahead } = read.value;
        if (!['ahead', 'identical'].includes(status)) return ok({ forward: false, commits: [], complete: false });
        commits.push(...read.value.commits);
        if (commits.length >= ahead) return ok({ forward: true, commits, complete: true });
        if (read.value.commits.length === 0 || commits.length >= max) return ok({ forward: true, commits, complete: false });
      }
    },
    /** True when the commit is in the history that ends at `tip`. */
    contains(repo, commit, tip) {
      if (commit === tip) return ok(true);
      // Page 2 leaves out the list of changed files, which this question does not need.
      const read = rest(`repos/${repo}/compare/${commit}...${tip}?per_page=1&page=2`, '{status: .status}');
      if (!read.ok) return read.kind === 'not-found' ? ok(false) : read;
      return ok(['ahead', 'identical'].includes(read.value.status));
    },
  });
}
