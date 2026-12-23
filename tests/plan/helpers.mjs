// Shared test helpers (not a test file).
import '../quiet-git.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// No test may ask GitHub, not even by accident: with this the tool never starts gh, here and in every child process.
process.env.IMPERIUM_PLAN_OFFLINE = '1';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TOOLS = path.join(REPO_ROOT, 'plugins', 'imperium-tools', 'tools');

export function makeTmp(prefix = 'imperium-tools-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best effort: a busy Windows handle only leaves a temp folder behind */
  }
}
