// Identity and byte-for-byte cutover checks for a live plan kept in the primary checkout.
import fs from 'node:fs';
import path from 'node:path';
import { git, realPath, worktreeOf } from './git.mjs';
import { HISTORY_FILE } from './history.mjs';
import { isPlanFile } from './plan-git.mjs';
import { attempt, err, ok } from './result.mjs';
import { hasTransaction } from './transaction.mjs';

export const PRIMARY_MODE = 'primary';
export const PRIMARY_BASE = 'main';
export const PRIMARY_BRANCH = 'refs/heads/main';
export const PRIMARY_MARKER_FORMAT = 2;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const isPrimary = (entry) => entry?.mode === PRIMARY_MODE;
export const validPrimaryEntry = (entry) => entry.base === PRIMARY_BASE && entry.branch === PRIMARY_BRANCH && typeof entry.auditBase === 'string' && OID.test(entry.auditBase);

export function primaryLocation(dir) {
  const at = worktreeOf(dir);
  if (!at.ok) return at;
  if (!at.value || at.value.gitDir !== at.value.commonDir) return err('a primary live plan needs the primary Git checkout');
  const branch = git(dir, 'symbolic-ref', '--quiet', 'HEAD');
  if (!branch.ok || branch.value !== PRIMARY_BRANCH) return err('the primary checkout must be on main to write the live plan');
  const physical = attempt(() => realPath(dir));
  if (!physical.ok) return physical;
  const inside = path.posix.relative(at.value.top, physical.value);
  if (!inside || inside === '..' || inside.startsWith('../') || path.posix.isAbsolute(inside)) return err('the primary live plan needs a folder inside the primary checkout');
  const valid = primaryFiles(physical.value);
  return valid.ok ? ok({ ...at.value, plan: physical.value, inside }) : valid;
}

export function matchesPrimaryMarker(entry, marker, at) {
  return marker?.format === PRIMARY_MARKER_FORMAT && isPrimary(marker) && marker.key === entry.key &&
    at.top === entry.worktree && at.plan === entry.plan && marker.inside === at.inside &&
    ['name', 'worktree', 'plan', 'base', 'branch', 'auditBase'].every((name) => marker[name] === entry[name]);
}

function primaryFiles(dir) {
  const inspected = attempt(() => {
    const kind = (name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    return kind('plan.json')?.isFile() && kind(HISTORY_FILE)?.isFile() &&
      (kind('nodes')?.isDirectory() ?? true) && (kind('policy.json')?.isFile() ?? true);
  });
  return inspected.ok && inspected.value ? ok(null) : err('the primary plan needs regular plan files and a regular history file');
}

function cutoverFiles(dir) {
  return attempt(() => {
    const nodes = path.join(dir, 'nodes');
    const stat = fs.lstatSync(nodes, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return null;
    const names = (stat ? fs.readdirSync(nodes) : []).map((name) => `nodes/${name}`).filter(isPlanFile).sort();
    if (fs.lstatSync(path.join(dir, 'policy.json'), { throwIfNoEntry: false })) names.unshift('policy.json');
    return ['plan.json', HISTORY_FILE, ...names];
  });
}

/** Registration never copies or repairs files. Compare the staged graph and its original history under both plan locks. */
export function compareCutover(source, target) {
  if (hasTransaction(source) || hasTransaction(target)) return err('finish any interrupted plan transaction before registering the primary checkout');
  const compared = attempt(() => {
    const a = cutoverFiles(source);
    const b = cutoverFiles(target);
    if (!a.ok || !b.ok || !a.value || !b.value || JSON.stringify(a.value) !== JSON.stringify(b.value)) return 'the plan file sets differ or cannot be read';
    for (const name of a.value) {
      const [old, next] = [source, target].map((dir) => path.join(dir, name));
      if (![old, next].every((file) => fs.lstatSync(file).isFile())) return `${name} must be a regular file in both copies`;
      if (!fs.readFileSync(old).equals(fs.readFileSync(next))) return `${name} differs between the two copies`;
    }
    return null;
  });
  if (!compared.ok) return compared;
  return compared.value ? err(compared.value) : ok(null);
}