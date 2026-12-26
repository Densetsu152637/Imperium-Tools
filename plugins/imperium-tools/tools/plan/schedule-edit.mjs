import { resolveExternal, scheduleWithLinks } from './external.mjs';
import { REQUIREMENTS_SCHEMA_VERSION } from './requirements.mjs';
import { err } from './result.mjs';
import { introducedCycle } from './schedule.mjs';
import { editing } from './snapshot.mjs';

/** Apply a graph edit on a locked whole snapshot. Known facts are read once and never refreshed here. */
export function editingSchedule(ctx, edit) {
  return editing(ctx, (after, before) => {
    const result = edit(after);
    if (!result.ok || after.plan.schema !== REQUIREMENTS_SCHEMA_VERSION) return result;
    const outside = resolveExternal(ctx, after.plan, after.nodes.values());
    const cycle = introducedCycle(scheduleWithLinks(ctx, before, outside), scheduleWithLinks(ctx, after, outside));
    return cycle ? err(`that would make a cycle: ${cycle.message}; nothing was written`) : result;
  });
}
