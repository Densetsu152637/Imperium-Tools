// A small model of a live plan, its target branch and our pull request, to try the decision of publish with random events
// (not a test file). A node is a set of fields, two here, and Git merges them one by one, so the target branch can combine
// the fields of two versions. Every edit gives one field a value of its own, so it can always be told where a value came
// from. The model follows two promises, checks them for each field, and knows nothing of how the decision is made:
//   1. a value that somebody reverted or deleted on the target branch never comes back, unless root chose it;
//   2. an edit of the live plan, or a decision of root, never disappears without a conflict: a value of ours that was
//      replaced or thrown away after its push had begun never becomes live again, unless root says so.
// And one more, or a decision that always stops would pass: without somebody else's change there is no conflict.
// KNOWN_LIMIT is a case in which a promise does break. The model counts it, as the README names it.
import { decide, differing, expect, remember, versionsOf } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';

export const NODES = ['A', 'B', 'C'];
export const KNOWN_LIMIT = 'a publisher was killed while it took changes in, and a forced push then removed those changes from the target branch';
/** A content is 'title/notes'; undefined is a missing node. The slot id says whether the node is there. */
const SLOTS = ['id', 'title', 'notes'];
export const read = (content) => (content === undefined ? null : { id: '+', title: content.split('/')[0], notes: content.split('/')[1] });
const slot = (content, s) => read(content)?.[s];
const write = ({ title, notes }) => `${title}/${notes}`;
/** The slots in which two contents differ. Where one node is missing, only that counts. */
const differ = (a, b) => (a === b ? [] : a === undefined || b === undefined ? ['id'] : SLOTS.filter((s) => slot(a, s) !== slot(b, s)));
const OPS = ['edit', 'edit', 'edit', 'remove', 'publish', 'publish', 'publish', 'publishFails', 'publishRace', 'publishLate', 'noPush', 'fetch', 'merge', 'merge', 'deleteBranch', 'close', 'reopen', 'foreign', 'foreign', 'revert', 'revert', 'foreignRemove', 'discard', 'discard', 'cherryPick', 'editBack', 'rewrite', 'reopenOlder', 'publishKilled'];

/** A sequence of events from a seed. Each event is data, so a sequence can be shortened and written down. */
export function sequence(seed, length = 14) {
  let state = seed * 2654435761 % 4294967296;
  const random = (n) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor(state / 65536) % n; };
  return Array.from({ length }, () => ({ op: OPS[random(OPS.length)], node: NODES[random(NODES.length)], field: ['title', 'notes'][random(2)], pick: random(8), isPart: random(2) === 0, take: [undefined, 'live', 'base'][random(3)] }));
}

/**
 * Play events. Returns what broke a promise, as { at, event, message }, or null. watch(event, { live, main }) sees the two
 * plans after each event, as Map<node, content>; a missing node has none.
 */
export function play(events, decision = decide, watch = () => {}) {
  const start = (n) => `${n}0/${n}0`;
  // by: for each slot, who gave it its present value, and when.
  const by = (who, time) => Object.fromEntries(SLOTS.map((s) => [s, { who, time }]));
  const live = new Map(NODES.map((n) => [n, { value: start(n), by: by('main', 0) }]));
  // The target branch as commits, each with the one under it (up), so that it can be rewritten. main is its present line.
  const first = { files: new Map(NODES.map((n) => [n, start(n)])), time: 0, ours: new Set(), up: null };
  let main = [first];
  let [head, pull, next] = [first, null, 1]; // pull: { state, tip: batch }
  let pulls = 0;
  let asked = 0; // how often publish had a question for root
  let limits = 0; // how often the known limit was met
  let older = []; // closed pull requests from before that one
  let newest = null; // the last batch that was made, pushed or not
  let branch = null; // the batch that ends our branch on origin, or null when the branch is gone
  let ours = new Map(); // as publish keeps it
  const perSlot = (make) => new Map(NODES.flatMap((n) => SLOTS.map((s) => [`${n}.${s}`, make(n, s)])));
  /** Every value that we ever began to push and that root has not accepted from the target branch, kept apart from that. */
  const pushed = perSlot(() => new Set());
  // Every batch that was on origin, or whose push was cut off, so that nobody can know.
  const begun = [];
  const ends = []; // those that did become the end of our branch
  // Values that the live plan had before root changed, removed or discarded them, or took the other side instead.
  const left = perSlot(() => new Set());
  const leftBefore = new Map(NODES.map((n) => [n, new Set()])); // the same for whole contents, to edit back to them
  /** Root gives a node another content. */
  const setLive = (n, value, who, time) => {
    const l = live.get(n);
    const news = differ(l.value, value);
    if (news.length) leftBefore.get(n).add(l.value);
    for (const s of news.includes('id') ? SLOTS : news) left.get(`${n}.${s}`).add(slot(l.value, s));
    for (const s of news.includes('id') ? SLOTS : news) limited.delete(`${n}.${s}`);
    live.set(n, { value, by: { ...l.by, ...(news.includes('id') ? by(who, time) : Object.fromEntries(news.map((s) => [s, { who, time }]))) } });
  };
  const foreignAt = new Map(NODES.map((n) => [n, 0])); // when somebody else last changed a node on the target branch
  const everOnMain = perSlot((n, s) => new Set([slot(start(n), s)])); // also what a rewrite has removed
  const taking = new Map(); // what a killed publisher took in before HEAD could move: node -> content before
  const limited = new Set(); // slots for which the known limit can be met, until root gives them another value
  const lineOf = (c) => { const line = []; for (let at = c; at; at = at.up) line.unshift(at); return line; };
  const isUnder = (a, b) => lineOf(b).includes(a);
  /** The commits of one line that the other does not have, as git log from..to shows them. */
  const between = (from, to) => { const seen = new Set(lineOf(from)); return lineOf(to).filter((c) => !seen.has(c)); };
  const changes = (c, n, s) => c.up !== null && (s ? differ(c.up.files.get(n), c.files.get(n)).includes(s) : c.up.files.get(n) !== c.files.get(n));
  const valuesOf = (from, to) => {
    const out = new Map();
    for (const c of between(from, to)) for (const n of differing(c.up.files, c.files)) out.set(n, [...(out.get(n) ?? []), c.files.get(n)]);
    return out;
  };
  const commit = (change, time, isMerge = false, isRestored = false, mixed = new Set()) => {
    const under = main.at(-1);
    const files = new Map(under.files);
    change(files);
    const news = differing(files, under.files).flatMap((n) => differ(under.files.get(n), files.get(n)).map((s) => ({ key: `${n}.${s}`, n, s, value: slot(files.get(n), s) })));
    if (!news.length) return;
    // Whoever merges a value that was there before and was replaced decides that against the target branch.
    const mine = isMerge && !isRestored ? news.filter(({ key, value }) => !everOnMain.get(key).has(value)) : [];
    // What our branch is about to bring, and has not brought yet, counts as ours whoever puts it there: a value does not say
    // who wrote it. This is the one case in which root's choice stands against somebody else's identical change.
    const isExpected = ({ n, s, value }) => begun.some((b) => b.changed.has(n) && [b.parent, b.over].some((x) => x && differ(x.files.get(n), b.changed.get(n)).includes(s)) && slot(b.changed.get(n), s) === value && !between(b.parent, under).some((c) => changes(c, n, s) && slot(c.files.get(n), s) === value));
    const fromBranch = new Set(news.filter((x) => isMerge || isExpected(x)).map((x) => x.key));
    for (const n of new Set(news.map((x) => x.n))) if (!isMerge || isRestored || mixed.has(n) || news.some((x) => x.n === n && !mine.includes(x))) foreignAt.set(n, time);
    for (const n of new Set(news.map((x) => x.n))) for (const s of SLOTS) everOnMain.get(`${n}.${s}`).add(slot(files.get(n), s));
    main.push({ files, time, ours: new Set(mine.map((x) => x.key)), isMerge, isRestored, fromBranch, mixed, up: under });
  };
  /** Merge the pull request as Git would: each field from the side that changed it, and nothing if both did. */
  const merge = (time) => {
    if (pull?.state !== 'open') return;
    const { files, parent } = pull.tip;
    const under = lineOf(parent).findLast((c) => main.includes(c));
    const result = new Map(main.at(-1).files);
    const mixed = new Set(); // nodes that get fields from both
    for (const n of differing(under.files, files)) {
      const [o, a, b] = [under.files.get(n), files.get(n), result.get(n)];
      const [mine, theirs] = [differ(o, a), differ(o, b)];
      if (a === b) continue;
      const isWhole = [o, a, b].includes(undefined);
      if (theirs.length && (isWhole || mine.some((s) => theirs.includes(s) && slot(a, s) !== slot(b, s)))) return;
      const value = theirs.length === 0 ? a : write(Object.fromEntries(SLOTS.map((s) => [s, slot(mine.includes(s) ? a : b, s)])));
      if (value !== a) mixed.add(n);
      if (value === undefined) result.delete(n); else result.set(n, value);
    }
    commit((f) => { f.clear(); for (const [n, v] of result) f.set(n, v); }, time, true, pull.isRestored || under !== parent, mixed);
    pull = { ...pull, state: 'merged' };
  };
  const contents = () => new Map([...live].filter(([, l]) => l.value !== undefined).map(([n, l]) => [n, l.value]));

  /** What the decision m for node n breaks, or null. Slots in which the known limit is met go into met instead. */
  function broken(n, m, since, target, met) {
    const { value, by: record } = live.get(n);
    const b = target.files.get(n);
    if (m !== value && m !== b) return `${n} got a content that neither side has`;
    for (const s of differ(value, b)) {
      const key = `${n}.${s}`;
      const [l, there, now] = [slot(value, s), slot(b, s), slot(m, s)];
      const isIn = (c) => slot(c.files.get(n), s) === now && (s === 'id' || c.files.has(n));
      // Promise 1. The last time that the target branch was moved away from what we would publish now.
      const at = main.findLastIndex((c, i) => !c.ours.has(key) && changes(c, n, s) && main.slice(0, i).some(isIn) && !main.slice(i).some(isIn));
      if (now !== there && at > 0) {
        // Live got its value after that: from root, or from a later state of the target branch that HEAD has seen and a rewrite
        // has removed since. What a killed publisher took in is no such state; that is the known limit.
        const isNewer = record[s].time > main[at].time && (record[s].who !== 'main' || !limited.has(key));
        // A value of our own branch arrived, and root had gone on from it already. A revert by somebody else is not that.
        // After it came at most more of our own batches, or `at` would be a later one.
        const isLeftBehind = main[at].fromBranch.has(key) && left.get(key).has(slot(main[at].files.get(n), s));
        if (!isNewer && !isLeftBehind) {
          if (!limited.has(key)) return `${key}: ${now} comes back, although somebody replaced it on the target branch`;
          met.push(s);
        }
      }
      // Promise 2.
      if (now !== l) {
        const wasOnMain = since.some((c) => changes(c, n) && slot(c.files.get(n), s) === l);
        const isUntouched = l === slot(head.files.get(n), s);
        if (!wasOnMain && !isUntouched) return `${key}: the edit ${l} disappears without a conflict`;
        if (pushed.get(key).has(now)) return `${key}: ${now} was ours, replaced or thrown away, and is live again without a conflict`;
        // The same if somebody built on such a value: root had decided against it, and it had arrived since.
        const isUndone = since.some((c, i) => c.isMerge && c.time > record[s].time && changes(c, n, s) && slot(c.files.get(n), s) !== l && pushed.get(key).has(slot(c.files.get(n), s)) && !since.slice(i).some((x) => slot(x.files.get(n), s) === l));
        if (record[s].who !== 'main' && isUndone) return `${key}: a decision against our own batch is undone without a conflict`;
      }
    }
    return null;
  }

  function publish({ take }, time, { isPushed = true, isLocal = false, mergesFirst = false, mergesLate = false, killedAt = null }) {
    const tip = branch;
    if (isLocal) return null; // --no-push makes a commit here, and nothing of it can arrive
    if (mergesFirst) merge(time - 0.5);
    const versions = (batch) => batch && versionsOf({ files: batch.files, base: batch.parent.files, over: batch.over?.files, read });
    const end = versions(tip);
    if (tip && tip !== newest) ours = expect(ours, end);
    const target = main.at(-1);
    const mainline = valuesOf(head, target);
    const sides = { old: head.files, live: contents(), base: target.files, read, mainline, ours, isRewritten: !isUnder(head, target) };
    let r = decision(sides);
    const since = between(head, target);
    // Somebody else, that is: since the last two ends of our branch were made, because each of them can have been merged.
    for (const n of r.conflicts.keys()) if (!sides.isRewritten && foreignAt.get(n) <= Math.min(head.time, ...ends.slice(-2).map((b) => b.time))) return `conflict about ${n}, but nobody else changed it`;
    const chosen = new Set();
    if (r.conflicts.size) {
      asked += 1;
      if (!take) return null; // root looks at it later; nothing has changed
      for (const n of r.conflicts.keys()) chosen.add(n);
      r = decision({ ...sides, take: new Map([...chosen].map((n) => [n, take])) });
      if (r.conflicts.size) return `still a conflict about ${[...r.conflicts.keys()]} after a decision`;
    }
    const before = sides.live;
    for (const n of NODES) {
      const [l, b, m] = [live.get(n), target.files.get(n), r.merged.get(n)];
      if (chosen.has(n)) {
        if (take === 'base') { setLive(n, m, 'main', time); for (const s of SLOTS) pushed.get(`${n}.${s}`).delete(slot(b, s)); }
        live.set(n, { value: m, by: by(take === 'live' ? 'take' : 'main', time) });
        continue;
      }
      const met = [];
      const message = broken(n, m, since, target, met);
      if (message) return message;
      if (met.length) limits += 1;
      for (const s of met) { limited.delete(`${n}.${s}`); live.get(n).by[s] = { who: 'edit', time }; } // from now on it is an edit like any other
      if (m !== l.value) live.set(n, { value: m, by: { ...l.by, ...(differ(l.value, m).includes('id') ? by('main', time) : Object.fromEntries(differ(l.value, m).map((s) => [s, { who: 'main', time }]))) } });
    }
    if (killedAt === 0) { // the files are written, and HEAD has not moved
      for (const [n, l] of live) if (l.value !== before.get(n)) taking.set(n, before.get(n));
      return null;
    }
    head = target;
    taking.clear(); // HEAD has caught up
    const isOpen = pull?.state === 'open';
    if (mergesLate) merge(time + 0.5);
    const batch = makeBatch(r.merged, target, isOpen && differing(pull.tip.files, r.merged).length > 0, time);
    ours = remember({ ours, old: sides.old, base: target.files, read, mainline, tip: end, batch: versions(batch) ?? undefined, isRefused: !isPushed, takenIn: r.takenIn });
    if (!batch) return null;
    newest = batch;
    for (const [n, value] of batch.changed) for (const s of value !== undefined && !target.files.has(n) ? SLOTS : differ(target.files.get(n), value)) pushed.get(`${n}.${s}`).add(slot(value, s));
    if (!isPushed) return null;
    begun.push(batch); // killed at 1: before the push, at 2: while it had not arrived; publish cannot tell
    if (killedAt === null || killedAt === 3) ends.push(batch);
    if (killedAt === 3) { branch = batch; if (pull?.state === 'open') pull = { ...pull, tip: batch }; } // before the pull request was written
    if (killedAt === null) { branch = batch; if (pull?.state === 'closed') older.push(pull); pull = pull?.state === 'open' ? { ...pull, tip: batch } : { id: (pulls += 1), state: 'open', tip: batch }; }
    return null;
  }

  function makeBatch(files, parent, isStale, time) {
    const changed = new Map(differing(parent.files, files).map((n) => [n, files.get(n)]));
    return changed.size === 0 && !isStale ? null : { changed, files, parent, over: branch, time };
  }
  /** A content with one field changed. A node that is not there gets both. */
  const withNew = (content, n, field, mark) => { const value = `${n}${mark}${next}`; next += 1; return content === undefined ? `${value}/${value}` : write({ ...read(content), [field]: value }); };

  const doing = {
    edit: ({ node, field = 'title' }, time) => setLive(node, withNew(live.get(node).value, node, field, ''), 'edit', time),
    /** Edit a node back to a content that the live plan had before. */
    editBack: ({ node, pick }, time) => { const all = [...leftBefore.get(node)].filter((v) => v !== undefined && v !== live.get(node).value); if (all.length) setLive(node, all[pick % all.length], 'edit', time); },
    remove: ({ node }, time) => { if (live.get(node).value !== undefined) setLive(node, undefined, 'edit', time); },
    discard: ({ node }, time) => setLive(node, head.files.get(node), 'discard', time),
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
    foreign: ({ node, field = 'title' }, time) => commit((f) => f.set(node, withNew(f.get(node), node, field, 'x')), time),
    foreignRemove: ({ node }, time) => commit((f) => f.delete(node), time),
    // Back to one of the contents that the file had on the target branch before, or only one field of it.
    revert: ({ node, field = 'title', isPart, pick }, time) => {
      const earlier = main.map((c) => c.files.get(node)).filter((v, i, all) => v !== undefined && v !== main.at(-1).files.get(node) && all.indexOf(v) === i);
      const back = earlier[Math.max(0, earlier.length - 1 - (pick % earlier.length))];
      if (earlier.length) commit((f) => f.set(node, isPart && f.has(node) ? write({ ...read(f.get(node)), [field]: slot(back, field) }) : back), time);
    },
    // Somebody rewrites the target branch: the last commits become one, or go away.
    // If a publisher was killed after it had taken something in and before HEAD moved, the rewrite can take away where that
    // came from. From then on nothing tells it from an edit: that is KNOWN_LIMIT.
    rewrite: ({ pick }, time) => {
      const under = main.at(-2 - (pick % 3));
      if (!under) return;
      for (const n of taking.keys()) for (const s of SLOTS) limited.add(`${n}.${s}`);
      for (const n of NODES) foreignAt.set(n, time);
      const { files, time: when } = main.at(-1); // putting commits together is no new decision about their contents
      main = lineOf(under);
      if (pick < 4 && differing(files, under.files).length) main.push({ files, time: when, ours: new Set(), isMerge: false, isRestored: true, fromBranch: new Set(NODES.flatMap((n) => SLOTS.map((s) => `${n}.${s}`))), up: under });
    },
    // Somebody puts one file of our open pull request onto the target branch by hand.
    cherryPick: ({ node }, time) => { const v = pull?.tip.changed.get(node); if (v !== undefined) commit((f) => f.set(node, v), time); },
  };
  for (const [at, event] of events.entries()) {
    const message = doing[event.op](event, at + 1);
    if (message) return { at, event, message };
    watch(event, { live: contents(), main: main.at(-1).files, asked, limits, pull: pull && { id: pull.id, state: pull.state } });
  }
  return null;
}

/** Leave out events as long as the same promise stays broken. */
export function shorten(events, decision = decide) {
  const kind = (r) => r?.message.replace(/[A-C][x0-9]*|undefined|title|notes|id/g, '');
  const want = kind(play(events, decision));
  let short = events;
  for (let i = 0; i < short.length;) {
    const less = short.filter((_, k) => k !== i);
    if (kind(play(less, decision)) === want) { short = less; i = 0; } else i += 1;
  }
  return short;
}
const PLAIN = ['merge', 'close', 'reopen', 'fetch', 'deleteBranch'];
const PUBLISHES = ['publish', 'publishFails', 'publishRace', 'publishLate', 'noPush'];
/** Events as a text: 'edit A, foreign B notes, revert C 3, publish take base'. A field that is not named is the title. */
export const inWords = (events) => events.map((e) => [
  e.op, ...(PLAIN.includes(e.op) || PUBLISHES.includes(e.op) ? [] : ['rewrite', 'reopenOlder', 'publishKilled'].includes(e.op) ? [e.pick] : [e.node]),
  ...(['revert', 'editBack'].includes(e.op) ? [e.pick] : []), ...(e.op === 'revert' && e.isPart ? [`only-${e.field}`] : ['edit', 'foreign'].includes(e.op) && e.field === 'notes' ? ['notes'] : []),
  ...((PUBLISHES.includes(e.op) || e.op === 'publishKilled') && e.take ? [`take ${e.take}`] : []),
].join(' ')).join(', ');
/** The same back into events. */
export const fromWords = (text) => text.split(', ').map((part) => {
  const [op, ...rest] = part.split(' ');
  const e = { op };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === 'take') e.take = rest[i += 1];
    else if (/^\d+$/.test(rest[i])) e.pick = Number(rest[i]);
    else if (NODES.includes(rest[i])) e.node = rest[i];
    else Object.assign(e, rest[i].startsWith('only-') ? { field: rest[i].slice(5), isPart: true } : { field: rest[i] });
  }
  return e;
});
