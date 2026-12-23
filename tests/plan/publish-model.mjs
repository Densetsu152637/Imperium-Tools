// A small model of a live plan, its target branch and our pull request, to try the decision of publish with random events
// (not a test file). A node is a file with two fields. Git merges the fields one by one and follows files that were moved, so
// the target branch can combine the fields of two versions, also in the file of another node. The model keeps its own record
// of what happened, and checks three promises after every event:
//   1. the live plan changes only through an edit there or through root's answer, and then only as root was shown;
//   2. no change of somebody else on the target branch is passed over, a revert of ours included: publish shows it, or stops;
//      It is never stopped by a commit of its own;
//   3. what our own open pull request brought is no question, or a publish that always asks would pass.
import { decide, differing } from '../../plugins/imperium-tools/tools/plan/merge3.mjs';

export const NODES = ['A', 'B', 'C', 'D']; // D is not there at the start
const OPS = ['edit', 'edit', 'edit', 'remove', 'publish', 'publish', 'publish', 'publishFails', 'publishRace', 'publishLate', 'noPush', 'fetch', 'merge', 'merge', 'deleteBranch', 'close', 'reopen', 'foreign', 'foreign', 'revert', 'revert', 'revertMerge', 'foreignRemove', 'rename', 'discard', 'discard', 'cherryPick', 'editBack', 'rewrite', 'reopenOlder', 'publishKilled'];

/** A sequence of events from a seed. Each event is data, so a sequence can be shortened and written down. */
export function sequence(seed, length = 14) {
  let state = seed * 2654435761 % 4294967296;
  const random = (n) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor(state / 65536) % n; };
  return Array.from({ length }, () => ({ op: OPS[random(OPS.length)], node: NODES[random(NODES.length)], field: ['title', 'notes'][random(2)], pick: random(8), isPart: random(2) === 0, isWithHistory: random(2) === 0, take: [undefined, 'live', 'main', 'mixed'][random(4)] }));
}

/** A content is 'title/notes'; undefined is a missing node. */
const read = (content) => { const [title, notes] = content.split('/'); return { title, notes }; };
const write = ({ title, notes }) => `${title}/${notes}`;
/** Three-way merge of one content by fields: undefined where there is no file, null for a conflict. */
function mergeContent(o, a, b) {
  if (a === b || b === o) return a;
  if (a === o) return b;
  if ([o, a, b].includes(undefined)) return null;
  const [x, y, z] = [o, a, b].map(read);
  const out = Object.keys(x).map((k) => [k, y[k] === z[k] || z[k] === x[k] ? y[k] : y[k] === x[k] ? z[k] : null]);
  return out.some(([, v]) => v === null) ? null : write(Object.fromEntries(out));
}
/** Merge files as Git does. A file that one side moved takes the change of the other side along. Returns a Map, or null. */
function mergeFiles(under, ours, theirs) {
  const out = new Map();
  const [o, a, b] = [under, ours, theirs].map((files) => new Map(files));
  for (const [moved, other] of [[a, b], [b, a]]) {
    for (const n of o.keys()) {
      const to = moved.has(n) || !other.has(n) ? undefined : NODES.find((m) => !o.has(m) && moved.has(m) && !other.has(m));
      if (!to) continue;
      const value = mergeContent(o.get(n), moved.get(to), other.get(n));
      if (value === null) return null;
      out.set(to, value);
      for (const side of [o, a, b]) { side.delete(n); side.delete(to); }
    }
  }
  for (const n of new Set([...o.keys(), ...a.keys(), ...b.keys()])) {
    const value = mergeContent(o.get(n), a.get(n), b.get(n));
    if (value === null) return null;
    if (value !== undefined) out.set(n, value);
  }
  return out;
}

/**
 * Play events. Returns what broke a promise, as { at, event, message }, or null. watch(event, { live, main }) sees the two
 * plans after each event, as Map<node, content>; a missing node has none.
 */
export function play(events, decision = decide, watch = () => {}) {
  const start = new Map(['A', 'B', 'C'].map((n) => [n, `${n}0/${n}0`]));
  let live = new Map(start);
  // The target branch as commits, each with the one under it (up), so that it can be rewritten. ours: the batch that a commit brought,
  // file by file as our open pull request held it, if nobody had opened that again.
  let main = [{ files: start, ours: null, up: null }];
  let [head, pull, next, pulls, asked] = [main[0], null, 1, 0, 0]; // pull: { state, tip: batch }
  let older = []; // closed pull requests from before that one
  let branch = null; // the batch that ends our branch on origin, or null when the branch is gone
  let refs = []; // the batches that publish keeps: { batch, isSettled }
  const arriving = new Set(); // the batches since then that were pushed
  let made = []; // { n, value } of every batch since HEAD moved, oldest first, kept apart from that
  const past = new Map(NODES.map((n) => [n, new Set()])); // contents that the live plan had, to edit back to them
  const lineOf = (c) => { const line = []; for (let at = c; at; at = at.up) line.unshift(at); return line; };
  const commit = (files, ours = null, isMerge = false) => { if (differing(files, main.at(-1).files).length) main.push({ files, ours, isMerge, up: main.at(-1) }); };
  const change = (n, value) => { const files = new Map(main.at(-1).files); if (value === undefined) files.delete(n); else files.set(n, value); commit(files); };
  const setLive = (n, value) => { past.get(n).add(live.get(n)); if (value === undefined) live.delete(n); else live.set(n, value); };
  /** Merge the pull request; nothing happens if Git finds a conflict. */
  const merge = (isWithHistory = false) => {
    if (pull?.state !== 'open') return;
    const before = main.at(-1);
    const { files, parent } = pull.tip;
    const under = lineOf(parent).findLast((c) => main.includes(c));
    const result = mergeFiles(under.files, files, main.at(-1).files);
    if (!result) return;
    const isWhole = differing(main.at(-1).files, result).every((n) => pull.tip.changed.has(n) && pull.tip.changed.get(n) === result.get(n));
    commit(result, isWhole && !pull.isRestored && under === parent ? pull.tip : null, true);
    if (isWithHistory && main.at(-1) !== before) main.at(-1).holds = pull.tip; // a merge commit; otherwise squashed
    pull = { ...pull, state: 'merged' };
  };
  /** The batches with a ref and those under them in the same pull request, oldest first; and those made since HEAD moved. */
  const own = (isOnBase = false) => {
    const all = [];
    for (const { batch, isSettled } of refs) {
      const chain = [];
      let onBase = !isSettled;
      for (let at = batch; at && !all.some((x) => x.at === at); at = at.over) { onBase &&= at.parent === head; chain.unshift({ at, onBase }); }
      all.push(...chain);
    }
    return all.filter((x) => !isOnBase || x.onBase).map((x) => x.at);
  };

  function publish({ take }, { isPushed = true, isLocal = false, mergesFirst = false, mergesLate = false, killedAt = null }) {
    const tip = isLocal ? null : branch;
    if (mergesFirst) merge();
    const target = isLocal ? head : main.at(-1);
    const isHeld = tip && lineOf(target).some((c) => { for (let at = c.holds; at; at = at.over) if (at === tip) return true; return false; });
    if (tip && !isHeld && !own().includes(tip)) return pull?.isRestored ? null : 'publish does not know the end of its own branch'; // it stops
    const line = lineOf(head);
    const since = lineOf(target).filter((c) => !line.includes(c));
    const isRewritten = !lineOf(target).includes(head);
    const list = (pairs) => { const out = new Map(); for (const [n, value] of pairs) out.set(n, [...(out.get(n) ?? []), value]); return out; };
    const steps = (c) => differing(c.up.files, c.files).map((n) => [n, c.files.get(n)]);
    const sides = { old: head.files, live: new Map(live), base: target.files, way: isRewritten ? null : list(since.flatMap(steps)), pushed: list(own(true).flatMap((b) => [...b.changed])) };
    let r = decision(sides);
    for (const n of r.asked) {
      const changes = since.filter((c) => c.up.files.get(n) !== c.files.get(n));
      if (!isRewritten && changes.length > 0 && changes.every((c) => arriving.has(c.ours))) return `a question about ${n}, but only our own pull request changed it`;
    }
    const answers = new Map(r.asked.map((n, i) => [n, take === 'mixed' ? ['main', 'live'][i % 2] : take]));
    const shown = new Set(r.asked);
    if (r.asked.length) {
      asked += 1;
      if (!take) return null; // root looks at it later; nothing has changed
      r = decision({ ...sides, take: answers });
      if (r.asked.length) return `still a question about ${r.asked} after an answer`;
    }
    // Promise 2: what the target branch has now, and neither the live plan nor any batch ever had, was shown before we go on.
    // So is every step between: only our own batches, one after the other, need no word.
    for (const n of NODES) {
      const value = sides.base.get(n);
      if (value === live.get(n) || shown.has(n)) continue;
      const seen = since.filter((c) => c.up.files.get(n) !== c.files.get(n)).map((c) => c.files.get(n));
      let time = -1;
      const isOnlyOurs = seen.every((x) => { time = made.findIndex((m, i) => i > time && m.n === n && m.value === x); return time >= 0; });
      // After a forced push nobody can follow the steps: then what is there now counts, and whatever we pushed.
      const isForeign = isRewritten ? value !== sides.old.get(n) || made.some((m) => m.n === n && m.isSent) : !isOnlyOurs;
      if (isForeign) return `${n}: somebody made it ${value} on the target branch, and nobody was told`;
    }
    for (const n of differing(live, r.merged)) {
      if (answers.get(n) !== 'main' || r.merged.get(n) !== sides.base.get(n)) return `${n}: the live content ${live.get(n)} became ${r.merged.get(n)}, and nobody said so`;
    }
    for (const [n, side] of answers) if (r.merged.get(n) !== (side === 'main' ? sides.base : live).get(n)) return `${n}: the answer ${side} was not followed`;
    for (const n of r.takenIn) setLive(n, r.merged.get(n));
    if (killedAt === 0) return null; // the files are written, and HEAD has not moved
    const isMoved = head !== target;
    if (isMoved) { made = []; arriving.clear(); }
    head = target;
    if (mergesLate) merge();
    /** The refs after this publish. When HEAD moves, the ones before are settled; the end of our branch always stays known. */
    const keep = (batch) => {
      const fresh = refs.filter((x) => !x.isSettled);
      const needsEnd = tip && (isMoved || !batch || batch.over !== tip);
      const stays = isMoved ? [...(fresh.length ? refs.filter((x) => x.isSettled && x.batch === tip) : refs), ...fresh.map((x) => ({ ...x, isSettled: true }))] : batch && !isLocal ? refs.filter((x) => x.isSettled || x.batch === tip) : refs;
      const end = needsEnd && !stays.some((x) => x.batch === tip) ? [{ batch: tip, isSettled: true }] : [];
      refs = [...stays, ...end, ...(batch ? [{ batch, isSettled: false }] : [])];
    };
    const changed = new Map(differing(target.files, r.merged).map((n) => [n, r.merged.get(n)]));
    if (changed.size === 0 && !(pull?.state === 'open' && tip && differing(tip.files, r.merged).length)) {
      keep(null);
      return null;
    }
    const batch = { changed, files: r.merged, parent: target, over: isHeld ? null : tip };
    keep(batch);
    const isSent = !isLocal && isPushed && killedAt !== 1;
    // Where our branch is gone, a new pull request begins, and publish keeps no record of the one before. Steps on the target
    // branch are still seen then; only after a forced push nothing tells of those batches.
    if (!isLocal && !tip) made = made.map((m) => ({ ...m, isSent: false }));
    for (const [n, value] of changed) made.push({ n, value, isSent });
    if (!isSent) return null;
    arriving.add(batch);
    branch = batch;
    if (killedAt === 3) { if (pull?.state === 'open') pull = { ...pull, tip: batch }; return null; } // before the pull request was written
    if (pull?.state === 'closed') older.push(pull);
    pull = pull?.state === 'open' ? { ...pull, tip: batch } : { id: (pulls += 1), state: 'open', tip: batch };
    return null;
  }

  /** A content with one field changed. A node that is not there gets both. */
  const withNew = (content, n, field, mark) => { const value = `${n}${mark}${next}`; next += 1; return content === undefined ? `${value}/${value}` : write({ ...read(content), [field]: value }); };
  const doing = {
    edit: ({ node, field = 'title' }) => setLive(node, withNew(live.get(node), node, field, '')),
    /** Edit a node back to a content that the live plan had before. */
    editBack: ({ node, pick }) => { const all = [...past.get(node)].filter((v) => v !== undefined && v !== live.get(node)); if (all.length) setLive(node, all[pick % all.length]); },
    remove: ({ node }) => setLive(node, undefined),
    discard: ({ node }) => setLive(node, head.files.get(node)),
    publish: (e) => publish(e, {}),
    publishFails: (e) => publish(e, { isPushed: false }), // everything but the push
    publishRace: (e) => publish(e, { mergesFirst: true }), // merged after the look at our branch
    publishLate: (e) => publish(e, { mergesLate: true }), // merged between the comparison and the push
    publishKilled: (e) => publish(e, { killedAt: [0, 1, 1, 3][e.pick % 4] }),
    noPush: () => publish({}, { isLocal: true }),
    fetch: () => {}, // changes only what this repository knows of the target branch, and that must not matter
    merge: ({ isWithHistory }) => merge(isWithHistory),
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
    foreign: ({ node, field = 'title' }) => change(node, withNew(main.at(-1).files.get(node), node, field, 'x')),
    foreignRemove: ({ node }) => change(node, undefined),
    /** Somebody moves a file to the name of a node that is not there. */
    rename: ({ node }) => {
      const files = new Map(main.at(-1).files);
      const to = NODES.find((n) => !files.has(n));
      if (!to || !files.has(node)) return;
      files.set(to, files.get(node));
      files.delete(node);
      commit(files);
    },
    // Back to one of the contents that the file had on the target branch before, or only one field of it.
    revert: ({ node, field = 'title', isPart, pick }) => {
      const now = main.at(-1).files.get(node);
      const earlier = main.map((c) => c.files.get(node)).filter((v, i, all) => v !== undefined && v !== now && all.indexOf(v) === i);
      const back = earlier[Math.max(0, earlier.length - 1 - (pick % earlier.length))];
      if (back !== undefined) change(node, isPart && now !== undefined ? write({ ...read(now), [field]: read(back)[field] }) : back);
    },
    /** Somebody reverts the last pull request of ours that was merged, for the files that are still as it left them. */
    revertMerge: () => {
      const c = main.findLast((x) => x.isMerge);
      if (!c) return;
      const files = new Map(main.at(-1).files);
      for (const n of differing(c.up.files, c.files)) if (files.get(n) === c.files.get(n)) { if (c.up.files.has(n)) files.set(n, c.up.files.get(n)); else files.delete(n); }
      commit(files);
    },
    // Somebody rewrites the target branch: the last commits become one, or go away.
    rewrite: ({ pick }) => {
      const under = main.at(-2 - (pick % 3));
      if (!under) return;
      const { files } = main.at(-1);
      main = lineOf(under);
      if (pick < 4) commit(files);
    },
    // Somebody puts one file of our open pull request onto the target branch by hand.
    cherryPick: ({ node }) => { if (pull?.tip.changed.has(node)) change(node, pull.tip.changed.get(node)); },
  };
  const isEdit = (op) => ['edit', 'editBack', 'remove', 'discard'].includes(op);
  for (const [at, event] of events.entries()) {
    const before = new Map(live);
    const message = doing[event.op](event);
    if (message) return { at, event, message };
    // Promise 1, once more from outside: whatever happened, only these events may touch the live plan.
    const isAllowed = isEdit(event.op) || ['main', 'mixed'].includes(event.take);
    if (!isAllowed && differing(before, live).length) return { at, event, message: `${differing(before, live)}: the live plan changed, and nobody said so` };
    watch(event, { live: new Map(live), main: main.at(-1).files, asked, pull: pull && { id: pull.id, state: pull.state } });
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
const PLAIN = ['merge', 'revertMerge', 'close', 'reopen', 'fetch', 'deleteBranch'];
const PUBLISHES = ['publish', 'publishFails', 'publishRace', 'publishLate', 'noPush'];
/** Events as a text: 'edit A, foreign B notes, revert C 3, publish take base'. A field that is not named is the title. */
export const inWords = (events) => events.map((e) => [
  e.op, ...(e.op === 'merge' && e.isWithHistory ? ['with-history'] : []), ...(PLAIN.includes(e.op) || PUBLISHES.includes(e.op) ? [] : ['rewrite', 'reopenOlder', 'publishKilled'].includes(e.op) ? [e.pick] : [e.node]),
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
    else if (rest[i] === 'with-history') e.isWithHistory = true;
    else Object.assign(e, rest[i].startsWith('only-') ? { field: rest[i].slice(5), isPart: true } : { field: rest[i] });
  }
  return e;
});
