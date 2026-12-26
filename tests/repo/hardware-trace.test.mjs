// A release must carry the complete offline tool. Hosted Python must discover the suite.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);

test('the hardware trace entry point and standalone presentation ship inside the plugin', () => {
  const folder = new URL('plugins/imperium-tools/tools/hw_trace/', root);
  for (const file of ['__main__.py', 'README.md', 'report.css', 'report.py', 'capture.py']) {
    assert.ok(existsSync(new URL(file, folder)), file);
  }
});

test('the hosted Python job explicitly discovers the hardware trace suite', () => {
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const pythonJob = workflow.split('\n  python:')[1]?.split('\n  gate:')[0];
  assert.match(pythonJob, /python -B -m unittest discover -s \.\.\/\.\.\/\.\.\/\.\.\/tests\/hw_trace\b/);
});
