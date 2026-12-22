// A small invented GitHub for tests (not a test file): repositories with a commit graph, branches, pull requests and
// releases. `run` answers the argument lists that plan/github.mjs gives to `gh`, and keeps every one in `calls`.
import { createHash } from 'node:crypto';

export const sha = (name) => createHash('sha1').update(name).digest('hex');
const clock = (n) => new Date(Date.UTC(2026, 10, 1) + n * 3600000).toISOString().replace('.000', '');

class Repo {
  constructor(name) {
    Object.assign(this, { name, commits: new Map(), branches: { main: null }, pulls: new Map(), releases: [], time: 0 });
    this.push('main', 'start');
  }

  tick() { this.time += 1; return clock(this.time); }

  /** Add a commit to a branch; `parents` adds further parents (a merge). Returns its SHA. */
  push(branch, message, parents = []) {
    const id = sha(`${this.name} ${this.commits.size} ${message}`);
    this.commits.set(id, { sha: id, message, date: this.tick(), parents: [this.branches[branch], ...parents].filter(Boolean) });
    this.branches[branch] = id;
    return id;
  }

  branch(name, from = 'main') { this.branches[name] = this.branches[from]; return this; }

  /** A pull request; its branch gets one commit. Fields override the defaults (open, ready, by the owner). */
  open(number, fields = {}) {
    const head = fields.head ?? `work-${number}`;
    this.branch(head, fields.base ?? 'main');
    const own = this.push(head, `work of ${number}`);
    this.pulls.set(number, {
      number, title: `Change ${number}`, body: '', state: 'OPEN', isDraft: false, headRefName: head, headRefOid: own, baseRefName: 'main',
      isCrossRepository: false, authorAssociation: 'OWNER', mergedAt: null, mergeCommit: null, files: [`src/${number}.ts`], commits: [own], closes: [], ...fields, updatedAt: this.tick(),
    });
    return this;
  }

  edit(number, fields) { Object.assign(this.pulls.get(number), fields, { updatedAt: this.tick() }); return this; }

  /** Merge a pull request into its base, squashed unless `how` is 'merge'. */
  merge(number, how = 'squash') {
    const p = this.pulls.get(number);
    const oid = this.push(p.baseRefName, `${p.title} (#${number})`, how === 'merge' ? [p.headRefOid] : []);
    delete this.branches[p.headRefName];
    return this.edit(number, { state: 'MERGED', mergeCommit: { oid }, mergedAt: this.commits.get(oid).date });
  }

  mergeCommit(number) { return this.pulls.get(number).mergeCommit.oid; }

  release(tagName, branch = 'main', fields = {}) {
    this.releases.unshift({ tagName, isDraft: false, publishedAt: this.tick(), tagCommit: { oid: this.branches[branch] }, ...fields });
    return this;
  }

  ancestry(tip) {
    const seen = new Set([tip]);
    for (const id of seen) for (const p of this.commits.get(id)?.parents ?? []) seen.add(p);
    return seen;
  }
}

const page = (list, after, size) => {
  const from = after ? Number(after) : 0;
  return { nodes: list.slice(from, from + size), totalCount: list.length, pageInfo: { hasNextPage: from + size < list.length, endCursor: String(from + size) } };
};

/** options: { points, core (remaining requests), pageSize, broken: { <repository>: what gh prints } , offline } */
export function fakeGitHub(options = {}) {
  const repos = new Map();
  const calls = [];
  const world = { points: 5000, core: 5000, pageSize: 100, broken: {}, offline: false, ...options };
  const fail = (error, stdout = '') => ({ ok: false, error, stdout });

  const pull = (p, asked) => ({
    ...p, changedFiles: p.changedFiles ?? p.files.length,
    files: asked.includes('files(') ? page(p.files.map((path) => ({ path })), null, world.pageSize) : undefined,
    commits: asked.includes('commits(') ? page(p.commits.map((oid) => ({ commit: { oid } })), null, world.pageSize) : undefined,
    last: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    closingIssuesReferences: { nodes: p.closes.map((r) => ({ number: Number(r.split('#')[1]), repository: { nameWithOwner: r.split('#')[0] } })) },
  });

  function repository(repo, query, v) {
    const size = world.pageSize;
    const all = [...repo.pulls.values()];
    if (/ p0: /.test(query)) {
      const found = Object.entries(v).filter(([k]) => /^n\d+$/.test(k)).map(([k, n]) => [`p${k.slice(1)}`, repo.pulls.get(Number(n))]);
      const missing = found.filter(([, p]) => !p).map(([path]) => ({ type: 'NOT_FOUND', path: ['repository', path], message: 'Could not resolve to a PullRequest' }));
      return { value: Object.fromEntries(found.map(([k, p]) => [k, p ? pull(p, query) : null])), errors: missing };
    }
    if (query.includes('states: [OPEN]')) return { value: { pullRequests: page(all.filter((p) => p.state === 'OPEN').map((p) => pull(p, query)), v.after, size) } };
    if (query.includes('UPDATED_AT')) return { value: { pullRequests: page(all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map((p) => pull(p, query)), v.after, size) } };
    if (query.includes('pullRequest(number: $number)')) {
      const p = repo.pulls.get(Number(v.number));
      return { value: { pullRequest: query.includes('files(') ? { files: page(p.files.map((path) => ({ path })), v.after, size) } : { commits: page(p.commits.map((oid) => ({ commit: { oid } })), v.after, size) } } };
    }
    if (query.includes('refs(')) return { value: { refs: page(Object.entries(repo.branches).map(([name, oid]) => ({ name, target: { oid } })), v.after, size) } };
    if (query.includes('releases(')) return { value: { releases: { nodes: repo.releases } } };
    if (query.includes('history(')) {
      return { value: Object.fromEntries(Object.keys(v).filter((k) => /^c\d+$/.test(k)).map((k) => {
        const list = [...repo.ancestry(v[k])].map((id) => repo.commits.get(id)).filter((c) => c.date >= v.since).sort((a, b) => (a.date < b.date ? 1 : -1));
        return [`h${k.slice(1)}`, { history: page(list.map((c) => ({ oid: c.sha, message: c.message })), v[`a${k.slice(1)}`], size) }];
      })) };
    }
    throw new Error(`the fake does not know this query: ${query}`);
  }

  function graphql(args) {
    const v = {};
    for (let i = 2; i < args.length; i += 2) v[args[i + 1].slice(0, args[i + 1].indexOf('='))] = args[i + 1].slice(args[i + 1].indexOf('=') + 1);
    const name = `${v.owner}/${v.name}`;
    if (world.broken[name]) return fail(world.broken[name]);
    const repo = [...repos.values()].find((r) => r.name.toLowerCase() === name.toLowerCase());
    world.points -= 1;
    const rateLimit = { remaining: world.points, resetAt: '2026-12-01T01:00:00Z' };
    if (!repo) return fail('gh: Could not resolve to a Repository', JSON.stringify({ data: { rateLimit, repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] }));
    const { value, errors = [] } = repository(repo, v.query, v);
    const text = JSON.stringify({ data: { rateLimit, repository: value }, ...(errors.length ? { errors } : {}) });
    return errors.length ? fail('gh: Could not resolve to a PullRequest', text) : { ok: true, value: text };
  }

  function compare(route) {
    const [, name, from, to, query] = /^repos\/([^/]+\/[^/]+)\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?(.*)$/.exec(route);
    if (world.broken[name]) return fail(world.broken[name]);
    const repo = repos.get(name);
    if (!repo?.commits.has(from) || !repo.commits.has(to)) return fail('gh: Not Found (HTTP 404)');
    const [old, now] = [repo.ancestry(from), repo.ancestry(to)];
    const ahead = [...now].filter((c) => !old.has(c));
    const behind = [...old].filter((c) => !now.has(c));
    const status = behind.length ? (ahead.length ? 'diverged' : 'behind') : ahead.length ? 'ahead' : 'identical';
    const p = new URLSearchParams(query);
    const at = (Number(p.get('page')) - 1) * Number(p.get('per_page'));
    const commits = ahead.reverse().slice(at, at + Number(p.get('per_page'))).map((id) => ({ sha: id, message: repo.commits.get(id).message }));
    return { ok: true, value: JSON.stringify({ status, ahead: ahead.length, commits }) };
  }

  return {
    world, calls,
    repo(name) { if (!repos.has(name)) repos.set(name, new Repo(name)); return repos.get(name); },
    /** Requests that cost points: everything but the free question about the limit. */
    paid: () => calls.filter((c) => c[1] !== 'rate_limit'),
    run(args) {
      calls.push(args);
      if (world.offline) return fail('error connecting to api.github.com\ncheck your internet connection');
      if (args[1] === 'rate_limit') return { ok: true, value: JSON.stringify({ resources: { graphql: { remaining: world.points, reset: 1796086800 }, core: { remaining: world.core, reset: 1796086800 } } }) };
      return args[1] === 'graphql' ? graphql(args) : compare(args[1]);
    },
  };
}
