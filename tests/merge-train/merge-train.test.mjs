import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, halves, makeMerger, parseArgs, provenance, run } from '../../plugins/imperium-tools/tools/merge-train.mjs';

const args = (...a) => parseArgs(['--repo', 'o/n', '--base', 'main', '--checkout', '.', ...a]);
const cr = (name, conclusion, status = 'completed') => ({ name, status, conclusion });

test('parseArgs reads comma lists, positionals and repeatable options', () => {
  assert.deepEqual(args('--prs', '3,1', '2').prs, [3, 1, 2]);
  assert.equal(args('1').remote, 'origin');
  assert.equal(args('1', '--dry-run').dryRun, true);
  assert.deepEqual(args('1', '--require', 'CI gate', '--require', 'x').require, ['CI gate', 'x']);
  assert.deepEqual(args('1', '--allow-author', 'a', '--allow-author', 'b').allowAuthors, ['a', 'b']);
  assert.equal(args('1', '--allow-forks').allowForks, true);
});

test('parseArgs refuses bad input', () => {
  assert.throws(() => args(), /at least one PR/);
  assert.throws(() => args('1', '1'), /duplicate/);
  assert.throws(() => args('--prs', 'x'), /not a PR number/);
  assert.throws(() => args('1', '--timeout-min', '0'), /positive/);
  assert.throws(() => parseArgs(['--repo', 'bad', '--base', 'main', '--checkout', '.', '1']), /--repo/);
  assert.throws(() => parseArgs(['--repo', 'o/n', '--base', 'train/x', '--checkout', '.', '1']), /--base/);
  assert.throws(() => parseArgs(['--repo', 'o/n', '--base', '-x', '--checkout', '.', '1']), /--base/);
  assert.throws(() => parseArgs(['--repo', 'o/n', '--base', 'a:b', '--checkout', '.', '1']), /--base/);
  assert.throws(() => args('1', '--remote', '-x'), /--remote/);
  assert.throws(() => args('1', '--remote', 'a:b'), /--remote/);
  assert.throws(() => args('1', '--admin'), /unknown argument/);
});

test('halves splits down to single PRs', () => {
  assert.deepEqual(halves([1, 2, 3]), [[1, 2], [3]]);
  assert.deepEqual(halves([1, 2]), [[1], [2]]);
  assert.deepEqual(halves([1]), [[1], []]);
});

test('classify: green needs a success, tolerates skipped, waits on incomplete runs', () => {
  assert.equal(classify([]).state, 'none');
  assert.equal(classify([cr('a', null, 'in_progress')]).state, 'pending');
  assert.equal(classify([cr('a', 'skipped'), cr('b', 'success')]).state, 'green');
  assert.equal(classify([cr('a', 'skipped'), cr('b', 'neutral')]).state, 'stopped');
  assert.equal(classify([cr('a', 'success')], [], [{ name: 'wf', status: 'queued', conclusion: null }]).state, 'pending');
});

test('classify: only failure is red; infrastructure results stop and never name a culprit', () => {
  assert.deepEqual(classify([cr('a', 'failure'), cr('c', 'success')]), { state: 'red', failed: ['a'] });
  for (const c of ['cancelled', 'action_required', 'stale', 'timed_out']) {
    const r = classify([cr('a', c), cr('c', 'success')]);
    assert.equal(r.state, 'stopped', c);
    assert.deepEqual(r.failed, []);
  }
  assert.equal(classify([cr('a', 'success')], [], [{ name: 'wf', status: 'completed', conclusion: 'action_required' }]).state, 'stopped');
});

test('classify: --require checks must be present and successful', () => {
  assert.equal(classify([cr('a', 'success')], ['CI gate']).state, 'pending');
  assert.equal(classify([cr('a', 'success'), cr('CI gate', 'success')], ['CI gate']).state, 'green');
  assert.equal(classify([cr('a', 'success'), cr('CI gate', 'failure')], ['CI gate']).state, 'red');
  assert.equal(classify([cr('a', 'success'), cr('CI gate', 'skipped')], ['CI gate']).state, 'stopped');
});

test('provenance admits same-repo PRs by the owner or an allowed author only', () => {
  const o = { repo: 'Owner/n', allowAuthors: [], allowForks: false };
  assert.equal(provenance({ isCrossRepository: false, author: { login: 'owner' } }, o), null);
  assert.match(provenance({ isCrossRepository: true, author: { login: 'owner' } }, o), /refused: provenance/);
  assert.match(provenance({ isCrossRepository: false, author: { login: 'dependabot[bot]' } }, o), /refused: provenance/);
  assert.equal(provenance({ isCrossRepository: false, author: { login: 'Helper' } }, { ...o, allowAuthors: ['helper'] }), null);
  assert.match(provenance({ isCrossRepository: false, author: { login: 'owner' } }, { ...o, allowAuthors: ['helper'] }), /refused/);
  assert.equal(provenance({ isCrossRepository: true, author: { login: 'x' } }, { ...o, allowForks: true }), null);
});

// Stubbed gh and git: `state.base` is the remote base SHA, `state.merges` the merge commits gh will report.
function harness({ base = 'B0', moveAfter = {}, fail405 = 0, parents = null, moveOnRetry = null } = {}) {
  const state = { base, calls: [], n: 0, fail405, parents: parents || {}, expectParent: null };
  const summary = { merged: [], stopped: null };
  const tryRun = (cmd, a) => {
    state.calls.push([cmd, ...a].join(' '));
    if (cmd === 'git' && a[0] === 'ls-remote') return { ok: true, out: `${state.base}\trefs/heads/main` };
    if (cmd === 'gh' && a[1] === 'merge') {
      if (state.fail405 > 0) { state.fail405--; if (moveOnRetry) state.base = moveOnRetry; return { ok: false, out: 'Base branch was modified. Review and try the merge again.' }; }
      const pr = a[2];
      state.parents[`M${pr}`] ??= state.prevBase ?? state.base;
      state.prevBase = null;
      state.last = `M${pr}`;
      state.base = moveAfter[pr] ?? `M${pr}`;
      return { ok: true, out: '' };
    }
    if (cmd === 'gh' && a[0] === 'api') return { ok: true, out: state.parents[a[1].split('/').pop()] ?? state.expectParent };
    if (cmd === 'gh' && a[1] === 'view') return { ok: true, out: JSON.stringify({ mergeCommit: { oid: `M${a[2]}` } }) };
    return { ok: false, out: 'unexpected' };
  };
  const mergeAll = makeMerger({ o: { remote: 'origin', base: 'main', repo: 'o/n', checkout: '.' }, tryRun, sleep: async () => {}, log: () => {}, summary });
  return { state, summary, mergeAll };
}
const train = (prs, baseSha = 'B0') => ({ baseSha, mergedPrs: prs, heads: Object.fromEntries(prs.map((p) => [p, `H${p}`])) });

test('merger merges in order while the base follows each merge commit', async () => {
  const h = harness();
  assert.equal(await h.mergeAll(train([1, 2])), true);
  assert.deepEqual(h.summary.merged, [1, 2]);
  assert.ok(h.state.calls.some((c) => c.includes('--match-head-commit H1')));
});

test('merger merges nothing when the base moved since the train was cut', async () => {
  const h = harness({ base: 'OTHER' });
  assert.equal(await h.mergeAll(train([1, 2])), false);
  assert.deepEqual(h.summary.merged, []);
  assert.equal(h.summary.stopped.status, 'base moved');
});

test('merger stops when someone else lands a commit between two merges', async () => {
  // Another merge lands right after PR 1: the base is no longer PR 1's merge commit.
  const h2 = harness({ moveAfter: { 1: 'INTRUDER' } });
  assert.equal(await h2.mergeAll(train([1, 2])), false);
  assert.deepEqual(h2.summary.merged, [1]);
  assert.equal(h2.summary.stopped.status, 'base moved');
  assert.deepEqual(h2.summary.stopped.notMerged, [2]);
});

test('merger retries a transient 405 and then merges', async () => {
  const h = harness({ fail405: 2 });
  assert.equal(await h.mergeAll(train([1])), true);
  assert.deepEqual(h.summary.merged, [1]);
  const h3 = harness({ fail405: 9 });
  assert.equal(await h3.mergeAll(train([1])), false);
  assert.equal(h3.summary.stopped.status, 'merge failed');
});

test('merger stops when a foreign commit landed before our squash (parent is not the tested base)', async () => {
  // The tip equals our merge commit M1, but M1's parent is FOREIGN, not B0: the combination was never tested.
  const h = harness({ parents: { M1: 'FOREIGN' } });
  assert.equal(await h.mergeAll(train([1, 2])), false);
  assert.deepEqual(h.summary.merged, [1]);
  assert.equal(h.summary.stopped.status, 'base moved');
  assert.deepEqual(h.summary.stopped.notMerged, [2]);
});

test('merger rechecks the base before a 405 retry', async () => {
  const h = harness({ fail405: 1, moveOnRetry: 'INTRUDER' });
  assert.equal(await h.mergeAll(train([1])), false);
  assert.deepEqual(h.summary.merged, []);
  assert.equal(h.summary.stopped.status, 'base moved');
});

test('classify: a completed failure is red without waiting for pending runs', () => {
  assert.deepEqual(classify([cr('a', 'failure'), cr('b', null, 'in_progress')]), { state: 'red', failed: ['a'] });
});

test('classify: completed infrastructure wins over a failed gate, pending siblings and missing required checks', () => {
  const gate = cr('CI gate', 'failure');
  const pending = cr('slow', null, 'in_progress');
  const required = ['CI gate', 'missing'];
  for (const conclusion of ['cancelled', 'action_required', 'stale', 'timed_out', 'startup_failure']) {
    const infra = cr('interrupted', conclusion);
    const stopped = { state: 'stopped', failed: [], reason: 'infrastructure result: interrupted: ' + conclusion };
    assert.deepEqual(classify([gate, pending, infra], required), stopped);
    assert.deepEqual(classify([infra, pending, gate], required), stopped);
    assert.deepEqual(classify([gate], required, [pending, infra]), stopped);
    assert.deepEqual(classify([gate], required, [infra, pending]), stopped);
    assert.deepEqual(classify([pending, infra], required), stopped);
    assert.deepEqual(classify([], required, [infra, pending]), stopped);
  }
});

test('classify: infrastructure must be completed, and a workflow failure alone cannot establish a culprit', () => {
  const reported = cr('queued', 'cancelled', 'queued');
  assert.deepEqual(classify([cr('CI gate', 'failure'), reported], [], [reported]), {
    state: 'red', failed: ['CI gate'],
  });
  assert.deepEqual(classify([cr('CI gate', 'success')], ['CI gate'], [cr('workflow', 'failure')]), {
    state: 'stopped', failed: [], reason: 'unrecognised result: workflow: failure',
  });
});

// Whole-run stub. A PR in red fails the gate, stop cancels it, and interrupted adds a cancelled job.
function runHarness({ red = [], stop = false, interrupted = false, failView = false, pending = false, prs = [1, 2, 3] } = {}) {
  const st = { base: 'B0', branch: null, fetched: null, contents: {}, shaPrs: {}, parents: {}, branches: new Set(), remote: new Set(), log: [] };
  const info = (n) => JSON.stringify({ number: n, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: `H${n}`, isCrossRepository: false, author: { login: 'o' } });
  const handle = (cmd, a) => {
    st.log.push([cmd, ...a].join(' '));
    if (cmd === 'git') {
      const [c] = a;
      if (c === 'rev-parse') {
        if (a[1] === '--is-inside-work-tree') return 'true';
        if (a[1] === 'FETCH_HEAD') return st.fetched;
        if (a[1] === 'origin/main') return st.base;
        if (a[1] === 'HEAD') {
          if (!st.branch) return 'S0';
          const sha = `T-${st.branch.replaceAll('/', '_')}-${(st.contents[st.branch] || []).join('')}`;
          st.shaPrs[sha] = [...(st.contents[st.branch] || [])];
          return sha;
        }
      }
      if (c === 'status' || c === 'fetch') { if (c === 'fetch' && a[3]?.startsWith('refs/pull/')) st.fetched = `H${a[3].split('/')[2]}`; return ''; }
      if (c === 'remote') return 'https://github.com/o/n.git';
      if (c === 'symbolic-ref') return 'work';
      if (c === 'switch') {
        if (a[1] === '-C') { st.branch = a[2]; st.contents[a[2]] = []; st.branches.add(a[2]); } else st.branch = null;
        return '';
      }
      if (c === 'merge') { st.contents[st.branch].push(Number(st.fetched.slice(1))); return ''; }
      if (c === 'branch') { st.branches.delete(a[2]); return ''; }
      if (c === 'push') {
        if (a[2] === '--delete') st.remote.delete(a[3].replace('refs/heads/', ''));
        else st.remote.add(a[2].split(':')[1].replace('refs/heads/', ''));
        return '';
      }
      if (c === 'ls-remote') return `${st.base}\trefs/heads/main`;
    }
    if (cmd === 'gh') {
      if (a[0] === 'pr' && a[1] === 'view') {
        if (a.includes('mergeCommit')) return JSON.stringify({ mergeCommit: { oid: `M${a[2]}` } });
        if (failView && a.includes('state,isDraft,headRefOid')) throw new Error('gh pr view exploded');
        return info(Number(a[2]));
      }
      if (a[0] === 'pr' && a[1] === 'merge') { st.parents[`M${a[2]}`] = st.base; st.base = `M${a[2]}`; return ''; }
      if (a[0] === 'api' && a[1].includes('/check-runs')) {
        const prsIn = st.shaPrs[a[1].split('/commits/')[1].split('/')[0]] || [];
        const bad = stop ? 'cancelled' : prsIn.some((p) => red.includes(p)) ? 'failure' : 'success';
        const checks = [cr('ci', bad)];
        if (interrupted && bad === 'failure') checks.push(cr('unit tests', 'cancelled'));
        return checks.map((check) => JSON.stringify(check)).join('\n');
      }
      if (a[0] === 'run' && a[1] === 'cancel') return '';
      if (a[0] === 'api' && a[1].includes('/actions/runs')) {
        const sha = new URLSearchParams(a[1].split('?')[1]).get('head_sha');
        const hasFailure = st.shaPrs[sha]?.some((pr) => red.includes(pr));
        return pending && (!interrupted || hasFailure) ? JSON.stringify({ id: 777, ...cr('slow', null, 'in_progress') }) : '';
      }
      if (a[0] === 'api') return st.parents[a[1].split('/').pop()];
    }
    throw new Error(`unexpected ${cmd} ${a.join(' ')}`);
  };
  const sh = (cmd, a) => handle(cmd, a);
  const tryRun = (cmd, a) => {
    try { return { ok: true, out: handle(cmd, a) }; } catch (e) { return { ok: false, out: e.message }; }
  };
  const o = parseArgs(['--repo', 'o/n', '--base', 'main', '--checkout', '.', '--any-check', ...prs.map(String)]);
  return { st, go: () => run(o, { sh, tryRun, sleep: async () => {} }) };
}

test('run: a red train bisects, merges the green half, names the culprit and leaves no train branches', async () => {
  const h = runHarness({ red: [3] });
  const s = await h.go();
  assert.deepEqual(s.merged, [1, 2]);
  assert.deepEqual(s.culprits.map((c) => c.pr), [3]);
  assert.deepEqual(s.notRun, []);
  assert.equal(s.error, null);
  assert.equal(h.st.branches.size, 0);
  assert.equal(h.st.remote.size, 0);
  assert.ok(h.st.log.some((l) => l.startsWith('git push origin --delete refs/heads/train/')));
});

test('run: a stopped train reports every PR as notRun and cleans up', async () => {
  const h = runHarness({ stop: true });
  const s = await h.go();
  assert.equal(s.stopped.status, 'infrastructure');
  assert.deepEqual(s.merged, []);
  assert.deepEqual(s.notRun, [1, 2, 3]);
  assert.equal(h.st.branches.size, 0);
  assert.equal(h.st.remote.size, 0);
});

test('run: a failed gate with a cancelled job stops once without cancelling runs or merging PRs', async () => {
  const h = runHarness({ red: [3], interrupted: true, pending: true });
  const s = await h.go();
  assert.equal(s.error, null);
  assert.equal(s.trains.length, 1);
  const [{ branch }] = s.trains;
  assert.deepEqual(s.stopped, {
    status: 'infrastructure',
    train: branch,
    reason: 'infrastructure result: unit tests: cancelled',
    notMerged: [1, 2, 3],
  });
  assert.deepEqual(s.merged, []);
  assert.deepEqual(s.culprits, []);
  assert.deepEqual(s.notRun, [1, 2, 3]);
  assert.ok(!h.st.log.some((line) => line.startsWith('gh run cancel ')));
  assert.ok(!h.st.log.some((line) => line.startsWith('gh pr merge ')));
  assert.ok(h.st.log.includes('git push origin --delete refs/heads/' + branch));
  assert.equal(h.st.branches.size, 0);
  assert.equal(h.st.remote.size, 0);
});

test('run: an error after preflight lands in summary.error, with cleanup, instead of throwing', async () => {
  const h = runHarness({ red: [3], failView: true });
  const s = await h.go();
  assert.match(s.error, /gh pr view exploded/);
  assert.equal(h.st.branches.size, 0);
  assert.equal(h.st.remote.size, 0);
});

test('run: an early red cancels unfinished workflow runs before bisecting', async () => {
  const h = runHarness({ red: [1], pending: true, prs: [1] });
  const s = await h.go();
  assert.deepEqual(s.culprits.map((c) => c.pr), [1]);
  assert.ok(h.st.log.includes('gh run cancel 777 --repo o/n'));
});
