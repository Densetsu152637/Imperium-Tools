// The three-way comparison behind `publish`. Pure. A side is a Map from file name to content ID; a missing file has none.
//   old       the target branch as the live plan last took it in
//   live      the live plan now
//   base      the target branch now
//   mainline  file name -> every content that the target branch gave the file since `old`, in order; undefined is a deletion
//   batches   for each batch that may still arrive, only the files it changed: file name -> content, undefined is a deletion

/**
 * Is everything that happened to a file on the target branch our own work coming back? Then its contents are those of our
 * batches, in the order of the batches. Anything else, a return to an earlier state included, was somebody else's decision.
 */
function isOurs(name, values, batches) {
  let from = 0;
  return values.every((value) => {
    const at = batches.findIndex((batch, i) => i >= from && batch.has(name) && batch.get(name) === value);
    from = at;
    return at >= 0;
  });
}

/**
 * Merge file by file. `take` maps a file name to 'live' or 'base', the decision about a conflict.
 * Returns { merged: Map, conflicts: [name], takenIn: [name] }; takenIn are the files the live plan gets from the target branch.
 */
export function mergeFiles({ old, live, base, mainline = new Map(), batches = [], take = new Map() }) {
  const names = [...new Set([...old.keys(), ...live.keys(), ...base.keys()])].sort();
  const merged = new Map();
  const conflicts = [];
  const takenIn = [];
  for (const name of names) {
    const [o, l, b] = [old, live, base].map((side) => side.get(name));
    const known = mainline.get(name) ?? [];
    const values = (known.length ? known.at(-1) : o) === b ? known : [...known, b];
    let result = l;
    if (l !== b && values.length > 0) {
      if (take.has(name)) result = take.get(name) === 'base' ? b : l;
      else if (isOurs(name, values, batches)) result = l;
      // The target branch had the content of the live plan and went on from there, so its content is the newer one.
      else if (l === o || values.includes(l)) result = b;
      else conflicts.push(name);
    }
    if (result !== l) takenIn.push(name);
    if (result !== undefined) merged.set(name, result);
  }
  return { merged, conflicts, takenIn };
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
