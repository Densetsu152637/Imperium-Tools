// The hook and, behind it, the tool: in the real shells, with a marker that shows any second command.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { answer, OPTIONS } from '../../plugins/imperium-cas/tools/cas/node/hook.mjs';
import { toolFolder } from '../../plugins/imperium-cas/tools/cas/node/programs.mjs';

const TOOLS = fileURLToPath(new URL('../../plugins/imperium-cas/tools/', import.meta.url));
const CAS = join(TOOLS, 'cas.mjs');
const HOOK = join(TOOLS, 'cas', 'hook.mjs');
const WINDOWS = process.platform === 'win32';
const SCRATCH = mkdtempSync(join(tmpdir(), 'cas-hook-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

// A data folder of its own: nothing is set up there, so the tool stops with status 3 before any Python.
const DATA = { HOME: SCRATCH, LOCALAPPDATA: SCRATCH, XDG_DATA_HOME: SCRATCH };
const ENV = { ...process.env, ...DATA, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path}` };
delete ENV.Path;
delete ENV.PLUGIN_ROOT;

const SHELLS = [
  { name: 'bash', tool: 'Bash', file: WINDOWS ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash', args: ['--noprofile', '--norc', '-c'] },
  { name: 'PowerShell', tool: 'PowerShell', file: WINDOWS ? 'powershell.exe' : 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command'] },
];
const present = (shell) => spawnSync(shell.file, [...shell.args, 'exit 0']).status === 0;

const ask = (command, tool = 'Bash', given = {}) =>
  answer({ tool_name: tool, tool_input: { command, description: 'kept' }, cwd: SCRATCH }, { env: ENV, ...given });
const call = (rest) => `node '${CAS}' ${rest}`;
const run = (shell, command) => {
  const cwd = mkdtempSync(join(SCRATCH, 'run-'));
  const done = spawnSync(shell.file, [...shell.args, shell.tool === 'PowerShell' ? `${command}\nexit $LASTEXITCODE` : command], { cwd, env: ENV, encoding: 'utf8', timeout: 60_000 });
  return { status: done.status, stderr: done.stderr, hit: existsSync(join(cwd, 'hit')) };
};

const MARK = 'echo 1 >hit';
// Each entry is the text an agent would have put between the quotes, or the rest of a line.
const HOSTILE = [
  `simplify 'x'\n${MARK}`,
  `simplify 'x'\r\n${MARK}`,
  `simplify 'x'; ${MARK}`,
  `simplify 'x' | ${MARK}`,
  `simplify 'x' & ${MARK}`,
  `simplify 'x' && ${MARK}`,
  `simplify 'x' $(${MARK})`,
  `simplify 'x' \`${MARK}\``,
  `simplify 'x'; ${MARK}; ''`,
  `simplify "$(${MARK})"`,
  `simplify 'x' >hit`,
  `simplify 'x' #\n${MARK}`,
  `simplify --% 'x' ; ${MARK}`,
  `simplify 'x\u2019; ${MARK}; \u2019'`,
  `simplify \u2018x'; ${MARK}; '\u2019`,
  `simplify \u201c$(${MARK})\u201d`,
  `run --file x.json; ${MARK}`,
  `status; ${MARK}`,
  `setup --yes; ${MARK}`,
  `simplify 'x'; node cas.mjs simplify 'x'; ${MARK}`,
];

test('a hostile line is refused, and a second command before the call as well', () => {
  for (const line of [...HOSTILE.map(call), `${MARK}; ${call("simplify 'x'")}`, `A=1 ${call("simplify 'x'")}`]) {
    for (const shell of SHELLS) assert.equal(ask(line, shell.tool)?.permissionDecision, 'deny', JSON.stringify(line));
  }
});

test('typographic quotes are refused with the hint, and a direction character inside a formula', () => {
  for (const line of [call('simplify \u2018x\u2019'), call('simplify \u201cx\u201d')]) assert.match(ask(line).permissionDecisionReason, /plain quote '/);
  assert.match(ask(call("simplify 'x\u202e'")).permissionDecisionReason, /direction character/);
});

for (const shell of SHELLS) {
  test(`${shell.name}: a hostile line never starts the marker`, { skip: !present(shell) }, () => {
    // As a host does it: a refused line does not run, a rewritten one runs instead, any other runs as written.
    for (const line of HOSTILE.map(call)) {
      const found = ask(line, shell.tool);
      if (found?.permissionDecision === 'deny') continue;
      assert.equal(run(shell, found?.updatedInput.command ?? line).hit, false, JSON.stringify(line));
    }
  });

  test(`${shell.name}: a hostile line without the hook does start the marker`, { skip: !present(shell) }, () => {
    assert.equal(run(shell, call(`simplify 'x'; ${MARK}`)).hit, true);
  });

  test(`${shell.name}: an accepted line passes the tool, and the raw line starts only the tool`, { skip: !present(shell) }, () => {
    for (const rest of [
      "simplify '\u22125\u00d7x\u00b2'",
      "expand '(x +\n 1)^2' --json",
      "solve 'x + y = 1' 'x - y = 0' --variables 'x,y'",
      "limit '(x^2-1)/(x-1)' --variable x --to 1",
      "evaluate '-pi/2' --digits 20",
      "simplify '\u03c0 \u00d7 2!'",
    ]) {
      const raw = call(rest);
      const found = ask(raw, shell.tool);
      assert.equal(found.permissionDecision, undefined, found.permissionDecisionReason);
      assert.equal(found.updatedInput.description, 'kept');
      const written = run(shell, found.updatedInput.command);
      assert.equal(written.status, 3, written.stderr); // past every check of the tool: only setup is missing
      assert.equal(ask(found.updatedInput.command, shell.tool), null);
      const unwritten = run(shell, raw);
      assert.equal(unwritten.status, 2, unwritten.stderr);
      assert.match(unwritten.stderr, /direct call arrived without the hook mark/);
      assert.equal(written.hit || unwritten.hit, false);
    }
  });
}

test('what was changed is on the line, and a wrong mark is refused', () => {
  const line = ask(call("simplify '\u22125\u00d7x\u00b2'")).updatedInput.command;
  assert.match(line, / simplify ' -5\*x\^2' --changed '[a-z,]*minus[a-z,]*' --check '[0-9a-f]{12}'$/);
  assert.equal(ask(line.replace('x^2', 'x^3')).permissionDecision, 'deny');
  assert.equal(ask(line.replace(/.{12}'$/, "000000000000'")).permissionDecision, 'deny');
});

test('status gets its mark; the other commands pass unchanged; other commands are not looked at', () => {
  const marked = ask(call('status')).updatedInput.command;
  assert.match(marked, /status --check '[0-9a-f]{12}'$/);
  assert.equal(ask(marked), null);
  for (const rest of ['run --file "C:\\Temp\\cas-1.json" --json', "run --file '/tmp/cas-1.json'", 'functions', 'setup --yes', 'remove']) assert.equal(ask(call(rest)), null, rest);
  for (const command of ['git log --oneline', 'echo cas.mjs', 'node --test cas.test.mjs', undefined]) assert.equal(ask(command), null);
  assert.equal(ask("node cas.mjs simplify 'x'").permissionDecision, 'deny');
});

test('Codex gets the corrected line as the reason, and that line then passes', () => {
  const codex = { env: { ...ENV, PLUGIN_ROOT: TOOLS } };
  const found = ask(call("simplify 'x'"), 'Bash', codex);
  assert.equal(found.permissionDecision, 'deny');
  const line = /^Send exactly this line: (.*)$/s.exec(found.permissionDecisionReason)[1];
  assert.equal(ask(line, 'Bash', codex), null);
});

test('automatic approval needs the settings file, and then names node by its full path', () => {
  const settings = join(toolFolder({ env: ENV, platform: process.platform }), 'settings.json');
  mkdirSync(dirname(settings), { recursive: true });
  assert.equal(ask(call("simplify 'x'")).permissionDecision, undefined);
  writeFileSync(settings, '{"autoApprove":true}');
  try {
    for (const shell of SHELLS) {
      const found = ask(call("simplify 'x'"), shell.tool);
      assert.equal(found.permissionDecision, 'allow');
      assert.ok(found.updatedInput.command.startsWith(`${shell.tool === 'PowerShell' ? '& ' : ''}'${process.execPath}' '`));
      assert.equal(ask(found.updatedInput.command, shell.tool).permissionDecision, 'allow');
      if (present(shell)) assert.equal(run(shell, found.updatedInput.command).status, 3);
    }
    // A node in or below the current folder is never named.
    assert.equal(ask(call("simplify 'x'"), 'Bash', { execPath: join(SCRATCH, 'settings-node') }).permissionDecision, undefined);
  } finally {
    rmSync(settings);
  }
});

test('a plugin folder with a quote in its name: no direct form, the file form stays', async () => {
  const copy = join(SCRATCH, "a'b", 'tools');
  cpSync(TOOLS, copy, { recursive: true, filter: (from) => !/__pycache__|\.venv|\.pytest_cache|\.ruff_cache/.test(from) });
  const other = await import(pathToFileURL(join(copy, 'cas', 'node', 'hook.mjs')));
  const own = join(copy, 'cas.mjs');
  const said = (command) => other.answer({ tool_name: 'Bash', tool_input: { command }, cwd: SCRATCH }, { env: ENV });
  assert.match(said(`node "${own}" simplify 'x'`).permissionDecisionReason, /run --file/);
  assert.equal(said(`node "${own}" run --file x.json`), null);
});

test('the hook program: its answer, and a refusal by exit status when its input is bad', () => {
  const hook = (input) => spawnSync(process.execPath, [HOOK], { input, env: ENV, encoding: 'utf8' });
  const good = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: call("simplify 'x'; reboot") } }));
  assert.equal(JSON.parse(good.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hook('not json').status, 2);
});

const FOREIGN = JSON.parse(readFileSync(new URL('./hostile-values.json', import.meta.url), 'utf8'));
const WRAPS = [(value) => `'${value}'`, (value) => `"${value}"`, (value) => value];

/** Every verb of the table with every option of it and a formula place, each holding each foreign value. */
function foreignLines() {
  const lines = [];
  for (const [verb, options] of Object.entries(OPTIONS)) {
    const places = [(word) => `${verb} ${word}`, ...Object.keys(options).map((key) => (word) => `${verb} ${key === 'file' ? '' : "'x' "}--${key} ${word}`)];
    // Without a formula where the verb takes none, so that the option itself is reached.
    if (!['status', 'run', 'functions', 'setup', 'remove'].includes(verb)) places.push((word) => `${verb} 'x' 'x' ${word}`);
    else places.push(...Object.keys(options).map((key) => (word) => `${verb} --${key} ${word}`));
    for (const place of places) for (const value of FOREIGN) for (const wrap of WRAPS) lines.push(call(place(wrap(value))));
  }
  return lines;
}

for (const shell of SHELLS) {
  for (const approval of [false, true]) {
    test(`${shell.name}: no foreign value in any option of any verb starts the marker${approval ? ', with approval on' : ''}`, { skip: !present(shell) }, () => {
      const data = mkdtempSync(join(SCRATCH, 'data-'));
      const env = { ...ENV, HOME: data, LOCALAPPDATA: data, XDG_DATA_HOME: data };
      if (approval) {
        const settings = join(toolFolder({ env, platform: process.platform }), 'settings.json');
        mkdirSync(dirname(settings), { recursive: true });
        writeFileSync(settings, '{"autoApprove":true}');
      }
      const runs = new Set();
      for (const line of foreignLines()) {
        const found = ask(line, shell.tool, { env });
        if (found?.permissionDecision === 'deny') continue;
        const command = found?.updatedInput.command ?? line;
        if (found?.permissionDecision === 'allow') assert.ok(!command.includes('hit'), command);
        runs.add(command);
      }
      assert.ok(runs.size > 100, `${runs.size}`); // the values do reach the shells
      const cwd = mkdtempSync(join(SCRATCH, 'all-'));
      const script = join(cwd, shell.tool === 'Bash' ? 'all.sh' : 'all.ps1');
      // `node` is a stub: what the shell does with a line is the question, and thousands of starts take minutes.
      const stub = shell.tool === 'Bash' ? 'node() { :; }' : 'function node {}';
      const start = shell.tool === 'Bash' ? '' : '\ufeff';
      writeFileSync(script, `${start}${[stub, ...runs, 'echo reached-the-end'].join('\n')}\n`);
      const args = shell.tool === 'Bash' ? ['--noprofile', '--norc', script] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script];
      const done = spawnSync(shell.file, args, { cwd, env, input: '', encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
      assert.match(done.stdout, /reached-the-end/, done.stderr?.slice(-2000));
      assert.equal(existsSync(join(cwd, 'hit')), false);
    });
  }
}

test('calculation option refusals name the option and give a runnable direct-form example', () => {
  for (const [rest, reason] of [
    ["simplify 'x' --outer 'other'", /'other' for '--outer'/],
    ["differentiate 'x' --order 'two'", /'two' for '--order'/],
    ["simplify 'x' --variables 'x'", /does not take the option '--variables'/],
    ["limit 'sin(x)/x' --variables 'x'", /'--variables'.*limit also needs --to/],
    ["evaluate 'x' --digits", /needs a value for '--digits'/],
  ]) {
    for (const shell of SHELLS) {
      const found = ask(call(rest), shell.tool);
      assert.equal(found.permissionDecision, 'deny', rest);
      assert.equal(found.updatedInput, undefined);
      assert.match(found.permissionDecisionReason, reason);
      const suggested = found.permissionDecisionReason.split('\n').at(-1).replace(/^Example: /, '');
      if (rest.startsWith('simplify') && rest.includes('--variables')) assert.equal(suggested, call("simplify 'x'"));
      if (rest.startsWith('limit')) {
        assert.match(found.permissionDecisionReason, /\nExample: /);
        assert.equal(suggested, call("limit 'sin(x)/x' --variable 'x' --to '0'"));
      }
      assert.ok(ask(suggested, shell.tool)?.updatedInput, suggested);
    }
  }
});

test('unknown non-calculation options keep the host decision', () => {
  for (const rest of ["status --changed 'minus'", "run --digits '4'"]) {
    for (const shell of SHELLS) assert.equal(ask(call(rest), shell.tool), null, rest);
  }
});

test('matrix refusals identify a bare operation and an unsupported wrapper', () => {
  const matrix = '[[2,1,0],[1,3,1],[0,1,4]]';
  for (const shell of SHELLS) {
    const bare = ask(call(`matrix '${matrix}' det --json`), shell.tool);
    assert.equal(bare.permissionDecision, 'deny');
    assert.match(bare.permissionDecisionReason, /Write 'det' as --operation 'det'/);
    const corrected = bare.permissionDecisionReason.split('\n').at(-1);
    assert.equal(corrected, call(`matrix '${matrix}' --operation 'det' --json`));
    assert.ok(ask(corrected, shell.tool)?.updatedInput);

    const wrapped = ask(call(`matrix 'Matrix(${matrix})' --operation 'transpose' --latex`), shell.tool);
    assert.equal(wrapped.permissionDecision, 'deny');
    assert.match(wrapped.permissionDecisionReason, /'Matrix'.*plain nested brackets/);
    const unwrapped = wrapped.permissionDecisionReason.split('\n').at(-1);
    assert.equal(unwrapped, call(`matrix '${matrix}' --operation 'transpose' --latex`));
    assert.ok(ask(unwrapped, shell.tool)?.updatedInput);

    const unsuited = ask(call("matrix 'Matrix(2)' --operation 'rank'"), shell.tool);
    assert.match(unsuited.permissionDecisionReason, /plain nested brackets.*\nExample: /);
  }
});

test('an unknown option correction keeps valid later arguments', () => {
  const found = ask(call("limit 'sin(x)/x' --variables 'x' --to '0' --json"));
  assert.equal(found.permissionDecision, 'deny');
  assert.match(found.permissionDecisionReason, /\nSuggested syntax \(CAS still checks the inputs\):\n/);
  assert.equal(found.permissionDecisionReason.split('\n').at(-1), call("limit 'sin(x)/x' --to '0' --json"));
});

test('incomplete matrix calls and invalid retained values offer examples', () => {
  for (const [invalid, reason] of [
    ["matrix 'Matrix([[1]])'", /matrix also needs --operation/],
    ["matrix '[[1]]' --typo 'x'", /matrix also needs --operation/],
    ["differentiate 'x' --order '0' --typo 'x'", /--order must be between 1 and 20/],
    ["series 'x' --order '51' --typo 'x'", /--order must be between 1 and 50/],
    ["evaluate '1' --digits '1001' --typo 'x'", /--digits must be between 1 and 1000/],
    ["integrate 'x' --lower '' --upper '1' --typo 'x'", /--lower needs a formula/],
  ]) {
    const found = ask(call(invalid));
    assert.equal(found.permissionDecision, 'deny');
    assert.match(found.permissionDecisionReason, reason);
    assert.match(found.permissionDecisionReason, /\nExample: node /);
    assert.doesNotMatch(found.permissionDecisionReason, /Suggested syntax/);
  }
});
