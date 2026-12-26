// Writes recorded.json from a real ast-grep run over the fixtures: node tests/code-find/record.mjs
// Run it after changing a rule, a fixture or the tested ast-grep version.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathSlashes } from '../../plugins/imperium-tools/tools/code-find/repository-path.mjs';
import { spawnEngine } from '../../plugins/imperium-tools/tools/code-find/engine.mjs';
import { CASES } from './cases.mjs';
import { ask, FIXTURES, keyOf, realEngine, RECORDING } from './support.mjs';

const program = realEngine();
if (!program) throw new Error('ast-grep is needed to record.');
const recorded = {};
const portableOutput = (command, stdout) => {
  if (command !== 'scan' && command !== 'outline') return stdout.replaceAll('\r', '');
  const field = command === 'scan' ? 'file' : 'path';
  const lines = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const item = JSON.parse(line);
    return JSON.stringify({ ...item, [field]: pathSlashes(item[field]) });
  });
  return lines.length ? lines.join('\n') + '\n' : '';
};
const exec = (path, args, options) => {
  const result = spawnEngine(path, args, options);
  recorded[keyOf(args, options.cwd)] = portableOutput(args[0], result.stdout);
  return result;
};
for (const [fixture, question] of CASES) ask(join(FIXTURES, fixture), question, { exec, program });
writeFileSync(RECORDING, `${JSON.stringify(recorded, null, 1)}\n`);
console.log(`recorded ${Object.keys(recorded).length} engine calls`);
