// Audit the exact worktree revisions kept by an explicit primary repair.
import { appendHistory, readHistory } from './history.mjs';
import { labelOf } from './plan-git.mjs';
import { localGit } from './primary-git.mjs';
import { ok } from './result.mjs';
import { nodeRevision } from './revision.mjs';
import { slug } from './store.mjs';

function lastAudit(dir) {
  const { lines } = readHistory(dir).value;
  const nodes = new Map(lines.flatMap((line) => line.nodes.filter((node) => !node.fields.includes('announcedPr'))
    .map((node) => ['nodes/' + slug(node.id) + '.json', node])));
  return { lines, nodes };
}

function recoveredNode(site, name, bytes, prior) {
  const relative = name.slice(site.qualify('').length);
  const known = prior.get(relative);
  const original = !bytes && !known ? localGit(site.top, ['show', site.parent + ':' + name]).value : undefined;
  const id = known?.id ?? labelOf(relative, bytes, original ? Buffer.from(original) : undefined);
  return { id, fields: ['recovered'], before: known?.after ?? null, after: bytes ? nodeRevision(bytes) : null };
}

/** A failed or repeated repair leaves the same audit identity, so retries can finish the journal without duplicate entries. */
export function recordPrimaryRepair(ctx, site, seen, disk, note) {
  const { lines, nodes: prior } = lastAudit(site.dir);
  const changed = seen.files.filter(({ state }) => state !== 'before');
  const planName = site.qualify('plan.json');
  const nodes = changed.filter(({ name }) => name !== planName)
    .map(({ name }) => recoveredNode(site, name, disk.get(name), prior));
  const plan = changed.some(({ name }) => name === planName) ? { plan: ['recovered'], planAfter: nodeRevision(disk.get(planName)) } : {};
  const identity = [site.parent, seen.journal?.scratch ?? null, seen.files.map(({ name }) => name),
    nodes.map(({ id, after }) => [id, after]), plan.planAfter ?? null, note];
  const repair = nodeRevision(JSON.stringify(identity));
  if (lines.some((line) => line.repair === repair)) return ok(null);
  return appendHistory(site.dir, { v: 1, at: ctx.now.toISOString(), ...ctx.who, command: 'repair', repair, note, nodes, ...plan });
}
