// The decision behind `publish`: which content of a file counts, the one in the live plan or the one on the target branch.
// Pure, and all of it in here, so that a model test can try it with random sequences of events.
// A side is a Map from file name to content ID; a missing file has none, and a deletion counts as the content undefined.
//   old       the target branch as the live plan last took it in
//   live      the live plan now
//   base      the target branch now
//   mainline  file name -> every content that the target branch gave the file since `old`, in order
//   ours      file name -> every content that we ever began to push, in order: [{ content, isOut }]. isOut: it is at the end
//             of our branch and has not arrived, so its first arrival is expected
/** Why root has to decide about a file. */
export const REASON = Object.freeze({ both: 'both', earlier: 'earlier', unclear: 'unclear' });

const find = (list, content) => list.findIndex((x) => x.content === content);
/** Is everything that happened to a file on the target branch the arrival of our branch, one content after the other? */
const isArrival = (values, list) => values.every((value, i) => {
  const at = find(list, value);
  return at >= 0 && list[at].isOut && (i === 0 || at > find(list, values[i - 1]));
});

/**
 * Decide file by file. `take` maps a file name to 'live' or 'base', root's answer to a conflict. isRewritten says that the
 * target branch no longer contains `old`; then mainline is only what its new line shows, and more may have happened.
 * Returns { merged: Map, conflicts: Map<name, REASON>, takenIn: [name] }; takenIn are the files that the live plan gets from
 * the target branch. An earlier content of ours is never among them: without an answer of root it cannot become live again.
 */
export function decide({ old, live, base, mainline = new Map(), ours = new Map(), take = new Map(), isRewritten = false }) {
  const names = [...new Set([...old.keys(), ...live.keys(), ...base.keys()])].sort();
  const merged = new Map();
  const conflicts = new Map();
  const takenIn = [];
  for (const name of names) {
    const [o, l, b] = [old, live, base].map((side) => side.get(name));
    const known = mainline.get(name) ?? [];
    const values = known.length > 0 || o === b ? known : [b];
    const list = ours.get(name) ?? [];
    const isEarlier = (value) => find(list, value) >= 0;
    // When the target branch was rewritten, contents may have come and gone there unseen. That matters where our branch may
    // have arrived, and for an edit of a file that the new line touched.
    const isUnclear = isRewritten && (list.some((x) => x.isOut) || (l !== o && known.length > 0));
    // The target branch had the content of the live plan, last at this place, and went on from there without any of ours.
    const at = values.lastIndexOf(l);
    const isBehind = (l === o || at >= 0) && !values.slice(at + 1).some(isEarlier);
    let result = l;
    if (l !== b && (values.length > 0 || isUnclear)) {
      if (take.has(name)) result = take.get(name) === 'base' ? b : l;
      else if (isUnclear) conflicts.set(name, REASON.unclear);
      else if (isArrival(values, list)) result = l; // the live plan went on after that batch, and the next one brings that
      else if (isEarlier(b)) conflicts.set(name, REASON.earlier);
      else if (isBehind) result = b;
      else conflicts.set(name, isRewritten ? REASON.unclear : REASON.both);
    }
    if (result !== l) takenIn.push(name);
    if (result !== undefined) merged.set(name, result);
  }
  return { merged, conflicts, takenIn };
}

/**
 * The next value of `ours` after a comparison. What has been on the target branch, or is not at the end of our branch any
 * more, is not expected again.
 *   tip      the files that the end of our branch changes, or null when the branch is gone
 *   batch    the files of the new batch; when its push was refused, they are remembered but not expected
 *   takenIn  from `decide`. An earlier content of ours can be there only because root chose it, and then it is none any more
 */
export function remember({ ours, base, mainline = new Map(), tip = null, batch = new Map(), isRefused = false, takenIn = [] }) {
  const next = new Map();
  for (const [name, list] of ours) {
    const wasThere = (content) => content === base.get(name) || (mainline.get(name) ?? []).includes(content);
    const isAtEnd = (content) => tip !== null && tip.has(name) && tip.get(name) === content;
    next.set(name, list.filter((x) => !(takenIn.includes(name) && x.content === base.get(name)))
      .map((x) => ({ content: x.content, isOut: x.isOut && isAtEnd(x.content) && !wasThere(x.content) })));
  }
  for (const [name, content] of batch) {
    const list = next.get(name) ?? [];
    const isOut = !isRefused || list.some((x) => x.content === content && x.isOut);
    next.set(name, [...list.filter((x) => x.content !== content), { content, isOut }]);
  }
  return next;
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
