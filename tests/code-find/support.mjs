// Shared by the tests and by record.mjs: running the tool, the recorded engine and finding a real one.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { locate } from '../../plugins/imperium-tools/tools/code-find/engine.mjs';
import { main } from '../../plugins/imperium-tools/tools/code-find.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(HERE, 'fixtures');
export const RECORDING = join(HERE, 'recorded.json');

/** The real program, from IMPERIUM_AST_GREP or PATH; null where there is none, as on the hosted runners. */
export const realEngine = () => {
  try {
    return locate({ env: process.env, cwd: process.cwd() });
  } catch {
    return null;
  }
};

/** The engine arguments without the two files of the tool itself, whose places differ from machine to machine. */
export const keyOf = (args, cwd) => JSON.stringify([basename(cwd), ...args.filter((arg, index) => !['-c', '--outline-rules'].includes(args[index - 1]))]);

export const replay = () => {
  const recorded = existsSync(RECORDING) ? JSON.parse(readFileSync(RECORDING, 'utf8')) : {};
  return (program, args, { cwd }) => {
    const inlineIndex = args.indexOf('--inline-rules') + 1;
    const rules = inlineIndex ? args[inlineIndex].split('\n---\n') : [];
    const legacy = rules.filter((rule) => JSON.parse(rule).id !== 'pathmod-Rust');
    const original = inlineIndex && legacy.length !== rules.length ? args.with(inlineIndex, legacy.join('\n---\n')) : args;
    // The fixture recordings predate coverage queries. Live tests exercise both new rules.
    const coverage = rules.length && rules.every((rule) => JSON.parse(rule).id.startsWith('gap-'));
    const stdout = recorded[keyOf(args, cwd)] ?? recorded[keyOf(original, cwd)] ?? (coverage ? '' : undefined);
    if (stdout === undefined) throw new Error('no recording for this engine call: run tests/code-find/record.mjs');
    return { status: 0, stdout, stderr: '' };
  };
};

/** Runs the tool on a folder. Without a real program the recorded output answers. */
export const ask = (root, question, { exec = replay(), program = process.execPath, json = true, extra = [] } = {}) => {
  const [command, ...rest] = question.split(' ');
  const flags = json ? ['--json', '--limit', '0'] : [];
  return main([command, rest.join(' '), '--root', root, '--ast-grep', program, ...flags, ...extra], { env: {}, exec });
};
