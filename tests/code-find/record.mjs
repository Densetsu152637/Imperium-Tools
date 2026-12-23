// Writes recorded.json from a real ast-grep run over the fixtures: node tests/code-find/record.mjs
// Run it after changing a rule, a fixture or the tested ast-grep version.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnEngine } from '../../plugins/imperium-tools/tools/code-find/engine.mjs';
import { CASES } from './cases.mjs';
import { ask, FIXTURES, keyOf, realEngine, RECORDING } from './support.mjs';

const program = realEngine();
if (!program) throw new Error('ast-grep is needed to record.');
const recorded = {};
const exec = (path, args, options) => {
  const result = spawnEngine(path, args, options);
  recorded[keyOf(args, options.cwd)] = result.stdout.replaceAll('\r', '').replaceAll('\\\\', '/');
  return result;
};
for (const [fixture, question] of CASES) ask(join(FIXTURES, fixture), question, { exec, program });
writeFileSync(RECORDING, `${JSON.stringify(recorded, null, 1)}\n`);
console.log(`recorded ${Object.keys(recorded).length} engine calls`);
