#!/usr/bin/env node
// `PreToolUse` for shell commands that call cas.mjs: the raw line must already be one harmless call.
import { readFileSync } from 'node:fs';
import { answer } from './node/hook.mjs';

try {
  const found = answer(JSON.parse(readFileSync(0, 'utf8')));
  if (found) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...found } })}\n`);
} catch {
  // Exit status 2 refuses the command in both hosts.
  process.stderr.write('the calculator hook failed, so the command was not run\n');
  process.exitCode = 2;
}
