// A small model of a live plan, its target branch and our pull request, to try the decision of publish with random events
// (not a test file). Every edit gets a content of its own, so it can always be told where a content came from. The model
// follows two promises, and it knows nothing of how the decision is made:
//   1. a content that somebody reverted or deleted on the target branch never comes back, unless root chose it;
//   2. an edit of the live plan, or a decision of root, never disappears without a conflict.
// And one more, or a decision that always stops would pass: without somebody else's change there is no conflict.
import { arrivable, decide, differing } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';

export const NODES = ['A', 'B', 'C'];
const OPS = ['edit', 'edit', 'edit', 'remove', 'publish', 'publish', 'publish', 'publishFails', 'publishRace', 'publishLate', 'noPush', 'fetch', 'merge', 'merge', 'deleteBranch', 'close', 'reopen', 'foreign', 'foreign', 'revert', 'revert', 'foreignRemove', 'discard', 'discard', 'cherryPick', 'editBack'];

/** A sequence of events from a seed. Each event is data, so a sequence can be shortened and written down. */
export function sequence(seed, length = 14) {
  let state = seed * 2654435761 % 4294967296;
  const random = (n) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor(state / 65536) % n; };
  return Array.from({ length }, () => ({ op: OPS[random(OPS.length)], node: NODES[random(NODES.length)], pick: random(8), take: [undefined, 'live', 'base'][random(3)] }));
}

/**
 * Play events. Returns what broke a promise, as { at, event, message }, or null. watch(event, { live, main }) sees the two
 * plans after each event, as Map<node, content>; a missing node has none.
 */
export function play(events, decision = decide, watch = () => {}) {
  const live = new Map(NODES.map((n) => [n, { value: `${n}0`, by: 'main', time: 0 }]));
  const main = [{ files: new Map(NODES.map((n) => [n, `${n}0`])), time: 0, isOurs: false }];
  let [head, pull, next] = [0, null, 1]; // pull: { state, tip: batch }
  // As publish keeps them: the batch that ends our branch on origin (null when the branch is gone), the last such batch that
  // publish saw, and the batches made since then.
  let [branch, end, batches] = [null, null, []];
  const pushed = []; // every batch that was on origin
  // Contents that the live plan had before root changed, removed or discarded them, or took the other side instead.
  const left = new Map(NODES.map((n) => [n, new Set()]));
  const leave = (n) => left.get(n).add(live.get(n).value);
  const known = () => main.length - 1;
  const valuesOf = (from, to) => {
    const out = new Map();
    for (let i = from + 1; i <= to; i += 1) for (const n of differing(main[i - 1].files, main[i].files)) out.set(n, [...(out.get(n) ?? []), main[i].files.get(n)]);
    return out;
  };
  const commit = (change, time, isOurs = false, isRestored = false) => {
    const files = new Map(main.at(-1).files);
    change(files);
    const news = differing(files, main.at(-1).files);
    // Whoever merges a content that was there before and was replaced decides that against the target branch.
    const isBack = news.some((n) => main.some((c) => c.files.get(n) === files.get(n)));
    // What our branch is about to bring, and has not brought yet, counts as ours whoever puts it there: a content does not say
    // who wrote it. This is the one case in which root's choice stands against somebody else's identical change.
    const isFromBranch = isOurs || news.some((n) => pushed.some((b) => b.changed.has(n) && b.changed.get(n) === files.get(n) && !main.slice(b.parent + 1).some((c) => c.files.get(n) === files.get(n))));
    if (news.length) main.push({ files, time, isOurs: isOurs && !isBack, isRestored, isFromBranch });
  };
  /** Merge the pull request as Git would: only if the target branch left alone what it changes. */
  const merge = (time) => {
    if (pull?.state !== 'open') return;
    const { files, parent, changed } = pull.tip;
    const moved = differing(main[parent].files, main.at(-1).files);
    if ([...changed.keys()].some((n) => moved.includes(n) && main.at(-1).files.get(n) !== files.get(n))) return;
    commit((f) => { for (const n of changed.keys()) if (files.has(n)) f.set(n, files.get(n)); else f.delete(n); }, time, true, pull.isRestored);
    pull = { ...pull, state: 'merged' };
  };
  const mayArrive = (tip) => arrivable({ end, batches, tip, isBegun: (b) => pushed.includes(b) });
  const contents = () => new Map([...live].filter(([, l]) => l.value !== undefined).map(([n, l]) => [n, l.value]));

  function publish({ take }, time, { isPushed = true, isLocal = false, mergesFirst = false, mergesLate = false }) {
    const tip = branch;
    if (!isLocal && tip && tip !== end && !batches.includes(tip)) return null; // publish refuses a branch end that it does not know
    if (mergesFirst) merge(time - 0.5);
    const target = isLocal ? head : known();
    const mainline = valuesOf(head, target);
    const sides = { old: main[head].files, live: contents(), base: main[target].files, mainline, batches: mayArrive(tip).map((b) => ({ changed: b.changed, since: valuesOf(b.parent, head) })) };
    let r = decision(sides);
    const since = main.slice(head + 1, target + 1);
    const touched = (n, test) => since.some((c, i) => test(c) && main[head + i].files.get(n) !== c.files.get(n));
    for (const n of r.conflicts) if (!touched(n, (c) => !c.isOurs || c.isRestored)) return `conflict about ${n}, but nobody else changed it`;
    const chosen = new Set();
    if (r.conflicts.length) {
      if (!take) return null; // root looks at it later; nothing has changed
      r.conflicts.forEach((n) => chosen.add(n));
      r = decision({ ...sides, take: new Map([...chosen].map((n) => [n, take])) });
      if (r.conflicts.length) return `still a conflict about ${r.conflicts} after a decision`;
    }
    for (const n of NODES) {
      const [l, b, m] = [live.get(n), main[target].files.get(n), r.merged.get(n)];
      if (chosen.has(n)) { if (take === 'base') leave(n); live.set(n, { value: m, by: take === 'live' ? 'take' : 'main', time }); continue; }
      if (m !== l.value && m !== b) return `${n} got a content that neither side has`;
      // Promise 1. The last time that the target branch was moved away from what we would publish now.
      const at = main.findLastIndex((c, i) => i > 0 && i <= target && !c.isOurs && main[i - 1].files.get(n) !== c.files.get(n) && main.slice(0, i).some((x) => x.files.get(n) === m) && !main.slice(i, target + 1).some((x) => x.files.get(n) === m));
      if (m !== b && at > 0) {
        const isNewer = l.by !== 'main' && l.time > main[at].time;
        // Content of our own branch arrived, and root had gone on from it already. A revert by somebody else is not that.
        const isLeftBehind = main[at].isFromBranch && main[at].files.get(n) === b && left.get(n).has(b);
        if (!isNewer && !isLeftBehind) return `${n}: ${m} comes back, although somebody replaced it on the target branch`;
      }
      // Promise 2.
      if (m !== l.value) {
        const wasOnMain = (mainline.get(n) ?? []).includes(l.value);
        const isUntouched = l.value === main[head].files.get(n);
        if (!wasOnMain && !isUntouched) return `${n}: the edit ${l.value} disappears without a conflict`;
        if (l.by !== 'main' && since.some((c, i) => c.isOurs && c.time > l.time && !since.slice(i).some((x) => x.files.get(n) === l.value) && main[head + i].files.get(n) !== c.files.get(n) && c.files.get(n) !== l.value)) return `${n}: a decision against our own batch is undone without a conflict`;
        live.set(n, { value: m, by: 'main', time });
      }
    }
    // What publish does with the answer: a new batch if anything is left to publish, and the end of the finished ones.
    const files = r.merged;
    const changed = new Map(differing(main[target].files, files).map((n) => [n, files.get(n)]));
    const isStale = pull?.state === 'open' && !isLocal && differing(pull.tip.files, files).length > 0;
    if (!isLocal && tip) [end, batches] = [tip, []];
    head = target;
    if (mergesLate) merge(time + 0.5);
    if (changed.size === 0 && !isStale) return null;
    const batch = { changed, files, parent: target };
    batches.push(batch);
    if (isPushed && !isLocal) { branch = batch; pushed.push(batch); pull = { state: 'open', tip: batch }; }
    return null;
  }

  const doing = {
    edit: ({ node }, time) => { leave(node); live.set(node, { value: `${node}${next}`, by: 'edit', time }); next += 1; },
    /** Edit a node back to a content that the live plan had before. */
    editBack: ({ node, pick }, time) => { const all = [...left.get(node)].filter((v) => v !== undefined && v !== live.get(node).value); if (all.length) { leave(node); live.set(node, { value: all[pick % all.length], by: 'edit', time }); } },
    remove: ({ node }, time) => { if (live.get(node).value !== undefined) { leave(node); live.set(node, { value: undefined, by: 'edit', time }); } },
    discard: ({ node }, time) => { const value = main[head].files.get(node); if (live.get(node).value !== value) { leave(node); live.set(node, { value, by: 'discard', time }); } },
    publish: (e, time) => publish(e, time, {}),
    publishFails: (e, time) => publish(e, time, { isPushed: false }), // everything but the push
    publishRace: (e, time) => publish(e, time, { mergesFirst: true }), // merged after the look at our branch
    publishLate: (e, time) => publish(e, time, { mergesLate: true }), // merged between the comparison and the push
    noPush: (e, time) => publish(e, time, { isLocal: true }),
    fetch: () => {}, // changes only what this repository knows of the target branch, and that must not matter
    merge: (_, time) => merge(time),
    close: () => { if (pull?.state === 'open') pull = { ...pull, state: 'closed' }; },
    reopen: () => { if (pull?.state === 'closed') { pull = { ...pull, state: 'open', isRestored: branch === null }; branch = pull.tip; } }, // GitHub can bring a deleted branch back
    deleteBranch: () => { if (pull && pull.state !== 'open') branch = null; },
    foreign: ({ node }, time) => { commit((f) => f.set(node, `${node}x${next}`), time); next += 1; },
    foreignRemove: ({ node }, time) => commit((f) => f.delete(node), time),
    // Back to one of the contents that the file had on the target branch before.
    revert: ({ node, pick }, time) => {
      const earlier = main.map((c) => c.files.get(node)).filter((v, i, all) => v !== undefined && v !== main.at(-1).files.get(node) && all.indexOf(v) === i);
      if (earlier.length) commit((f) => f.set(node, earlier[Math.max(0, earlier.length - 1 - (pick % earlier.length))]), time);
    },
    // Somebody puts one file of our open pull request onto the target branch by hand.
    cherryPick: ({ node }, time) => { const v = pull?.tip.changed.get(node); if (v !== undefined) commit((f) => f.set(node, v), time); },
  };
  for (const [at, event] of events.entries()) {
    const message = doing[event.op](event, at + 1);
    if (message) return { at, event, message };
    watch(event, { live: contents(), main: main.at(-1).files });
  }
  return null;
}

/** Leave out events as long as the same promise stays broken. */
export function shorten(events, decision = decide) {
  const kind = (r) => r?.message.replace(/[A-C][x0-9]*|undefined/g, '');
  const want = kind(play(events, decision));
  let short = events;
  for (let i = 0; i < short.length;) {
    const less = short.filter((_, k) => k !== i);
    if (kind(play(less, decision)) === want) { short = less; i = 0; } else i += 1;
  }
  return short;
}
export const inWords = (events) => events.map((e) => [e.op, ...(['publish', 'publishFails', 'publishRace', 'publishLate', 'noPush'].includes(e.op) ? (e.take ? [`take ${e.take}`] : []) : ['merge', 'close', 'reopen', 'fetch', 'deleteBranch'].includes(e.op) ? [] : [e.node, ...(['revert', 'editBack'].includes(e.op) ? [e.pick] : [])])].join(' ')).join(', ');
