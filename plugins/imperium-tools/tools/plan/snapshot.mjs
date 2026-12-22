// Reading and editing a plan under its lock, for the commands of plan.mjs. ctx: { dir, expected, io, lockWaitMs }.
import { err } from './result.mjs';
import { cloneState, loadPlan, planRevision, saveState, withLock } from './store.mjs';

/** Compare under the lock before using the snapshot for either a decision or an edit. */
export function loadSnapshot(ctx) {
  const state = loadPlan(ctx.dir);
  if (!state.ok || ctx.expected === undefined) return state;
  return planRevision(state.value) === ctx.expected ? state : err('stale revision: read the plan again before editing');
}

/** Keep the snapshot stable through the last render rename. Check also needs malformed records. */
export function reading(ctx, fn, load = loadSnapshot) {
  return withLock(ctx.dir, () => {
    const state = load(ctx);
    return state.ok ? fn(state.value) : state;
  }, ctx);
}

/** Run an edit under the lock: load, apply to a clone, save only the difference, all or nothing. */
export function editing(ctx, fn) {
  return withLock(ctx.dir, () => {
    const before = loadSnapshot(ctx);
    if (!before.ok) return before;
    const after = cloneState(before.value);
    const done = fn(after, before.value);
    if (!done.ok) return done;
    const saved = saveState(ctx.dir, before.value, after, ctx.io);
    return saved.ok ? done : saved;
  }, ctx);
}
