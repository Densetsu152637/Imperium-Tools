import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { byPreference, checkPolicy, isListed } from '../../plugins/imperium-tools/tools/plan/policy.mjs';
import { add, makePlan, must, refused } from './sync-helpers.mjs';

const plan = { repoAliases: { 'acme/api': 'acme/api', api: 'acme/api' } };
const FULL = {
  schema: 1,
  bases: { api: ['release/*', 'main'], 'acme/lib': ['main'] },
  consumes: { 'acme/api': { 'acme/lib': 'release' } },
  areas: { 'acme/api': { routes: ['src/api/routes'], db: ['src/db', 'migrations'] } },
  hot: [{ repo: 'acme/api', path: 'docs', closeOut: 'DOC-1' }],
  caps: { perRepo: { default: 8, api: 4 }, security: 2, large: 3, pendingCi: 10, localBuilds: 1 },
  priority: { 'group:core': 1, 'API-7': 2 },
};

test('a full policy is read, with repository names brought to one spelling', () => {
  const policy = must(checkPolicy(FULL, plan));
  assert.deepEqual([...policy.bases.keys()], ['acme/api', 'acme/lib']);
  assert.equal(policy.consumes.get('acme/api').get('acme/lib'), 'release');
  assert.equal(policy.caps.perRepo.repos.get('acme/api'), 4);
  assert.deepEqual(policy.areas.get('acme/api').get('db'), ['src/db', 'migrations']);
});

test('a star matches inside one path segment only, and the highest release comes first', () => {
  const policy = must(checkPolicy(FULL, plan));
  const listed = (b) => isListed(policy, 'acme/api', b);
  assert.deepEqual(['release/1.2.0', 'main', 'release/1/x', 'main2', 'xrelease/1', 'node/a'].map(listed), [true, true, false, false, false, false]);
  assert.equal(isListed(policy, 'acme/other', 'main'), false);
  assert.deepEqual(['main', 'release/1.9.0', 'release/1.10.0'].sort(byPreference(policy, 'acme/api')), ['release/1.10.0', 'release/1.9.0', 'main']);
});

for (const [name, change, message] of [
  ['an unknown key', { base: {} }, /unknown key base/],
  ['another schema', { schema: 2 }, /schema must be 1/],
  ['a repository without owner', { bases: { lib: ['main'] } }, /lib is not an owner\/name/],
  ['one repository under two names', { bases: { api: ['main'], 'acme/api': ['dev'] } }, /already listed/],
  ['a pattern that lists every branch', { bases: { api: ['*'] } }, /not a branch name or pattern/],
  ['a branch name that looks like an option', { bases: { api: ['--all'] } }, /not a branch name or pattern/],
  ['an unknown way to consume', { consumes: { api: { 'acme/lib': 'maybe' } } }, /"merged" or "release"/],
  ['an unknown cap', { caps: { agents: 3 } }, /caps: unknown key agents/],
  ['a hot entry with a typo', { hot: [{ repo: 'api', path: 'docs', closeout: 'X' }] }, /unknown key closeout/],
  ['a priority that is no number', { priority: { 'API-7': 'high' } }, /must be a number/],
]) {
  test(`refuses ${name}`, () => refused(checkPolicy({ ...FULL, ...change }, plan), message));
}

test('an invalid policy stops the commands that use it, before any request', (t) => {
  const p = makePlan(t, [add('DB-3')]);
  for (const text of ['{ "schema": 1, "typo": 1 }', 'not json']) {
    fs.writeFileSync(path.join(p.dir, 'policy.json'), text);
    for (const args of [['sync'], ['ready'], ['complete', 'DB-3', '--prs', 'acme/api#1'], ['accept', 'DB-3', '--title-covered', 'yes']]) refused(p.go(...args), /policy\.json/);
  }
  assert.equal(p.github.calls.length, 0);
});
