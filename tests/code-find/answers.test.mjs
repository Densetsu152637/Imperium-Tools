// The fixture questions, answered from recorded engine output everywhere and by a real ast-grep where there is one.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnEngine } from '../../plugins/imperium-tools/tools/code-find/engine.mjs';
import { brief, CASES } from './cases.mjs';
import { ask, FIXTURES, realEngine } from './support.mjs';

const check = (fixture, question, expected, options) => {
  const { code, out, error } = ask(join(FIXTURES, fixture), question, options);
  assert.equal(code, 0, error || out);
  const { command, results } = JSON.parse(out);
  assert.deepEqual(results.map((result) => brief(command, result)).sort(), [...expected].sort());
};

for (const [fixture, question, expected] of CASES) {
  test(`recorded: ${fixture}: ${question}`, () => check(fixture, question, expected, {}));
}

const program = realEngine();
// The hosted runs fetch the program and say so: there a missing one is a failure, never a skip.
const skip = program || process.env.IMPERIUM_REQUIRE_AST_GREP ? false : 'no ast-grep on this machine (set IMPERIUM_AST_GREP or put it on PATH)';
for (const [fixture, question, expected] of CASES) {
  test(`live: ${fixture}: ${question}`, { skip }, () => check(fixture, question, expected, { exec: spawnEngine, program }));
}
