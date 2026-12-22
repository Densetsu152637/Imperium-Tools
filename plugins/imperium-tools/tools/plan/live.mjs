// One live copy of a plan that every worktree and every host edits, and how a command finds it.
//   registry    <state folder>/live.json: plan key -> { name, worktree, plan, base }
//   claim file  plan-claim.json in the private Git folder of the claimed worktree, so it can never be committed
// The live copy is a linked, locked Git worktree with a detached HEAD that holds only the plan folder.
import fs from 'node:fs';
import path from 'node:path';
import { git, realPath, worktreeOf } from './git.mjs';
import { HISTORY_FILE } from './history.mjs';
import { attempt, err, ok, usageErr } from './result.mjs';
import { notAllowed } from './rights.mjs';
import { planKey, stateDir } from './state.mjs';
import { withLock } from './store.mjs';

/** Exit code when a command would write to a branch's own copy of a plan that has a live one. */
const COPY_EXIT = 6;
const FORMAT = 1;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const CLAIM_FILE = 'plan-claim.json';
const registryFile = (env) => path.join(stateDir(env), 'live.json');
const isText = (v) => typeof v === 'string' && v !== '';

/** The registered live plans: { <key>: { name, worktree, plan, base } }. A registry that cannot be read is an error. */
export function readRegistry(env) {
  const file = registryFile(env);
  if (!fs.existsSync(file)) return ok({});
  const read = attempt(() => JSON.parse(fs.readFileSync(file, 'utf8')));
  const plans = read.ok && read.value?.format === FORMAT ? read.value.plans : null;
  const isSound = plans && typeof plans === 'object' && Object.values(plans).every((p) => p && ['name', 'worktree', 'plan', 'base'].every((k) => isText(p[k])));
  return isSound ? ok(plans) : err(`the registry of live plans ${file} cannot be read by this version; nothing was done`);
}

const samePath = (a, b) => attempt(() => realPath(a) === realPath(b)).value === true;
const present = (plan) => (fs.existsSync(path.join(plan.plan, 'plan.json')) ? ok(plan)
  : err(`the live plan "${plan.name}" is registered at ${plan.plan}, but no plan is there. Nothing was done; the coordinating session has to restore it`));

/**
 * Find the plan a command means. `given` is @<name> or a folder. Returns { dir, live, copyOf }: `live` is the entry when the
 * folder is the live copy; `copyOf` is the entry when it is another branch's copy of a plan that has a live one.
 */
export function locatePlan(env, given) {
  const plans = readRegistry(env);
  if (!plans.ok) return plans;
  const entries = Object.entries(plans.value).map(([key, p]) => ({ key, ...p }));
  if (given.startsWith('@')) {
    const named = entries.find((p) => p.name === given.slice(1));
    if (!named) return err(`no live plan is called ${given}${entries.length ? ` (known: ${entries.map((p) => `@${p.name}`).join(', ')})` : ''}`);
    const there = present(named);
    return there.ok ? ok({ dir: named.plan, live: named, copyOf: null }) : there;
  }
  const dir = path.resolve(given);
  const live = entries.find((p) => samePath(p.plan, dir));
  if (live || entries.length === 0 || !fs.existsSync(dir)) return ok({ dir, live: live ?? null, copyOf: null });
  const key = planKey(dir);
  return ok({ dir, live: null, copyOf: key.ok ? entries.find((p) => p.key === key.value) ?? null : null });
}

export const refuseCopy = (copyOf) => ({
  ...err(`this folder is a branch's own copy of the plan. Edits belong into the live plan @${copyOf.name} at ${copyOf.plan}; here you may only read. Nothing was changed`),
  exit: COPY_EXIT, data: { code: 'not-the-live-plan', live: { name: copyOf.name, plan: copyOf.plan } },
});

const NO_CLAIM = 'this folder holds no claim on a node. Here you may read the plan. If you were given a node, change to its worktree in the same command; otherwise ask the coordinating session to claim one for this folder';

/** The claim file of the worktree that holds `cwd`: { top, claim: { key, plan, node, token } }. There is no way to name another folder. */
export function readClaimFile(cwd) {
  const at = worktreeOf(cwd);
  const read = at && attempt(() => JSON.parse(fs.readFileSync(path.join(at.gitDir, CLAIM_FILE), 'utf8')));
  const claim = read?.ok ? read.value : null;
  if (claim?.format !== FORMAT || !['key', 'plan', 'node', 'token'].every((k) => isText(claim[k]))) return notAllowed(NO_CLAIM, { code: 'no-claim' });
  return ok({ top: at.top, claim });
}

/** The plan of a claim: the live copy if there is one by now, otherwise the folder it was claimed in. */
export function planOfClaim(env, claim) {
  const plans = readRegistry(env);
  if (!plans.ok) return plans;
  const entry = plans.value[claim.key];
  if (!entry) return ok({ dir: claim.plan, live: null, copyOf: null });
  const there = present({ key: claim.key, ...entry });
  return there.ok ? ok({ dir: entry.plan, live: there.value, copyOf: null }) : there;
}

export function writeClaimFile(gitDir, claim) {
  return attempt(() => {
    const file = path.join(gitDir, CLAIM_FILE);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ format: FORMAT, ...claim }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  });
}

/** Kinds of network file system that Linux reports (NFS, SMB, CIFS, SMB2). */
const NETWORK_TYPES = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42]);
/** True for a folder on another machine, where file times and locks cannot be trusted. Judged by its nearest existing parent. */
export function isNetworkPath(target) {
  if (/^[\\/]{2}[^\\/?.]/.test(target)) return true;
  let at = path.resolve(target);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const real = attempt(() => fs.realpathSync.native(at));
  if (!real.ok) return true;
  if (/^\\\\(?:\?\\UNC\\|[^?.])/i.test(real.value)) return true;
  return process.platform === 'linux' && NETWORK_TYPES.has(attempt(() => fs.statfsSync(at).type).value);
}

const sparsePattern = (inside) => `/${inside.replace(/[\\*?[\]!#]/g, '\\$&')}/`;

/** Create and register the live copy of the plan in `source`. input: { name, dir, base } */
export function initLive(ctx, source, { name, dir, base }) {
  if (!name || !dir || !base) return usageErr('live init needs --plan <folder>, --name <name>, --dir <new folder> and --base <branch>');
  if (!NAME_RE.test(name)) return usageErr('--name takes 1 to 40 letters, digits, dots, dashes and underscores');
  if (isNetworkPath(dir)) return err(`${dir} is on another machine. File times and locks are not reliable there, so a live plan needs a local disk`);
  const target = path.resolve(dir);
  if (fs.existsSync(target)) return err(`${target} exists already; name a new folder`);
  const at = worktreeOf(source);
  if (!at) return err(`${source} is not in a Git repository`);
  const inside = path.posix.relative(at.top, realPath(source));
  if (!inside) return err('the plan is the whole repository; a live plan needs a folder of its own');
  const key = planKey(source);
  if (!key.ok) return key;
  const commit = [`refs/remotes/origin/${base}`, `refs/heads/${base}`].map((ref) => git(source, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).find((r) => r.ok && r.value);
  if (!commit) return err(`no branch ${base} here or on origin; fetch it first`);
  if (!git(source, 'cat-file', '-e', `${commit.value}:${inside}/plan.json`).ok) return err(`branch ${base} has no plan at ${inside}`);

  const folder = stateDir(ctx.env);
  const made = attempt(() => fs.mkdirSync(folder, { recursive: true, mode: 0o700 }));
  if (!made.ok) return made;
  return withLock(folder, () => {
    const plans = readRegistry(ctx.env);
    if (!plans.ok) return plans;
    const taken = Object.entries(plans.value).find(([k, p]) => k === key.value || p.name === name);
    if (taken) return err(taken[0] === key.value ? `this plan already has a live copy: @${taken[1].name} at ${taken[1].plan}` : `another live plan is called ${name}`);
    const added = git(source, 'worktree', 'add', '--detach', '--no-checkout', target, commit.value);
    if (!added.ok) return added;
    const steps = [
      () => git(target, 'sparse-checkout', 'set', '--no-cone', sparsePattern(inside)),
      () => git(target, 'checkout', '--detach', commit.value),
      () => git(target, 'worktree', 'lock', '--reason', `live plan ${name}`, target),
      () => excludeHistory(at.commonDir),
      () => {
        const plan = { name, worktree: realPath(target), plan: realPath(path.join(target, inside)), base };
        const temp = `${registryFile(ctx.env)}.${process.pid}.tmp`;
        return attempt(() => {
          fs.writeFileSync(temp, `${JSON.stringify({ format: FORMAT, plans: { ...plans.value, [key.value]: plan } }, null, 2)}\n`);
          fs.renameSync(temp, registryFile(ctx.env));
          return plan;
        });
      },
    ];
    let last;
    for (const step of steps) {
      last = step();
      if (last.ok) continue;
      git(source, 'worktree', 'unlock', target);
      git(source, 'worktree', 'remove', '--force', target);
      return last;
    }
    return ok({ ...last.value, commit: commit.value });
  }, { lockWaitMs: ctx.lockWaitMs, progress: ctx.progress });
}

/** Keep the history out of Git through the repository's own exclude file, which is never committed. */
function excludeHistory(commonDir) {
  return attempt(() => {
    const file = path.join(commonDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!text.split(/\r?\n/).includes(HISTORY_FILE)) fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${HISTORY_FILE}\n`);
  });
}
