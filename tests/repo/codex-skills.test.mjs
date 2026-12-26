// The Codex manifest must declare the skills folder, and every skill in it must be there for both hosts.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const plugin = new URL('../../plugins/imperium-tools/', import.meta.url);

test('the Codex manifest declares the folder that holds the skills', () => {
  const manifest = JSON.parse(readFileSync(new URL('.codex-plugin/plugin.json', plugin), 'utf8'));
  assert.equal(manifest.skills, './skills/');
  const skills = readdirSync(new URL(manifest.skills, plugin)).sort();
  assert.deepEqual(skills, ['changelog', 'code-search', 'context', 'docs', 'fresh-base', 'hardware-trace', 'merge-check', 'merge-train', 'plan', 'publish-check', 'retire', 'usage']);
  for (const skill of skills) assert.ok(existsSync(new URL(`${manifest.skills}${skill}/SKILL.md`, plugin)), skill);
});
