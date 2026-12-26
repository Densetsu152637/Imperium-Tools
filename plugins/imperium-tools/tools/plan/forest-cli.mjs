// The `forest` command: show, list and off.
import { buildOrder, dependencyEdges, filesOf, forestConfig, forestOff, hasForests, inputsOf, linksOf, membersOf } from './forest.mjs';
import { readPolicy } from './policy.mjs';
import { err, idCompare, ok, usageErr } from './result.mjs';
import { reading } from './snapshot.mjs';
import { withLock } from './store.mjs';

const one = (f, k) => f[k]?.[f[k].length - 1];
export const FOREST_USAGE = 'usage: forest show <F>|list|off --out <dir>';

export function forestStatus(list) {
  const open = list.filter((n) => n.status !== 'done');
  if (!open.length) return 'done';
  if (open.every((n) => n.status === 'in review')) return 'in review';
  if (open.some((n) => n.status === 'in progress')) return 'in progress';
  return open.some((n) => n.status === 'blocked') ? 'blocked' : 'pending';
}

function describe(state, config, forest) {
  const { plan, nodes } = state;
  const edges = dependencyEdges(plan, nodes);
  const list = buildOrder(membersOf(plan, nodes).get(forest.id), edges);
  const files = filesOf(plan, config.appendOnly);
  const waits = inputsOf(plan, nodes, list, edges);
  const links = linksOf(plan, nodes, edges);
  return {
    ...forest,
    status: forestStatus(list),
    nodes: list.map((n) => ({ id: n.id, tree: n.tree, title: n.title, status: n.status, size: n.size, security: n.security, acceptance: n.acceptance.map((a) => a.text), files: files(n) })),
    parents: [...links.get(forest.id)].map(([id, trees]) => ({ forest: id, trees: [...trees].sort(idCompare) })),
    children: [...links].filter(([, parents]) => parents.has(forest.id)).map(([id]) => id),
    inputs: [...new Set([...waits.values()].flat())].sort(idCompare),
    files: [...new Set(list.flatMap(files))].sort(),
  };
}

const describeText = (d) => [
  `${d.id}: ${d.title}`,
  `${d.status}, repo ${d.repo || 'none'}${d.pinned ? `, pinned: ${d.reason ?? ''}` : ''}${d.branch ? `, branch ${d.branch}` : ''}${d.pr ? `, pr ${d.pr}` : ''}`,
  ...d.nodes.map((n, i) => `  ${i + 1}. ${n.id} [tree ${n.tree}] ${n.status}: ${n.title}`),
  ...d.parents.map((p) => `after forest ${p.forest}, tree ${p.trees.join(', ')}`),
  d.inputs.length ? `waits for: ${d.inputs.join(', ')}` : '',
  d.files.length ? `files: ${d.files.join(', ')}` : '',
].filter(Boolean).join('\n');

function view(ctx, action, id) {
  return reading(ctx, (state) => {
    if (!hasForests(state.plan)) return err('the plan has no forests');
    const policy = readPolicy(ctx.dir, state.plan);
    if (!policy.ok) return policy;
    const config = forestConfig(policy.value);
    if (action === 'show') {
      const forest = state.plan.forests.find((x) => x.id === id);
      if (!forest) return err(`no forest ${id}`);
      const data = describe(state, config, forest);
      return ok({ text: describeText(data), data });
    }
    const members = membersOf(state.plan, state.nodes);
    const data = [...state.plan.forests].sort((a, b) => idCompare(a.id, b.id))
      .map((x) => ({ id: x.id, title: x.title, status: forestStatus(members.get(x.id)), nodes: members.get(x.id).map((n) => n.id) }));
    return ok({ text: data.map((x) => `${x.id}  ${x.status}  ${x.nodes.join(', ')}`).join('\n'), data });
  });
}

export function forestCommand(ctx, pos, f) {
  const [, action, id] = pos;
  if (action === 'show' || action === 'list') {
    if (action === 'show' && !id) return usageErr(FOREST_USAGE);
    return view(ctx, action, id);
  }
  if (action === 'off') {
    const out = one(f, 'out');
    if (!out) return usageErr('forest off needs --out <new folder>');
    return withLock(ctx.dir, () => {
      const made = forestOff(ctx.dir, out);
      return made.ok ? ok({ text: `wrote ${made.value.nodes} node(s) without forests, at schema ${made.value.schema}, to ${made.value.out}`, data: made.value }) : made;
    }, ctx);
  }
  return usageErr(FOREST_USAGE);
}
