// The decision behind `publish`: which content of a file counts, the one in the live plan or the one on the target branch.
// Pure, and all of it in here, so that a model test can try it with random sequences of events.
// A side is a Map from file name to content ID; a missing file has none.
//   old       the target branch as the live plan last took it in
//   live      the live plan now
//   base      the target branch now
//   mainline  file name -> every content that the target branch gave the file since `old`, in order; undefined is a deletion
//   batches   the commits of ours that may have arrived since `old`, oldest first: { changed, since }. changed holds only the
//             files that the batch changed, file name -> content; since is like mainline, from the commit under the batch to `old`,
//             or null when the target branch was rewritten since that commit, and nobody can tell what arrived

/**
 * What of our batches can still arrive on the target branch: for each batch the files whose content did not arrive before
 * `old`. If somebody puts such a content back later, that is a change of theirs and not our work coming back.
 */
function outstanding(batches) {
  const hasArrived = (name, i) => batches.some((b, k) => k >= i && b.changed.has(name) && b.since?.get(name)?.includes(b.changed.get(name)));
  return batches.map(({ changed }, i) => new Map([...changed].filter(([name]) => !hasArrived(name, i))));
}

/**
 * Is everything that happened to a file on the target branch our own work coming back? Then its contents are those of our
 * batches, in the order of the batches. Anything else, a return to an earlier state included, was somebody else's decision.
 */
function isOurs(name, values, claims) {
  let from = 0;
  return values.every((value) => {
    const at = claims.findIndex((claim, i) => i >= from && claim.has(name) && claim.get(name) === value);
    from = at;
    return at >= 0;
  });
}

/**
 * Decide file by file. `take` maps a file name to 'live' or 'base', root's decision about a conflict. isRewritten says that
 * the target branch no longer contains `old`; then mainline is only what its new line shows, and more may
 * have happened.
 * Returns { merged: Map, conflicts: [name], takenIn: [name] }; takenIn are the files that the live plan gets from the target branch.
 */
export function decide({ old, live, base, mainline = new Map(), batches = [], take = new Map(), isRewritten = false }) {
  const names = [...new Set([...old.keys(), ...live.keys(), ...base.keys()])].sort();
  const claims = outstanding(batches);
  const certain = claims.map((claim, i) => (batches[i].since ? claim : new Map()));
  const merged = new Map();
  const conflicts = [];
  const takenIn = [];
  for (const name of names) {
    const [o, l, b] = [old, live, base].map((side) => side.get(name));
    const known = mainline.get(name) ?? [];
    const values = known.length > 0 || o === b ? known : [b];
    const isClaimed = (value) => claims.some((claim) => claim.has(name) && claim.get(name) === value);
    // When the target branch was rewritten, contents may have come and gone there unseen. Then root decides about every file
    // that our batches could have reached, and about an edit of a file that the new line touched. The last batch can even
    // arrive a second time, because the rewrite may have removed it.
    const isUnclear = isRewritten && (claims.some((claim) => claim.has(name)) || batches.at(-1)?.changed.has(name) || (l !== o && known.length > 0));
    // The target branch had the content of the live plan and went on from there without our help, so its content is newer.
    // If our own work came after it, the live plan had left that work on purpose, for example with --discard.
    const isBehind = l === o ? !values.some(isClaimed) : values.includes(l) && !values.slice(values.lastIndexOf(l) + 1).some(isClaimed);
    let result = l;
    if (l !== b && (values.length > 0 || isUnclear)) {
      if (take.has(name)) result = take.get(name) === 'base' ? b : l;
      else if (isUnclear) conflicts.push(name);
      else if (isOurs(name, values, certain)) result = l;
      else if (isBehind) result = b;
      else conflicts.push(name);
    }
    if (result !== l) takenIn.push(name);
    if (result !== undefined) merged.set(name, result);
  }
  return { merged, conflicts, takenIn };
}

/**
 * Of the batches that are still kept, oldest first, those that may have arrived since the last comparison: only what was
 * pushed. tip is the batch at the end of our branch on origin, or null when the branch is gone; nothing after it was pushed.
 * isBegun(batch) tells whether a push of it was begun and not clearly refused.
 */
export function arrivable({ batches, tip, isBegun }) {
  const begun = batches.filter((b) => b === tip || isBegun(b));
  return tip === null ? begun : begun.slice(0, begun.indexOf(tip) + 1);
}

/**
 * After a comparison: the numbers of the batches that are still needed. A batch goes when everything it claims has arrived and
 * the claims of the others stay as they are without it, so no later decision can come out differently. The last one always
 * stays, because our branch may come back with it. After a rewrite of the target branch only the last one can still arrive.
 */
export function stillNeeded({ batches, mainline = new Map(), isRewritten = false }) {
  const last = batches.length - 1;
  if (isRewritten || last < 1) return last < 0 ? [] : [last];
  const names = [...mainline.keys()];
  const now = batches.map((b) => ({ ...b, since: b.since && new Map([...b.since, ...names.map((name) => [name, [...(b.since.get(name) ?? []), ...mainline.get(name)]])]) }));
  const claims = outstanding(now);
  let kept = now.map((_, i) => i);
  for (let i = 0; i < last; i += 1) {
    if (claims[i].size > 0) continue;
    const rest = kept.filter((k) => k !== i);
    // Without a batch the others can only claim more, never less, so their number tells.
    if (outstanding(rest.map((k) => now[k])).every((claim, at) => claim.size === claims[rest[at]].size)) kept = rest;
  }
  return kept;
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
