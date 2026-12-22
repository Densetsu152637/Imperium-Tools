// Publishing while things go wrong or go on: a publisher that dies, and agents that never stop reporting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { git, good } from './live-helpers.mjs';
import { BRANCH, makePublishWorld, STEPS } from './publish-helpers.mjs';
import { items, LONG } from './shared-helpers.mjs';

const ABC = [{ id: 'A', acceptance: items('A', 2) }, { id: 'B' }, { id: 'C' }];
const tip = (w) => git(w.remote, 'rev-parse', BRANCH);
const note = (w, id, text) => good(w.root('set', id, '--note', text));

for (const step of STEPS) {
  test(`S3.3 after a publisher was killed at "${step}", the next one succeeds and nothing is lost or doubled`, (t) => {
    const w = makePublishWorld(t, ABC);
    note(w, 'A', 'mine');
    w.editUp('B', { title: 'theirs' });
    const killed = w.killAt(step);
    assert.equal(killed.stdout, '', killed.stderr);
    assert.ok(killed.locks >= 1, 'it held its lock when it died');
    note(w, 'C', 'after the crash');
    const r = w.good();
    assert.deepEqual([JSON.parse(w.file('B')).title, JSON.parse(w.file('A')).notes, JSON.parse(w.file('C')).notes], ['theirs', 'mine', 'after the crash']);
    assert.deepEqual([w.at(w.repo, r.commit), tip(w), w.gh().pulls.length], [w.onDisk(), r.commit, 1]);
    assert.equal(git(w.liveDir, 'rev-parse', 'HEAD'), git(w.remote, 'rev-parse', 'main'));
    assert.deepEqual(good(w.root('history', '--verify')).strangers, []);
    assert.deepEqual(fs.readdirSync(path.join(w.plan, 'nodes')).filter((f) => f.endsWith('.tmp')), []);
  });
}

test('S3.1 agents report without a pause while root publishes: every edit arrives once, on disk and in the pull request', async (t) => {
  const [agents, seconds] = LONG ? [16, 60] : [4, 8];
  const w = makePublishWorld(t, [...Array.from({ length: agents }, (_, i) => ({ id: `N${i}` })), { id: 'THEIRS' }]);
  const folders = Array.from({ length: agents }, (_, i) => w.claim(`N${i}`));
  const end = Date.now() + seconds * 1000;
  let edits = 0;
  let isOver = false;
  const reporting = Promise.all(folders.map(async (dir, i) => {
    const sent = [];
    for (let n = 0; Date.now() < end && n < 40; n += 1) {
      good(await w.start(dir, ['update', '--note', `<${i}.${n}>`]));
      sent.push(`<${i}.${n}>`);
      edits += 1;
    }
    return sent;
  })).finally(() => { isOver = true; });
  let batches = 0;
  for (; !isOver || batches === 0; batches += 1) {
    if (batches % 3 === 1) w.editUp('THEIRS', { title: `round ${batches}` });
    const r = await w.startPublish({}, 0);
    assert.equal(r.ok, true, r.error);
  }
  const notes = await reporting;
  const last = w.good();
  assert.deepEqual([last.strangers, last.commit === null || last.commit === tip(w)], [[], true]);
  assert.deepEqual(w.at(w.remote, BRANCH), w.onDisk());
  for (let i = 0; i < agents; i += 1) {
    const published = JSON.parse(git(w.remote, 'show', `${BRANCH}:docs/roadmap/nodes/n${i}.json`)).notes;
    assert.deepEqual([...published.matchAll(/<\d+\.\d+>/g)].map((m) => m[0]), notes[i]);
  }
  assert.equal(good(w.any('history')).filter((l) => l.command === 'update').length, edits);
  assert.equal(w.gh().pulls.length, 1);
  t.diagnostic(`${agents} agents, ${seconds} s: ${edits} edits, ${batches} publishes beside them`);
});
