// A small model of a live plan, its target branch and our pull request, to try the decision of publish with random events
// (not a test file). Every edit gets a content of its own, so it can always be told where a content came from. The model
// follows two promises, and it knows nothing of how the decision is made:
//   1. a content that somebody reverted or deleted on the target branch never comes back, unless root chose it;
//   2. an edit of the live plan, or a decision of root, never disappears without a conflict: a content of ours that was
//      replaced or thrown away after its push had begun never becomes live again, unless root says so.
// And one more, or a decision that always stops would pass: without somebody else's change there is no conflict.
import { decide, differing, remember } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';

export const NODES = ['A', 'B', 'C'];
const OPS = ['edit', 'edit', 'edit', 'remove', 'publish', 'publish', 'publish', 'publishFails', 'publishRace', 'publishLate', 'noPush', 'fetch', 'merge', 'merge', 'deleteBranch', 'close', 'reopen', 'foreign', 'foreign', 'revert', 'revert', 'foreignRemove', 'discard', 'discard', 'cherryPick', 'editBack', 'rewrite', 'reopenOlder', 'publishKilled'];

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
  // The target branch as commits, each with the one under it (up), so that it can be rewritten. main is its present line.
  const first = { files: new Map(NODES.map((n) => [n, `${n}0`])), time: 0, isOurs: false, up: null };
  let main = [first];
  let [head, pull, next] = [first, null, 1]; // pull: { state, tip: batch }
  let pulls = 0;
  let asked = 0; // how often publish had a question for root
  let older = []; // closed pull requests from before that one
  let branch = null; // the batch that ends our branch on origin, or null when the branch is gone
  let ours = new Map(); // as publish keeps it
  /** Every content that we ever began to push and that root has not accepted from the target branch, kept apart from that. */
  const pushed = new Map(NODES.map((n) => [n, new Set()]));
  // Every batch that was on origin, or whose push was cut off, so that nobody can know.
  const begun = [];
  // Contents that the live plan had before root changed, removed or discarded them, or took the other side instead.
  const left = new Map(NODES.map((n) => [n, new Set()]));
  const leave = (n) => left.get(n).add(live.get(n).value);
  const cutOff = new Map(); // what a killed publisher took in before HEAD could move: { was, is }
  const everOnMain = new Map(NODES.map((n) => [n, new Set([`${n}0`])])); // also what a rewrite has removed
  const lineOf = (c) => { const line = []; for (let at = c; at; at = at.up) line.unshift(at); return line; };
  const isUnder = (a, b) => lineOf(b).includes(a);
  /** The commits of one line that the other does not have, as git log from..to shows them. */
  const between = (from, to) => { const seen = new Set(lineOf(from)); return lineOf(to).filter((c) => !seen.has(c)); };
  const changes = (c, n) => c.up !== null && c.up.files.get(n) !== c.files.get(n);
  const valuesOf = (from, to) => {
    const out = new Map();
    for (const c of between(from, to)) for (const n of differing(c.up.files, c.files)) out.set(n, [...(out.get(n) ?? []), c.files.get(n)]);
    return out;
  };
  const commit = (change, time, isOurs = false, isRestored = false) => {
    const files = new Map(main.at(-1).files);
    change(files);
    const news = differing(files, main.at(-1).files);
    // Whoever merges a content that was there before and was replaced decides that against the target branch.
    const isBack = news.some((n) => everOnMain.get(n).has(files.get(n)));
    for (const n of news) everOnMain.get(n).add(files.get(n));
    // What our branch is about to bring, and has not brought yet, counts as ours whoever puts it there: a content does not say
    // who wrote it. This is the one case in which root's choice stands against somebody else's identical change.
    const isFromBranch = isOurs || news.some((n) => begun.some((b) => b.changed.has(n) && b.changed.get(n) === files.get(n) && !(valuesOf(b.parent, main.at(-1)).get(n) ?? []).includes(files.get(n))));
    if (news.length) main.push({ files, time, isOurs: isOurs && !isBack, isMerge: isOurs, isRestored, isFromBranch, up: main.at(-1) });
  };
  /** Merge the pull request as Git would: only if the target branch left alone what it changes. */
  const merge = (time) => {
    if (pull?.state !== 'open') return;
    const { files, parent } = pull.tip;
    const under = lineOf(parent).findLast((c) => main.includes(c));
    const news = differing(under.files, files);
    const moved = differing(under.files, main.at(-1).files);
    if (news.some((n) => moved.includes(n) && main.at(-1).files.get(n) !== files.get(n))) return;
    commit((f) => { for (const n of news) if (files.has(n)) f.set(n, files.get(n)); else f.delete(n); }, time, under === parent, pull.isRestored || under !== parent);
    pull = { ...pull, state: 'merged' };
  };
  const contents = () => new Map([...live].filter(([, l]) => l.value !== undefined).map(([n, l]) => [n, l.value]));

  function publish({ take }, time, { isPushed = true, isLocal = false, mergesFirst = false, mergesLate = false, killedAt = null }) {
    const tip = branch;
    if (isLocal) return null; // --no-push makes a commit here, and nothing of it can arrive
    if (mergesFirst) merge(time - 0.5);
    const target = main.at(-1);
    const mainline = valuesOf(head, target);
    const sides = { old: head.files, live: contents(), base: target.files, mainline, ours, isRewritten: !isUnder(head, target) };
    let r = decision(sides);
    const since = between(head, target);
    const touched = (n, test) => since.some((c) => test(c) && changes(c, n));
    for (const n of r.conflicts.keys()) if (!sides.isRewritten && !touched(n, (c) => !c.isOurs || c.isRestored)) return `conflict about ${n}, but nobody else changed it`;
    const chosen = new Set();
    if (r.conflicts.size) {
      asked += 1;
      if (!take) return null; // root looks at it later; nothing has changed
      for (const n of r.conflicts.keys()) chosen.add(n);
      r = decision({ ...sides, take: new Map([...chosen].map((n) => [n, take])) });
      if (r.conflicts.size) return `still a conflict about ${[...r.conflicts.keys()]} after a decision`;
    }
    for (const n of NODES) {
      const [l, b, m] = [live.get(n), target.files.get(n), r.merged.get(n)];
      if (chosen.has(n)) { if (take === 'base') { leave(n); pushed.get(n).delete(b); } live.set(n, { value: m, by: take === 'live' ? 'take' : 'main', time }); continue; }
      if (m !== l.value && m !== b) return `${n} got a content that neither side has`;
      // Promise 1. The last time that the target branch was moved away from what we would publish now.
      const at = main.findLastIndex((c, i) => !c.isOurs && changes(c, n) && main.slice(0, i).some((x) => x.files.get(n) === m) && !main.slice(i).some((x) => x.files.get(n) === m));
      if (m !== b && at > 0) {
        const isNewer = l.by !== 'main' && l.time > main[at].time;
        // Content of our own branch arrived, and root had gone on from it already. A revert by somebody else is not that.
        // After it came at most more of our own batches, or `at` would be a later one.
        const isLeftBehind = main[at].isFromBranch && left.get(n).has(main[at].files.get(n));
        if (!isNewer && !isLeftBehind) return `${n}: ${m} comes back, although somebody replaced it on the target branch`;
      }
      // Promise 2.
      if (m !== l.value) {
        const wasOnMain = (mainline.get(n) ?? []).includes(l.value);
        const isUntouched = l.value === head.files.get(n);
        if (!wasOnMain && !isUntouched) return `${n}: the edit ${l.value} disappears without a conflict`;
        if (pushed.get(n).has(m)) return `${n}: ${m} was ours, replaced or thrown away, and is live again without a conflict`;
        // The same if somebody built on such a content: root had decided against it, and it had arrived since.
        const isUndone = since.some((c, i) => c.isMerge && c.time > l.time && changes(c, n) && c.files.get(n) !== l.value && pushed.get(n).has(c.files.get(n)) && !since.slice(i).some((x) => x.files.get(n) === l.value));
        if (l.by !== 'main' && isUndone) return `${n}: a decision against our own batch is undone without a conflict`;
        live.set(n, { value: m, by: 'main', time });
      }
    }
    if (killedAt === 0) { // the files are written, and HEAD has not moved
      for (const [n, l] of live) if (l.value !== sides.live.get(n)) cutOff.set(n, { was: sides.live.get(n), is: l.value });
      return null;
    }
    head = target;
    cutOff.clear(); // HEAD has caught up
    const isOpen = pull?.state === 'open';
    const tipChanges = tip && tip.changed;
    if (mergesLate) merge(time + 0.5);
    const batch = makeBatch(r.merged, target, isOpen && differing(pull.tip.files, r.merged).length > 0);
    ours = remember({ ours, base: target.files, mainline, tip: tipChanges, batch: batch?.changed, isRefused: !isPushed, takenIn: r.takenIn });
    if (!batch) return null;
    for (const [n, value] of batch.changed) pushed.get(n).add(value);
    if (!isPushed) return null;
    begun.push(batch); // killed at 1: before the push, at 2: while it had not arrived; publish cannot tell
    if (killedAt === 3) { branch = batch; if (pull?.state === 'open') pull = { ...pull, tip: batch }; } // before the pull request was written
    if (killedAt === null) { branch = batch; if (pull?.state === 'closed') older.push(pull); pull = pull?.state === 'open' ? { ...pull, tip: batch } : { id: (pulls += 1), state: 'open', tip: batch }; }
    return null;
  }

  function makeBatch(files, parent, isStale) {
    const changed = new Map(differing(parent.files, files).map((n) => [n, files.get(n)]));
    return changed.size === 0 && !isStale ? null : { changed, files, parent };
  }

  const doing = {
    edit: ({ node }, time) => { leave(node); live.set(node, { value: `${node}${next}`, by: 'edit', time }); next += 1; },
    /** Edit a node back to a content that the live plan had before. */
    editBack: ({ node, pick }, time) => { const all = [...left.get(node)].filter((v) => v !== undefined && v !== live.get(node).value); if (all.length) { leave(node); live.set(node, { value: all[pick % all.length], by: 'edit', time }); } },
    remove: ({ node }, time) => { if (live.get(node).value !== undefined) { leave(node); live.set(node, { value: undefined, by: 'edit', time }); } },
    discard: ({ node }, time) => { const value = head.files.get(node); if (live.get(node).value !== value) { leave(node); live.set(node, { value, by: 'discard', time }); } },
    publish: (e, time) => publish(e, time, {}),
    publishFails: (e, time) => publish(e, time, { isPushed: false }), // everything but the push
    publishRace: (e, time) => publish(e, time, { mergesFirst: true }), // merged after the look at our branch
    publishLate: (e, time) => publish(e, time, { mergesLate: true }), // merged between the comparison and the push
    publishKilled: (e, time) => publish(e, time, { killedAt: e.pick % 4 }),
    noPush: (e, time) => publish(e, time, { isLocal: true }),
    fetch: () => {}, // changes only what this repository knows of the target branch, and that must not matter
    merge: (_, time) => merge(time),
    close: () => { if (pull?.state === 'open') pull = { ...pull, state: 'closed' }; },
    reopen: () => { if (pull?.state === 'closed') { pull = { ...pull, state: 'open', isRestored: pull.isRestored || branch === null, tip: branch ?? pull.tip }; branch = pull.tip; } }, // GitHub can bring a deleted branch back
    // A closed pull request from before the last one. GitHub allows that only while the branch is gone, and brings it back.
    reopenOlder: ({ pick }) => {
      if (branch !== null || pull?.state === 'open' || older.length === 0) return;
      const again = older[pick % older.length];
      older = [...older.filter((p) => p !== again), ...(pull.state === 'closed' ? [pull] : [])];
      pull = { ...again, state: 'open', isRestored: true };
      branch = again.tip;
    },
    deleteBranch: () => { if (pull && pull.state !== 'open') branch = null; },
    foreign: ({ node }, time) => { commit((f) => f.set(node, `${node}x${next}`), time); next += 1; },
    foreignRemove: ({ node }, time) => commit((f) => f.delete(node), time),
    // Back to one of the contents that the file had on the target branch before.
    revert: ({ node, pick }, time) => {
      const earlier = main.map((c) => c.files.get(node)).filter((v, i, all) => v !== undefined && v !== main.at(-1).files.get(node) && all.indexOf(v) === i);
      if (earlier.length) commit((f) => f.set(node, earlier[Math.max(0, earlier.length - 1 - (pick % earlier.length))]), time);
    },
    // Somebody rewrites the target branch: the last commits become one, or go away.
    // If a publisher was killed after it had taken something in and before HEAD moved, the rewrite can take away where that
    // came from. From then on nothing tells it from an edit.
    rewrite: ({ pick }, time) => {
      const under = main.at(-2 - (pick % 3));
      if (!under) return;
      for (const [n, { was, is }] of cutOff) { left.get(n).add(was); if (live.get(n).value === is && live.get(n).by === 'main') live.set(n, { value: is, by: 'edit', time }); }
      cutOff.clear();
      const { files, time: when } = main.at(-1); // putting commits together is no new decision about their contents
      main = lineOf(under);
      if (pick < 4 && differing(files, under.files).length) main.push({ files, time: when, isOurs: false, isRestored: true, isFromBranch: true, up: under });
    },
    // Somebody puts one file of our open pull request onto the target branch by hand.
    cherryPick: ({ node }, time) => { const v = pull?.tip.changed.get(node); if (v !== undefined) commit((f) => f.set(node, v), time); },
  };
  for (const [at, event] of events.entries()) {
    const message = doing[event.op](event, at + 1);
    if (message) return { at, event, message };
    watch(event, { live: contents(), main: main.at(-1).files, asked, pull: pull && { id: pull.id, state: pull.state } });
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
export const inWords = (events) => events.map((e) => [e.op, ...(e.op === 'publishKilled' ? [e.pick, ...(e.take ? [`take ${e.take}`] : [])] : ['publish', 'publishFails', 'publishRace', 'publishLate', 'noPush'].includes(e.op) ? (e.take ? [`take ${e.take}`] : []) : ['merge', 'close', 'reopen', 'fetch', 'deleteBranch'].includes(e.op) ? [] : ['rewrite', 'reopenOlder'].includes(e.op) ? [e.pick] : [e.node, ...(['revert', 'editBack'].includes(e.op) ? [e.pick] : [])])].join(' ')).join(', ');
