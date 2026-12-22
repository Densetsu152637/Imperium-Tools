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
  const settledUpTo = lastArrivals(batches);
  return batches.map(({ changed }, i) => new Map([...changed].filter(([name]) => !(settledUpTo.get(name) >= i))));
}

/** File name -> the number of the last batch whose content of that file has arrived. It settles all batches before it. */
const lastArrivals = (batches) => new Map(batches.flatMap((b, i) => [...b.changed.keys()].filter((name) => hasArrived(b, name)).map((name) => [name, i])));
const hasArrived = ({ changed, since }, name) => Boolean(since?.get(name)?.includes(changed.get(name)));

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
 * Of the batches that are still kept, those that may have arrived: all that were pushed. tip is the batch at the end of our
 * branch on origin, or null when the branch is gone; isBegun(batch) tells whether a push of it was begun and not clearly
 * refused. A batch after tip counts too: tip is an older one again when somebody reopens a closed pull request.
 */
export const arrivable = ({ batches, tip, isBegun }) => batches.filter((b) => b === tip || isBegun(b));

/**
 * After a comparison: the numbers of the batches that are still needed. A batch goes when everything it claims has arrived and
 * the claims of the others stay as they are without it, so no later decision can come out differently. The last one always
 * stays, because our branch may come back with it, and so does the one with the number `tip`. isRewritten: what the new line
 * of the target branch shows is no proof that something arrived.
 */
export function stillNeeded({ batches, mainline = new Map(), isRewritten = false, tip = -1 }) {
  const names = isRewritten ? [] : [...mainline.keys()];
  const now = batches.map((b) => ({ ...b, since: b.since && new Map([...b.since, ...names.map((name) => [name, [...(b.since.get(name) ?? []), ...mainline.get(name)]])]) }));
  const claims = outstanding(now);
  const settledUpTo = lastArrivals(now);
  const needsWitness = new Set(); // files of kept batches that only a later batch shows as settled
  return now.flatMap((batch, i) => {
    const names = [...batch.changed.keys()];
    const isWitness = names.some((name) => settledUpTo.get(name) === i && needsWitness.has(name));
    if (i < now.length - 1 && i !== tip && claims[i].size === 0 && !isWitness) return [];
    for (const name of names) if (hasArrived(batch, name)) needsWitness.delete(name); else needsWitness.add(name);
    return [i];
  });
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
