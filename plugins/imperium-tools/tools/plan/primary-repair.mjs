// Coordinator inspection of primary write interruptions and of the verified paths ready for a local Git commit.
import { checkPlan } from './check.mjs';
import { appendHistory } from './history.mjs';
import { err, ok } from './result.mjs';
import { readPlanDir, withLock } from './store.mjs';
import { forgetTransaction, hasTransaction, inspectTransaction } from './transaction.mjs';
import { blobId, cleanGraph } from './primary-git.mjs';
import { inspectPrimaryBatch, ownedFiles, storePrimaryBatch, updateGraph } from './primary-checkpoint.mjs';
import { finishPrimaryFiles, primaryFileStates, readPrimaryJournal } from './primary-files.mjs';

function inspectJournal(site) {
  const primary = readPrimaryJournal(site);
  if (!primary.ok) return primary;
  if (primary.value) {
    const states = primaryFileStates(site, primary.value);
    return states.ok ? ok({ journal: primary.value, files: states.value }) : states;
  }
  const legacy = inspectTransaction(site.dir);
  return legacy.ok ? ok({ journal: null, files: legacy.value.files.map(({ path, state, temp }) => ({
    name: site.qualify(path), state, ...(temp === null ? {} : { candidate: temp }),
  })) }) : legacy;
}

function readyBatch(site, keep) {
  const batch = inspectPrimaryBatch(site);
  if (!batch.ok) return batch;
  if (batch.value.previous) {
    if (keep) {
      const closed = storePrimaryBatch(site, batch.value.base, batch.value.base);
      if (!closed.ok) return closed;
    }
    return ok({ text: 'The recorded roadmap batch matches the commit on local main.', data: { verdict: 'committed', parent: site.parent, files: [] } });
  }
  const files = ownedFiles(batch.value.base, batch.value.expected);
  if (!files.length) return ok({ text: 'No primary roadmap batch or interrupted write.', data: { verdict: 'none', parent: site.parent, files } });
  return ok({
    text: ['The verified primary roadmap batch is ready for a coordinator commit.', ...files.map(({ name }) => name)].join('\n'),
    data: { verdict: 'batch', parent: site.parent, files },
  });
}

function keepInterrupted(ctx, site, seen, note) {
  const affected = new Set(seen.files.map(({ name }) => name));
  const batch = inspectPrimaryBatch(site, { interrupted: affected });
  if (!batch.ok) return batch;
  const graph = readPlanDir(site.dir);
  if (!graph.ok) return graph;
  const problem = checkPlan(graph.value).find(({ level }) => level === 'error');
  if (problem) return err('the current primary roadmap does not pass check: ' + problem.message);
  const { base, expected, disk } = batch.value;
  const updates = [...affected].map((name) => {
    const bytes = disk.get(name);
    const prior = expected.get(name);
    const matches = bytes && prior && cleanGraph(new Map([[name, bytes]]), new Map([[name, prior]]), site.parent);
    return { name, after: !bytes ? null : matches ? prior : blobId(bytes, site.parent) };
  });
  const saved = storePrimaryBatch(site, base, updateGraph(expected, updates));
  if (!saved.ok) return saved;
  const closed = seen.journal ? finishPrimaryFiles(site, seen.journal) : forgetTransaction(site.dir);
  if (!closed.ok) return closed;
  const audit = appendHistory(site.dir, { v: 1, at: ctx.now.toISOString(), ...ctx.who, command: 'repair', nodes: [], note });
  return ok({
    text: 'Kept the checked primary graph and recorded its coordinator batch.',
    data: { verdict: 'kept', parent: site.parent, files: saved.value },
    ...(audit.ok ? {} : { notes: ['The repair was kept, but its audit line could not be written: ' + audit.error] }),
  });
}

/** Inspect a pending primary write, or explicitly accept its current validated graph under the same writer lock. */
export function repairPrimary(ctx, keep, note) {
  const locked = { ...ctx, keepTransaction: true };
  return withLock(ctx.dir, () => {
    const pinned = locked.primaryCommit;
    if (!pinned?.ok) return pinned ?? err('the primary roadmap writer lock is missing');
    const site = pinned.value;
    if (!hasTransaction(site.dir)) return readyBatch(site, keep);
    const seen = inspectJournal(site);
    if (!seen.ok) return err('inspect the primary roadmap transaction before clearing it: ' + seen.error);
    if (keep) return keepInterrupted(ctx, site, seen.value, note);
    return ok({
      text: [
        ...seen.value.files.map(({ name, state, original, candidate }) =>
          [name + ': ' + state, ...(original ? ['original at ' + original] : []), ...(candidate ? ['candidate at ' + candidate] : [])].join('; ')),
        'Review the current files and recovery copies. Retain a valid graph with repair --keep-current --note <why>.',
      ].join('\n'),
      data: { verdict: 'interrupted', parent: site.parent, files: seen.value.files },
    });
  }, locked);
}
