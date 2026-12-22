// The three-way comparison behind `publish`. Pure. A side is a Map from file name to content ID; a missing file has none.
//   old      the target branch as the live plan last took it in
//   live     the live plan now
//   base     the target branch now
//   batches  what earlier batches published, so that our own work coming back is not taken for somebody else's

/**
 * Merge file by file. `take` maps a file name to 'live' or 'base', the decision about a conflict.
 * Returns { merged: Map, conflicts: [name], takenIn: [name] }; takenIn are the files the live plan gets from the target branch.
 */
export function mergeFiles({ old, live, base, batches = [], take = new Map() }) {
  const names = [...new Set([...old.keys(), ...live.keys(), ...base.keys()])].sort();
  const merged = new Map();
  const conflicts = [];
  const takenIn = [];
  for (const name of names) {
    const [o, l, b] = [old, live, base].map((side) => side.get(name));
    const isOurs = batches.some((batch) => batch.get(name) === b);
    let result = l;
    if (l === b || b === o) result = l;
    else if (take.has(name)) result = take.get(name) === 'base' ? b : l;
    // Before "only the target branch changed": the live file may have gone back to the old state after that batch.
    else if (isOurs) result = l;
    else if (l === o) result = b;
    else conflicts.push(name);
    if (result !== l) takenIn.push(name);
    if (result !== undefined) merged.set(name, result);
  }
  return { merged, conflicts, takenIn };
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
