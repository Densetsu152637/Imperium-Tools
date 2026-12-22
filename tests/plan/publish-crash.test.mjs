// A publisher that dies while it compares and commits. The later steps are in a file of their own, so both run side by side.
import { test } from 'node:test';
import { killRounds, STEPS } from './publish-helpers.mjs';

test('S3.3 after a publisher was killed at any step, the next one succeeds and nothing is lost or doubled: first half', (t) => killRounds(t, STEPS.slice(0, STEPS.length / 2)));
