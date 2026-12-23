// Agents that go on reporting while root publishes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { git, good } from './live-helpers.mjs';
import { answerTo, BRANCH, makePublishWorld, note, STEPS, tip } from './publish-helpers.mjs';
import { LONG } from './shared-helpers.mjs';

test('S3.1 an edit made at any step of publish is in this batch or in the next, never lost', async (t) => {
  const w = makePublishWorld(t, STEPS.map((_, i) => ({ id: `N${i}` })));
  const seen = [];
  for (const [i, step] of STEPS.entries()) {
    note(w, 'N0', `round ${i}`);
    let edit;
    const r = w.good([], { onStep: (name) => { if (name === step) edit = w.start(w.code, ['set', `N${i}`, '--note', `<at ${i}>`, '--plan', '@roadmap', '--as', 'root']); } });
    good(await edit);
    assert.match(w.file(`N${i}`), new RegExp(`<at ${i}>`), step);
    seen.push(git(w.repo, 'show', `${r.commit}:docs/roadmap/nodes/n${i}.json`).includes(`<at ${i}>`));
  }
  assert.ok(seen.slice(2).every((x) => !x), 'an edit after the comparison waits for the next batch');
  const end = w.good();
  assert.deepEqual(w.at(w.repo, end.commit), w.onDisk());
  STEPS.forEach((_, i) => assert.match(git(w.repo, 'show', `${tip(w)}:docs/roadmap/nodes/n${i}.json`), new RegExp(`<at ${i}>`)));
});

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
    // Not w.asks: the agents go on writing, so the files do not stay as they were.
    const question = batches % 3 === 1 ? w.publish() : null;
    if (question) assert.deepEqual(question.data?.ids, ['THEIRS'], question.error);
    const r = await w.startPublish({}, 0, question ? answerTo(question, 'main') : []);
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
