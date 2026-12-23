#!/usr/bin/env node
// merge-check: may this pull request head be merged? Reads GitHub and prints an answer; it changes nothing.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain, tryCatch } from './lib/helpers.mjs';
import { decide } from './merge-check/decide.mjs';
import { collect, realGh } from './merge-check/github.mjs';
import { gitEnv } from './plan/git.mjs';

const USAGE = `usage: merge-check.mjs <pull request number> --repo <owner/name> --head <full sha>
         --class ordinary|security|train --evidence local-proof|hosted-ci
         [--gate <check name>]... [--proof-script <file> --receipt <file> [--checkout <folder>]]
         [--max-open <n>] [--method merge|squash|rebase] [--json]
Reads only. Exit 0 may merge, 1 refused, 2 wrong usage, 3 unknown (GitHub did not answer).`;

const OPTIONS = {
  repo: { type: 'string' }, head: { type: 'string' }, class: { type: 'string' }, evidence: { type: 'string' },
  gate: { type: 'string', multiple: true, default: [] }, 'proof-script': { type: 'string' }, receipt: { type: 'string' },
  checkout: { type: 'string' }, 'max-open': { type: 'string' }, method: { type: 'string', default: 'merge' },
  json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
};

const NAME = /^(?!\.\.?(?:\/|$))[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const COUNT = /^[1-9]\d{0,8}$/;

function parse(argv) {
  const parsed = tryCatch(() => parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  if (!parsed.ok) return parsed;
  const { values: v, positionals } = parsed.value;
  if (v.help) return { ok: true, value: { help: true } };
  const [pr, ...rest] = positionals;
  const wrong = [
    [!COUNT.test(pr ?? '') || rest.length, 'give one pull request number'],
    [!NAME.test(v.repo ?? ''), '--repo needs <owner/name>'],
    [!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v.head ?? ''), '--head needs the full commit sha'],
    [!['ordinary', 'security', 'train'].includes(v.class), '--class needs ordinary, security or train'],
    [!['local-proof', 'hosted-ci'].includes(v.evidence), '--evidence needs local-proof or hosted-ci'],
    [v['max-open'] !== undefined && !COUNT.test(v['max-open']), '--max-open needs a positive number'],
    [!['merge', 'squash', 'rebase'].includes(v.method), '--method needs merge, squash or rebase'],
  ].find(([bad]) => bad);
  return wrong ? { ok: false, error: wrong[1] } : { ok: true, value: { ...v, pr: Number(pr) } };
}

// The receipt is judged by the script the caller names, run with this Node in the checkout that holds the commit.
function verifyReceipt({ 'proof-script': script, receipt, checkout = '.', head }) {
  const r = spawnSync(process.execPath, [resolve(script), 'verify', resolve(receipt), '--head', head], {
    cwd: resolve(checkout), env: gitEnv(), encoding: 'utf8', timeout: 60_000,
  });
  const said = `${r.stdout || r.stderr || r.error?.message || ''}`.trim().split('\n')[0];
  return r.status === 0 ? null : said || 'the script gave no answer';
}

// Text from GitHub or a script goes to a terminal: no control characters.
const clean = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300);

const CODES = { merge: 0, refused: 1, unknown: 3 };

function answer(o, verdict, { reasons = [], warnings = [] }) {
  const command = verdict === 'merge' ? `gh pr merge ${o.pr} --repo ${o.repo} --${o.method} --match-head-commit ${o.head}` : null;
  const result = {
    verdict, pr: o.pr, head: o.head, class: o.class, evidence: o.evidence,
    reasons: reasons.map(clean), warnings: warnings.map(clean), command,
  };
  const lines = [
    verdict === 'merge' ? `may merge: #${o.pr} at ${o.head}` : `${verdict}: ${result.reasons.join('; ')}`,
    ...result.warnings.map((w) => `warning: ${w}`),
    ...(command ? [command] : []),
  ];
  return { code: CODES[verdict], out: o.json ? JSON.stringify(result, null, 2) : lines.join('\n') };
}

/** Answer for `argv` as `{ code, out }`. `gh(args)` returns `{ ok, out }` and is the only way GitHub is reached. */
export function main(argv, { gh = realGh } = {}) {
  const parsed = parse(argv);
  if (!parsed.ok) return { code: 2, out: `error: ${clean(parsed.error)}\n${USAGE}` };
  const o = parsed.value;
  if (o.help) return { code: 0, out: USAGE };
  // A GitHub that fails or answers with something unexpected must not become a yes or a no.
  const read = tryCatch(() => collect(o, gh));
  if (!read.ok) return answer(o, 'unknown', { reasons: [read.error] });
  const receipt = o.class === 'ordinary' && o.evidence === 'local-proof' && o['proof-script'] && o.receipt
    ? { problem: verifyReceipt(o) } : null;
  const judged = tryCatch(() => decide(o, read.value, receipt));
  if (!judged.ok) return answer(o, 'unknown', { reasons: [`GitHub's answer was not understood: ${judged.error}`] });
  return answer(o, judged.value.reasons.length ? 'refused' : 'merge', judged.value);
}

if (isMain(import.meta.url)) {
  const r = main(process.argv.slice(2));
  process.stdout.write(`${r.out}\n`);
  process.exitCode = r.code;
}
