// Coordinator inspection of primary write interruptions and of the verified paths ready for a local Git commit.
import { checkPlan } from './check.mjs';
import { recordPrimaryRepair } from './primary-audit.mjs';
import { err, ok } from './result.mjs';
import { readPlanDir, withLock } from './store.mjs';
import { forgetTransaction, hasTransaction, inspectTransaction } from './transaction.mjs';
import { canonicalBlobId, sameGraph } from './primary-git.mjs';
import { inspectPrimaryBatch, ownedFiles, storePrimaryBatch, updateGraph } from './primary-checkpoint.mjs';
import { finishPrimaryFiles, primaryFileStates, readPrimaryJournal, verifyPrimaryCopies } from './primary-files.mjs';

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
      const closed = storePrimaryBatch(site, batch.value.base, batch.value.base, batch.value.disk);
      if (!closed.ok) return closed;
    }
    return ok({ text: 'The recorded roadmap batch matches the commit on local main.', data: { verdict: 'committed', parent: site.parent, files: [] } });
  }
  const files = ownedFiles(batch.value.base, batch.value.expected);
  if (!files.length) return ok({ text: 'No primary roadmap batch or interrupted write.', data: { verdict: 'none', parent: site.parent, files } });
  for (const { name, after } of files) {
    if (after === null) continue;
    const current = canonicalBlobId(site, name, batch.value.disk.get(name));
    if (!current.ok) return current;
    if (current.value !== after) return err('Git conversion for the roadmap changed after it was saved: ' + name);
  }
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
  if (seen.journal) {
    const safe = verifyPrimaryCopies(site, seen.journal);
    if (!safe.ok) return safe;
  }
  const updates = [];
  for (const name of affected) {
    const bytes = disk.get(name);
    const canonical = bytes === undefined ? ok(null) : canonicalBlobId(site, name, bytes);
    if (!canonical.ok) return canonical;
    updates.push({ name, after: canonical.value });
  }
  const verified = inspectPrimaryBatch(site, { interrupted: affected });
  if (!verified.ok) return verified;
  if (!sameGraph(disk, verified.value.disk)) return err('the current roadmap bytes changed while verifying the repair');
  const saved = storePrimaryBatch(site, base, updateGraph(expected, updates), disk);
  if (!saved.ok) return saved;
  const audit = recordPrimaryRepair(ctx, site, seen, disk, note);
  if (!audit.ok) return err('could not record the repair in private history; the transaction is still pending: ' + audit.error);
  const closed = seen.journal ? finishPrimaryFiles(site, seen.journal) : forgetTransaction(site.dir);
  if (!closed.ok) return closed;
  return ok({
    text: 'Kept the checked primary graph and recorded its coordinator batch.',
    data: { verdict: 'kept', parent: site.parent, files: saved.value },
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
        'Review the current files and recovery copies. Retain a valid graph with repair --as root --keep-current --note <why>.',
      ].join('\n'),
      data: { verdict: 'interrupted', parent: site.parent, files: seen.value.files },
    });
  }, locked);
}
