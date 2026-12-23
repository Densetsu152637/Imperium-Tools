// The decision behind `publish`: which content of a file counts, the one in the live plan or the one on the target branch.
// Pure, and all of it in here, so that a model test can try it with random sequences of events.
// A side is a Map from file name to content ID; a missing file has none, and a deletion counts as the content undefined.
//   old       the target branch as the live plan last took it in
//   live      the live plan now
//   base      the target branch now
//   mainline  file name -> every content that the target branch gave the file since `old`, in order
//   ours      file name -> every version that we ever began to push, in order: [{ content, fields, out }]. fields: what it
//             ever changed on the target branch. out: what it changes there from the end of our branch, as long as it has not
//             arrived, so that its first arrival is expected; otherwise null
/** Why root has to decide about a file. */
export const REASON = Object.freeze({ both: 'both', earlier: 'earlier', field: 'field', unclear: 'unclear' });

/** The fields that two contents give different values, each content as an object or null for a missing file. The ID stands for the file itself. */
export function changedFields(a, b) {
  if (!a || !b) return a === b ? [] : b ? Object.keys(b) : ['id'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

/** The way of a file on the target branch, from `o` to `b`. After a rewrite the new line may not show it. */
const wayOf = (known = [], o, b) => (known.length > 0 || o === b ? known : [b]);
const find = (list, content) => list.findIndex((x) => x.content === content);
/**
 * Is everything that happened to a file on the target branch since the content `start` the arrival of our branch, one version
 * after the other? A step that also changed other fields is not: somebody put our whole file over a later change there.
 */
const isArrival = (start, values, list, read) => values.every((value, i) => {
  const [from, at] = [i > 0 ? values[i - 1] : start, find(list, value)];
  if (at < 0 || !list[at].out || (i > 0 && at <= find(list, from))) return false;
  const [step, isOnOurs, { out }] = [changedFields(read(from), read(value)), find(list, from) >= 0, list[at]];
  if (out.includes('id') && !step.includes('id') && !isOnOurs) return false; // a node that we added, over another one
  return step.every((k) => out.includes(k) || (k === 'id' && isOnOurs));
});

/**
 * Decide file by file. `take` maps a file name to 'live' or 'base', root's answer to a conflict. isRewritten says that the
 * target branch no longer contains `old`; then mainline is only what its new line shows, and more may have happened. read
 * gives a content as an object of its fields, or null for undefined.
 * Returns { merged: Map, conflicts: Map<name, { reason, fields }>, takenIn: [name] }; takenIn are the files that the live plan
 * gets from the target branch. Git merges files line by line, so one field of an earlier version of ours can come back beside
 * a change of somebody else. Therefore a file is never among them without an answer of root if it is an earlier version of
 * ours, or if the target branch changed a field that an earlier version had changed too, and the value is not the live one.
 */
export function decide({ old, live, base, read, mainline = new Map(), ours = new Map(), take = new Map(), isRewritten = false }) {
  const names = [...new Set([...old.keys(), ...live.keys(), ...base.keys()])].sort();
  const merged = new Map();
  const conflicts = new Map();
  const takenIn = [];
  for (const name of names) {
    const [o, l, b] = [old, live, base].map((side) => side.get(name));
    const known = mainline.get(name) ?? [];
    const values = wayOf(known, o, b);
    const list = ours.get(name) ?? [];
    const isEarlier = (value) => find(list, value) >= 0;
    // When the target branch was rewritten, contents may have come and gone there unseen. That matters where our branch may
    // have arrived, and for an edit of a file that the new line touched.
    const isUnclear = isRewritten && (list.some((x) => x.out) || (l !== o && known.length > 0));
    // The target branch had the content of the live plan, last at this place, and went on from there.
    const at = values.lastIndexOf(l);
    const isBehind = l === o || at >= 0;
    const since = values.slice(at + 1);
    let result = l;
    if (l !== b && (values.length > 0 || isUnclear)) {
      const differ = changedFields(read(l), read(b));
      const steps = new Set(since.flatMap((value) => changedFields(read(at >= 0 ? l : o), read(value))));
      const back = differ.filter((k) => steps.has(k) && list.some((x) => x.content !== l && x.fields.includes(k)));
      if (take.has(name)) result = take.get(name) === 'base' ? b : l;
      else if (isUnclear) conflicts.set(name, { reason: REASON.unclear, fields: differ });
      else if (isArrival(o, values, list, read)) result = l; // the live plan went on after that batch, and the next one brings that
      else if (isEarlier(b)) conflicts.set(name, { reason: REASON.earlier, fields: differ });
      else if (back.length > 0 && (isBehind || !isRewritten)) conflicts.set(name, { reason: REASON.field, fields: back });
      else if (isBehind && !since.some(isEarlier)) result = b;
      else conflicts.set(name, { reason: isRewritten ? REASON.unclear : REASON.both, fields: differ });
    }
    if (result !== l) takenIn.push(name);
    if (result !== undefined) merged.set(name, result);
  }
  return { merged, conflicts, takenIn };
}

/**
 * The files of a new batch as versions: Map<name, { content, fields, out }>. over: the end of our branch, on which it is made,
 * or null. If that is merged first, the batch also brings what differs from it. The ID
 * is in out only if the batch adds or removes the node on the target branch.
 */
export function versionsOf({ files, base, over, read }) {
  return new Map(differing(base, files).map((name) => {
    const fields = changedFields(read(base.get(name)), read(files.get(name)));
    return [name, { content: files.get(name), fields, out: [...new Set([...fields, ...(over ? changedFields(read(over.get(name)), read(files.get(name))).filter((k) => k !== 'id') : [])])] }];
  }));
}

/**
 * `ours` when the end of our branch is not the newest batch, because its push did not end: only what that end really changes
 * is expected. tip: file name -> { content, fields }.
 */
export const expect = (ours, tip) => new Map([...ours].map(([name, list]) => {
  const end = tip.get(name);
  return [name, list.map((x) => (end && x.out && x.content === end.content ? { ...x, out: x.out.filter((k) => end.fields.includes(k)) } : x))];
}));

/** The next value of `out` for a version at the end of our branch, after the target branch went from `start` through `values` to `base`. */
function stillOut(x, { start, values, base, list, read }) {
  const missing = changedFields(read(base), read(x.content));
  const rest = x.out.filter((k) => missing.includes(k));
  if (rest.length === 0 || values.includes(x.content)) return null;
  if (isArrival(start, values, list, read)) return rest;
  // Somebody else was there. If a field of this version was changed meanwhile, or had arrived and is gone again, then it
  // cannot arrive as it is, or it would be a second time.
  const now = changedFields(read(start), read(base));
  const wasThere = values.some((value) => { const other = changedFields(read(value), read(x.content)); return rest.some((k) => !other.includes(k)); });
  const isBlocked = now.some((k) => k === 'id' || rest.includes(k)) || (x.content === undefined && now.length > 0);
  return wasThere || isBlocked ? null : rest;
}

/**
 * The next value of `ours` after a comparison, with the same sides as `decide`.
 *   tip      file name -> { content, fields }: what the end of our branch changes, or null when the branch is gone
 *   batch    `versionsOf` the new batch; when its push was refused, its versions are remembered but not expected
 *   takenIn  from `decide`. An earlier version of ours can be there only because root chose it, and then it is none any more
 */
export function remember({ ours, old, base, read, mainline = new Map(), tip = null, batch = new Map(), isRefused = false, takenIn = [] }) {
  const next = new Map();
  for (const [name, list] of ours) {
    const [start, now] = [old.get(name), base.get(name)];
    const way = { start, values: wayOf(mainline.get(name), start, now), base: now, list, read };
    const isAtEnd = (content) => Boolean(tip?.has(name)) && tip.get(name).content === content;
    next.set(name, list.filter((x) => !(takenIn.includes(name) && x.content === way.base))
      .map((x) => ({ ...x, out: x.out && isAtEnd(x.content) ? stillOut(x, way) : null })));
  }
  for (const [name, version] of batch) addVersion(next, name, isRefused ? { ...version, out: null } : version);
  return next;
}

/** Put a version at the end of the list of its file. If it is there already, it keeps what was known of it. */
export function addVersion(ours, name, version) {
  const list = ours.get(name) ?? [];
  const same = list.find((x) => x.content === version.content);
  ours.set(name, [...list.filter((x) => x !== same), { content: version.content, fields: [...new Set([...(same?.fields ?? []), ...version.fields])], out: version.out ?? same?.out ?? null }]);
}

/** Names whose content differs between two sides. */
export const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
