// The report runs when started through a link, as an installed or linked plugin folder may be.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOLS = fileURLToPath(new URL('../../plugins/imperium-tools/tools', import.meta.url));

test('started through a linked folder it still runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'tools');
  symlinkSync(TOOLS, link, 'junction');
  const result = spawnSync(process.execPath, [join(link, 'usage-report.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^usage: /);
});
