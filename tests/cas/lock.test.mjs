// The CAS lock file: what is installed to run it is exactly two packages, and every file has a hash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const tool = new URL('../../plugins/imperium-cas/tools/cas/', import.meta.url);
const read = (name) => readFileSync(new URL(name, tool), 'utf8').replace(/\r\n/g, '\n');
const lock = read('uv.lock');

const packages = new Map(
  lock.split('\n[[package]]\n').slice(1).map((block) => [/^name = "([^"]+)"$/m.exec(block)[1], block]),
);
const namesIn = (list) => [...list.matchAll(/\{ name = "([^"]+)"/g)].map((match) => match[1]);
/** The runtime dependencies of one package: its `dependencies` list, never a development group. */
const dependencies = (name) => namesIn(/^dependencies = \[\n([\s\S]*?)\n\]$/m.exec(packages.get(name))?.[1] ?? '');

const closure = (name, seen = new Set()) => {
  for (const next of dependencies(name)) {
    if (seen.has(next)) continue;
    seen.add(next);
    closure(next, seen);
  }
  return seen;
};

test('the runtime closure of the lock is exactly sympy and mpmath', () => {
  assert.deepEqual([...closure('imperium-cas')].sort(), ['mpmath', 'sympy']);
});

test('the project declares the same two, pinned', () => {
  const declared = /^dependencies = \[\n([\s\S]*?)\n\]$/m.exec(read('pyproject.toml'))[1];
  assert.deepEqual([...declared.matchAll(/"([^"]+)"/g)].map((match) => match[1]), ['sympy==1.14.0', 'mpmath==1.3.0']);
});

test('every file in the lock has a sha256 hash', () => {
  const files = lock.match(/\burl = "[^"]*"[^\n}]*/g) ?? [];
  assert.ok(files.length > packages.size);
  for (const file of files) assert.match(file, /, hash = "sha256:[0-9a-f]{64}"/);
  for (const [name, block] of packages) {
    if (name !== 'imperium-cas') assert.match(block, /^(sdist = |wheels = \[)/m, name);
  }
});
