// The repository's scripts run when started through a link (as from the macOS temp folder), and empty release notes fail.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const node = (script, args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '', ...env } });

test('each script still does its work when started through a link', (t) => {
  const link = join(temp(t), 'repo');
  symlinkSync(repository, link, 'junction');
  const usage = node(join(link, 'scripts/check-repo.mjs'), ['--unknown']);
  assert.equal(usage.status, 2);
  const notes = node(join(link, 'scripts/check-repo/release.mjs'), ['0.0.0']);
  assert.equal(notes.status, 1);
  assert.match(notes.stderr, /release/);
  const gate = node(join(link, '.github/ci-scope.mjs'), ['gate'], { NEEDS: '{}' });
  assert.equal(gate.status, 1);
  assert.match(gate.stdout, /gate failed/);
});

test('release notes with no entry, or still unreleased, fail and print nothing to publish', (t) => {
  const root = temp(t);
  mkdirSync(join(root, 'scripts'));
  cpSync(join(repository, 'scripts/check-repo'), join(root, 'scripts/check-repo'), { recursive: true });
  for (const block of ['### 1.2.3\n\n#### Added\n\n### 1.2.2\n\n- Older.\n', '### 1.2.3 (unreleased)\n\n- An entry.\n']) {
    writeFileSync(join(root, 'CHANGELOG-1.2.md'), `# Changelog 1.2\n\n${block}`);
    const result = node(join(root, 'scripts/check-repo/release.mjs'), ['1.2.3']);
    assert.equal(result.status, 1, block);
    assert.equal(result.stdout, '', block);
  }
});

test('the release check also refuses an empty notes file', () => {
  const workflow = readFileSync(join(repository, '.github/workflows/release-check.yml'), 'utf8');
  assert.match(workflow, /release-notes\.md"\r?\n\s+test -s "\$out\/release-notes\.md" \|\| \{ [^}]*exit 1; \}/);
});
