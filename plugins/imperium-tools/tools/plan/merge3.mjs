// The decision behind `publish`, pure, so that a model test can try it with random sequences of events. It has one rule:
// nothing on the target branch changes the live plan by itself. A side is a Map from file name to content ID; a missing file
// has none.

/** The fields that two contents give different values, each content as an object or null for a missing file. The ID stands for the file itself. */
export function changedFields(a, b) {
  if (!a || !b) return a === b ? [] : b ? Object.keys(b) : ['id'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();

/** Files that somebody may have changed on the target branch: it moved away from `old`, and not to what the live plan has. */
export const movedOn = ({ old, live, base }) => differing(old, base).filter((name) => base.get(name) !== live.get(name));

/**
 * Decide file by file.
 *   old     the target branch at the last publish
 *   live    the live plan now
 *   base    the target branch now
 *   isOurs  (name, content) -> did a batch of ours bring this file to this content? Then it only arrived, and live stays.
 *   take    file name -> 'main' or 'live', root's answer
 * Returns { merged: Map, asked: [name], takenIn: [name] }: what the next batch holds, the files that need an answer of root and
 * have none, and those that get the content of the target branch because root said so.
 */
export function decide({ old, live, base, isOurs, take = new Map() }) {
  const foreign = movedOn({ old, live, base }).filter((name) => !isOurs(name, base.get(name)));
  const takenIn = foreign.filter((name) => take.get(name) === 'main');
  const merged = new Map(live);
  for (const name of takenIn) if (base.has(name)) merged.set(name, base.get(name)); else merged.delete(name);
  return { merged, asked: foreign.filter((name) => !take.has(name)), takenIn };
}
