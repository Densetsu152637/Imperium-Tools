// A publisher that dies while it writes, pushes or opens the pull request.
import { test } from 'node:test';
import { killRounds, STEPS } from './publish-helpers.mjs';

test('S3.3 after a publisher was killed at any step, the next one succeeds and nothing is lost or doubled: second half', (t) => killRounds(t, STEPS.slice(STEPS.length / 2)));
