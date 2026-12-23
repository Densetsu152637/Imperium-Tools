import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

/** Create a real scratch root outside the test workspace. The caller removes it. */
export function makeContextTmp(prefix = 'doctrine-context-') {
  // Windows runners may place TEMP outside the profile, where index storage is refused.
  const parent = process.platform === 'win32' ? userInfo().homedir : tmpdir();
  return mkdtempSync(join(realpathSync.native(parent), prefix));
}
