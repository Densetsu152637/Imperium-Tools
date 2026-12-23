// Runs the Imperium-Doctrine version of the five moved tools and this one on the same calls, and compares exit codes
// and output. Not part of the test run, because it needs a Doctrine checkout or export:
//   DOCTRINE_ROOT=<folder holding scripts/ and templates/> node tests/compat/tools-compare.mjs
// Exit 0: every difference is one of the listed ones. Works only in temporary folders.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const doctrine = process.env.DOCTRINE_ROOT;
if (!doctrine) {
  process.stderr.write('set DOCTRINE_ROOT to an Imperium-Doctrine checkout\n');
  process.exit(2);
}
const sides = {
  old: path.join(path.resolve(doctrine), 'scripts'),
  new: fileURLToPath(new URL('../../plugins/imperium-tools/tools', import.meta.url)),
};
// Where the private-storage rule of the context index accepts a folder.
const parent = process.platform === 'win32' ? os.userInfo().homedir : os.tmpdir();
const root = fs.mkdtempSync(path.join(fs.realpathSync.native(parent), 'tools-compare-'));
const env = {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', DOCTRINE_CONTEXT: '', CLAUDE_PLUGIN_OPTION_TRIMCHARS: '',
  IMPERIUM_CONTEXT: '', IMPERIUM_CONTEXT_DIR: '', IMPERIUM_CONTEXT_TRIMCHARS: '',
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repository with an origin, a merged worktree, an unmerged one and a feature branch checked out nowhere else. */
function fixture(name) {
  const base = path.join(root, name);
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q', '--bare');
  git(base, 'clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'target/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'HEAD:main');
  git(repo, 'worktree', 'add', '-q', '-b', 'merged', path.join(base, 'merged'));
  git(repo, 'worktree', 'add', '-q', '-b', 'open', path.join(base, 'open'));
  fs.writeFileSync(path.join(base, 'open', 'a.txt'), 'a');
  git(path.join(base, 'open'), 'add', '-A');
  git(path.join(base, 'open'), 'commit', '-q', '-m', 'a');
  return { base, repo };
}

const clean = (text, side, base) => {
  let out = text;
  for (const [from, to] of [[sides[side], '<TOOLS>'], [base, '<FIXTURE>']]) {
    for (const form of [JSON.stringify(from).slice(1, -1), from, from.replaceAll('\\', '/')]) out = out.replaceAll(form, to);
  }
  return out.replace(/[0-9a-f]{64}/g, '<KEY>').replace(/\b\d{13}\b/g, '<TIME>');
};
const node = (side, script, args, options) => spawnSync(process.execPath, [path.join(sides[side], script), ...args], { encoding: 'utf8', env, ...options });

let unexplained = 0;
let same = 0;
let listed = 0;
/** `reason` names why the two may differ; without one they must be identical. */
function compare(label, results, reason) {
  const [a, b] = [results.old, results.new];
  if (a.status === b.status && a.stdout === b.stdout && a.stderr === b.stderr) {
    same += 1;
    process.stdout.write(`same     ${label} (exit ${a.status}, ${a.stdout.length} characters)\n`);
    return;
  }
  const exit = a.status === b.status ? `exit ${a.status}` : `EXIT ${a.status} / ${b.status}`;
  if (reason && a.status === b.status) {
    listed += 1;
    process.stdout.write(`differs  ${label} (${exit}): ${reason}\n`);
    return;
  }
  unexplained += 1;
  process.stdout.write(`UNEXPLAINED ${label} (${exit})\n--- old\n${a.stdout}${a.stderr}\n--- new\n${b.stdout}${b.stderr}\n`);
}
/** One call per side, each in its own fixture of the same content. */
function call(label, script, args, { reason, cwd, input, extra } = {}) {
  const results = {};
  for (const side of ['old', 'new']) {
    const f = fixtures[side];
    const fill = (v) => v.replace('<repo>', f.repo).replace('<base>', f.base);
    const r = node(side, script, args.map(fill), { cwd: cwd ? fill(cwd) : f.base, input, env: { ...env, ...extra?.(f) } });
    results[side] = { status: r.status, stdout: clean(r.stdout, side, f.base), stderr: clean(r.stderr, side, f.base) };
  }
  compare(label, results, reason);
  return results;
}

const fixtures = { old: fixture('old'), new: fixture('new') };
const renamed = 'the paths in the text name the new layout';

// context
const data = (f) => ({ DOCTRINE_DATA_DIR: path.join(f.base, 'data') });
const big = `${Array.from({ length: 400 }, (_, i) => `line ${i} of the log`).join('\n')}\nfatal: needle\n`;
call('context --help', 'context.mjs', ['--help'], { reason: renamed });
call('context unknown command', 'context.mjs', ['nope']);
call('context bad scope', 'context.mjs', ['list', '--scope', 'x', '--host', 'codex']);
call('context missing scope', 'context.mjs', ['list', '--scope', 'a'.repeat(64), '--host', 'codex'], { extra: data });
call('reduce without options', 'context/reduce.mjs', [], { reason: renamed });
call('reduce small input', 'context/reduce.mjs', ['--host', 'codex', '--session', 's'], { input: 'small\n', extra: data });
const reduced = {};
for (const side of ['old', 'new']) {
  const f = fixtures[side];
  const r = node(side, 'context/reduce.mjs', ['--host', 'codex', '--session', 's', '--cwd', f.repo], { input: big, env: { ...env, ...data(f) } });
  reduced[side] = { status: r.status, stdout: clean(r.stdout, side, f.base), stderr: r.stderr, key: /--scope ([0-9a-f]{64})/.exec(r.stdout)?.[1], id: /^Source ([0-9a-f]{64})$/m.exec(r.stdout)?.[1] };
}
compare('reduce large input', reduced, 'the preview says "trusted script", not "trusted Doctrine script" (and shows that many more source bytes)');
for (const [command, more] of [['list', []], ['stats', []], ['search', ['--query', 'needle']], ['read', ['--id', '<id>', '--part', '0']], ['forget', ['--id', '<id>']], ['list', []]]) {
  const results = {};
  for (const side of ['old', 'new']) {
    const f = fixtures[side];
    const args = [command, '--scope', reduced[side].key ?? 'x', '--host', 'codex', ...more.map((v) => (v === '<id>' ? reduced[side].id ?? 'x' : v))];
    const r = node(side, 'context.mjs', args, { env: { ...env, ...data(f) } });
    results[side] = { status: r.status, stdout: clean(r.stdout, side, f.base).replace(/"time":[^,}]+/g, '"time":0').replace(/"score":[^,}]+/g, '"score":0'), stderr: r.stderr };
  }
  compare(`context ${command}`, results);
}

// merge-train: only calls that stop before GitHub
const train = ['--repo', 'o/n', '--base', 'main', '--checkout', '<repo>'];
call('merge-train --help', 'merge-train.mjs', ['--help'], { reason: renamed });
call('merge-train no arguments', 'merge-train.mjs', [], { reason: renamed });
call('merge-train bad PR number', 'merge-train.mjs', [...train, 'x'], { reason: renamed });
call('merge-train train/ base', 'merge-train.mjs', ['--repo', 'o/n', '--base', 'train/x', '--checkout', '<repo>', '1'], { reason: renamed });
call('merge-train other repository', 'merge-train.mjs', [...train, '1'], { reason: 'a run without a named gate is now refused first' });

// retire
call('retire no target', 'retire.mjs', []);
call('retire sweep and path', 'retire.mjs', ['--sweep', '--path', '<base>/open']);
call('retire unknown option', 'retire.mjs', ['--force']);
call('retire dry sweep', 'retire.mjs', ['--sweep', '--checkout', '<repo>', '--dry-run', '--no-gh'], { reason: 'a sweep now keeps a freshly cut or merely pushed worktree and says why' });
call('retire unmerged', 'retire.mjs', ['--path', '<base>/open', '--no-gh']);
call('retire merged', 'retire.mjs', ['--path', '<base>/merged', '--no-gh']);

// fresh-base
call('fresh-base no command', 'fresh-base.mjs', []);
call('fresh-base admit without options', 'fresh-base.mjs', ['admit']);
call('fresh-base admit', 'fresh-base.mjs', ['admit', '--repo', '<repo>', '--branch', 'n', '--path', '<base>/n']);
const tip = git(fixtures.old.repo, 'rev-parse', 'HEAD');
call('fresh-base check ancestor', 'fresh-base.mjs', ['check', '--path', '<base>/n', '--base-sha', tip]);
call('fresh-base check unknown commit', 'fresh-base.mjs', ['check', '--path', '<base>/n', '--base-sha', '1'.repeat(40)], { reason: 'the warning no longer says "to root"' });

// publish-check: this side gets the result-file rule the way a caller would pass it, built from Doctrine's own reader
const inbox = await import(pathToFileURL(path.join(sides.old, 'hooks/lib/report-inbox.mjs')).href);
const wrapper = path.join(root, 'publish-check-with-checker.mjs');
fs.writeFileSync(wrapper, `import path from 'node:path';
import { main } from ${JSON.stringify(pathToFileURL(path.join(sides.new, 'publish-check.mjs')).href)};
import { countVerdicts, parsePointer, pointerTaskId, readResultFile } from ${JSON.stringify(pathToFileURL(path.join(sides.old, 'hooks/lib/report-inbox.mjs')).href)};
const checkResult = (resultFile, pointer, env) => {
  const file = readResultFile(resultFile, env);
  if (!file.ok) return { match: false, problem: file.error };
  if (!pointer) return { match: true, problem: null };
  const p = parsePointer(pointer);
  if (!p.ok) return { match: false, problem: p.error };
  const r = file.value;
  const c = countVerdicts(r);
  const problems = [
    pointerTaskId(r.task_id) !== p.value.taskId && 'task id differs',
    r.status !== p.value.status && 'status differs',
    (c.passed !== p.value.passed || c.total !== p.value.total) && \`counts differ (file \${c.passed}/\${c.total}, pointer \${p.value.passed}/\${p.value.total})\`,
    path.resolve(p.value.file) !== path.resolve(resultFile) && 'pointer names another file',
  ].filter(Boolean);
  return { match: problems.length === 0, problem: problems.join('; ') || null };
};
process.exitCode = main(process.argv.slice(2), console, { checkResult, attribution: /Generated with \\[?Claude Code/i });
`);
if (typeof inbox.readResultFile !== 'function') throw new Error('the Doctrine reader is missing');
const published = (label, more) => {
  const results = {};
  for (const side of ['old', 'new']) {
    const f = fixtures[side];
    const open = path.join(f.base, 'open');
    const resultFile = path.join(f.base, 'T1.r1.md');
    const block = { schema: 'doctrine-result/1', task_id: 'T1', status: 'ready for review', verdicts: [{ goal: 'g', pass: true, evidence: 'e' }], commits: [git(open, 'rev-parse', '--short', 'HEAD')], paths: ['a.txt'], next_action: { action: 'Review', owner: 'root' }, lessons: [] };
    fs.writeFileSync(resultFile, `Done.\n\n\`\`\`json\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`);
    const body = path.join(f.base, 'body.md');
    fs.writeFileSync(body, 'Adds a.\n\nValidation: tests pass.\n');
    const fill = (v) => v.replace('<result>', resultFile).replace('<body>', body);
    const args = ['--repo', open, '--branch', 'open', '--reviewed-head', git(open, 'rev-parse', 'HEAD'), '--result', resultFile, ...more.map(fill)];
    const script = side === 'old' ? path.join(sides.old, 'publish-check.mjs') : wrapper;
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
    results[side] = { status: r.status, stdout: clean(r.stdout, side, f.base).replace(/"head": "[0-9a-f]{40}"/, '"head": "<HEAD>"'), stderr: clean(r.stderr, side, f.base) };
  }
  compare(label, results);
};
published('publish-check ready', ['--claimed-path', 'a.txt']);
published('publish-check unclaimed path', []);
published('publish-check body without attribution', ['--claimed-path', 'a.txt', '--pr-body', '<body>']);
published('publish-check wrong pointer', ['--claimed-path', 'a.txt', '--pointer', 'RESULT T1 | ready for review | 0/1 pass | <result>']);
call('publish-check --help', 'publish-check.mjs', ['--help'], { reason: '--result and --pointer need a checker the caller passes' });
call('publish-check no arguments', 'publish-check.mjs', [], { reason: 'no result file is required without a checker' });

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
process.stdout.write(`${same} identical, ${listed} differences listed, ${unexplained} unexplained\n`);
process.exitCode = unexplained ? 1 : 0;
