// The Node entry: normalising, setup, program lookup and the direct form. No Python and no network is used:
// a recorder stands in for every program the tool starts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { answer as hookAnswer } from '../../plugins/imperium-cas/tools/cas/node/hook.mjs';
import { main, mark, readRequest, show } from '../../plugins/imperium-cas/tools/cas/node/main.mjs';
import { normalise } from '../../plugins/imperium-cas/tools/cas/node/normalise.mjs';
import { findUv, project, toolFolder } from '../../plugins/imperium-cas/tools/cas/node/programs.mjs';
import { ready, SYNC } from '../../plugins/imperium-cas/tools/cas/node/setup.mjs';

const SOURCE = fileURLToPath(new URL('../../plugins/imperium-cas/tools/cas/', import.meta.url));
const ENTRY = join(SOURCE, '..', 'cas.mjs');
const WINDOWS = process.platform === 'win32';
const UV = WINDOWS ? 'uv.exe' : 'uv';

const program = (path) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, 'x'), chmodSync(path, 0o755), path);

/** A made-up machine: a data folder, a PATH with a made-up uv, and a recorder for every start. */
function machine({ answer = {}, sync = 0 } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'cas-test-'));
  const env = { HOME: join(base, 'home'), LOCALAPPDATA: join(base, 'local'), XDG_DATA_HOME: join(base, 'data'), PATH: join(base, 'bin') };
  program(join(base, 'bin', UV));
  mkdirSync(join(base, 'work'));
  const calls = [];
  const said = { out: '', err: '' };
  const spawn = (path, args, options) => {
    calls.push({ path, args, options });
    if (args[0] === '--version') return { status: 0, stdout: 'uv 0.14.0 (made up)' };
    if (args[0] !== 'sync') return { status: 0, stdout: '', stderr: '', ...answer };
    const folder = options.cwd;
    const home = join(folder, 'python', 'one', ...(WINDOWS ? [] : ['bin']));
    program(join(home, WINDOWS ? 'python.exe' : 'python3.12'));
    mkdirSync(join(WINDOWS ? home : dirname(home), ...(WINDOWS ? ['Lib'] : ['lib', 'python3.12']), 'site-packages'), { recursive: true });
    mkdirSync(join(folder, 'venv'), { recursive: true });
    writeFileSync(join(folder, 'venv', 'pyvenv.cfg'), `home = ${home}\n`);
    return { status: sync };
  };
  const io = { env, cwd: join(base, 'work'), source: SOURCE, spawn, out: (text) => (said.out += text), err: (text) => (said.err += text) };
  const run = (argv, more = {}) => (Object.assign(said, { out: '', err: '' }), main(argv, { ...io, ...more }));
  const folder = join(toolFolder({ env, platform: process.platform }), project(SOURCE).digest);
  return { base, env, calls, said, io: { ...io, platform: process.platform }, run, folder };
}

const listing = (folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true }).sort() : []);

test('without the yes nothing is changed and without an environment nothing runs', async () => {
  const it = machine();
  const before = listing(it.base);
  assert.equal(await it.run(['setup']), 3);
  assert.deepEqual(listing(it.base), before);
  assert.deepEqual(it.calls.map((call) => call.args), [['--version']]);
  it.calls.length = 0;
  assert.equal(await it.run(['run'], { stdin: Readable.from([Buffer.from('{}')]) }), 3);
  assert.deepEqual(it.calls, []);
});

test('uv gets exactly the expected arguments and environment', async () => {
  const it = machine();
  Object.assign(it.env, { UV_INDEX_URL: 'x', PIP_INDEX_URL: 'x', UV_PYTHON_DOWNLOADS_JSON_URL: 'x', HTTPS_PROXY: 'proxy' });
  assert.equal(await it.run(['setup', '--yes']), 0, it.said.err);
  const [, sync] = it.calls;
  assert.deepEqual(SYNC, ['sync', '--frozen', '--no-build', '--no-dev', '--python-preference', 'only-managed', '--compile-bytecode', '--project']);
  assert.deepEqual(sync.args, [...SYNC, join(it.folder, 'project')]);
  const { UV_CACHE_DIR, ...rest } = sync.options.env;
  assert.ok(UV_CACHE_DIR && !existsSync(UV_CACHE_DIR));
  assert.deepEqual(rest, {
    HTTPS_PROXY: 'proxy',
    UV_PYTHON_INSTALL_DIR: join(it.folder, 'python'),
    UV_PROJECT_ENVIRONMENT: join(it.folder, 'venv'),
    UV_NO_CONFIG: '1',
    UV_PYTHON_DOWNLOADS: 'automatic',
    UV_PYTHON_INSTALL_REGISTRY: '0',
    UV_PYTHON_INSTALL_BIN: '0',
  });
  assert.ok(ready(it.io));
  assert.ok(readFileSync(join(it.folder, 'project', 'uv.lock')).equals(readFileSync(join(SOURCE, 'uv.lock'))));
});

test('a failed or interrupted setup is not ready, two do not mix and remove takes only its own', async () => {
  const failed = machine({ sync: 1 });
  assert.equal(await failed.run(['setup', '--yes']), 3);
  assert.ok(!existsSync(failed.folder));
  const it = machine();
  assert.equal(await it.run(['setup', '--yes']), 0);
  rmSync(join(it.folder, 'setup.json'));
  assert.equal(ready(it.io), null);
  writeFileSync(`${it.folder}.lock`, String(process.pid));
  assert.equal(await it.run(['setup', '--yes']), 3);
  assert.match(it.said.err, /already running/);
  const settings = join(dirname(it.folder), 'settings.json');
  writeFileSync(settings, '{}');
  assert.equal(await it.run(['remove']), 0);
  assert.deepEqual(readdirSync(dirname(it.folder)), ['settings.json']);
  assert.equal(readFileSync(settings, 'utf8'), '{}');
});

test('without uv one line says how to get it', async () => {
  const it = machine();
  it.env.PATH = join(it.base, 'none');
  assert.equal(await it.run(['setup', '--yes']), 3);
  assert.match(it.said.err, /^uv [^\n]*https:[^\n]*\n$/);
  assert.deepEqual(it.calls, []);
});

test('a program of the current folder is never started', async () => {
  const it = machine();
  const { cwd } = it.io;
  program(join(cwd, UV));
  program(join(cwd, 'below', UV));
  program(join(it.base, 'cmd', 'uv.cmd'));
  symlinkSync(join(cwd, 'below'), join(it.base, 'link'), 'junction');
  const path = [cwd, join(cwd, 'below'), join(it.base, 'link'), '', '.', 'below', join(it.base, 'cmd')].join(delimiter);
  assert.equal(findUv({ env: { PATH: path }, platform: process.platform, cwd }), null);
  assert.equal(await it.run(['setup', '--yes']), 0);
  assert.ok(ready({ ...it.io, cwd: it.base }), 'a shell above the data folder');
  const fake = program(join(cwd, 'python'));
  writeFileSync(join(it.folder, 'setup.json'), JSON.stringify({ python: fake }));
  assert.equal(ready(it.io), null);
});

test('copied text is normalised or refused', () => {
  const rows = [
    ['a\r\n\tb\u00a0c\u3000d', 'a b c d', []],
    ['\u200bx + 1\u200b', 'x + 1', ['invisible']],
    ['2\u2062x', '2*x', ['invisible']],
    ['a \u2212 b\u2010c\u2011d\u2013e', 'a - b-c-d-e', ['minus']],
    ['a\u00d7b\u22c5c\u00b7d', 'a*b*c*d', ['times']],
    ['a\u00f7b', 'a/b', ['divide']],
    ['x\u00b2 + y\u00b2\u00b3 + z\u207b\u00b9', 'x^2 + y^23 + z^(-1)', ['superscript']],
    ['2\u03c0r', '2 pi r', ['pi']],
    ['\u221e', 'oo', ['infinity']],
    ['a \u2260 b', 'a != b', ['not-equal']],
  ];
  for (const [input, text, changed] of rows) {
    assert.deepEqual(normalise(input), { text, changed }, JSON.stringify(input));
    assert.deepEqual(normalise(text), { text, changed: [] });
  }
  const refused = ['x\u00b23', '1\u200b2', 'a\u202eb', '\u00bd', '\u221a2', '\u0445', '\u2018x\u2019', '\u201cx\u201d', 'x\u207b', 'a < b'];
  // Every ASCII character outside the set, then one of each other kind.
  for (let code = 0; code < 128; code += 1) {
    const character = String.fromCharCode(code);
    if (!/[A-Za-z0-9 _+\-*/^()[\],.=!\t\n\v\f\r]/.test(character)) refused.push(`a ${character} b`);
  }
  refused.push(...['\u0085x\u0080', '\u0300', '\u0663', '\u216b', '\u2014', '\u00ab', '\u20ac', '\u02b0', '\u{1f600}', '\ud800', '\ue000', '\u0378', '\u2264']);
  for (const input of refused) assert.throws(() => normalise(input), { name: 'Error', message: /./ }, JSON.stringify(input));
});

test('the direct form needs the set and the right mark, and starts nothing else', async () => {
  const it = machine();
  assert.equal(await it.run(['setup', '--yes']), 0);
  it.calls.length = 0;
  const good = mark('simplify', ['x + 1'], {}, []);
  assert.equal(await it.run(['simplify', ' x + 1']), 2);
  assert.match(it.said.err, /without the hook mark.*status.*run --file/);
  assert.equal(await it.run(['simplify', ' x + 2', '--check', good]), 2);
  assert.equal(await it.run(['simplify', ' x; y', '--check', mark('simplify', ['x; y'], {}, [])]), 2);
  assert.match(it.said.err, /not allowed/);
  assert.deepEqual(it.calls, []);
  assert.equal(await it.run(['simplify', ' x + 1', '--check', good]), 0, it.said.err);
  assert.deepEqual(it.calls[0].args, ['-I', '-B', '-m', 'imperium_cas', 'run']);
  assert.equal(JSON.parse(it.calls[0].options.input).calculations[0].args.expression, 'x + 1');
});

test('the mark is checked', async () => {
  const it = machine();
  assert.equal(await it.run(['setup', '--yes']), 0);
  assert.equal(await it.run(['simplify', ' x', '--check', '000000000000']), 2);
});

test('a formula arrives unchanged from each shell', () => {
  const git = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const shells = WINDOWS
    ? [[existsSync(git) ? git : null, ['-c']], ['powershell.exe', ['-NoProfile', '-Command']], ['pwsh.exe', ['-NoProfile', '-Command']]]
    : [['bash', ['-c']], ['pwsh', ['-NoProfile', '-Command']]];
  const data = mkdtempSync(join(tmpdir(), 'cas-shell-'));
  const env = { ...process.env, LOCALAPPDATA: data, XDG_DATA_HOME: data, HOME: data, NODE: process.execPath, CAS: ENTRY };
  let tried = 0;
  for (const [shell, flags] of shells) {
    if (shell === null || spawnSync(shell, [...flags, 'exit 0']).status !== 0) continue;
    tried += 1;
    for (const formula of ['-x/2', '[[1, 2], [3, 4]]^2', '5!', 'x^2 = 4']) {
      const rest = `simplify ' ${formula}' --check ${mark('simplify', [formula], {}, [])}`;
      const line = flags[0] === '-c' ? `"$NODE" "$CAS" ${rest}` : `& $env:NODE $env:CAS ${rest}; exit $LASTEXITCODE`;
      // Status 3: the mark matched and only the environment is missing. A changed text gives 2.
      const done = spawnSync(shell, [...flags, line], { env, encoding: 'utf8' });
      assert.equal(done.status, 3, `${shell} ${formula}: ${done.stderr}`);
    }
  }
  assert.ok(tried > 0);
});

const request = (expression) => JSON.stringify({ schema: 'cas-request/1', calculations: [{ id: 'a', function: 'simplify', args: { expression } }] });
const stdin = (text) => ({ stdin: Readable.from([Buffer.from(text)]) });

test('a replacement is shown as read and changed', async () => {
  const text = machine({ answer: { stdout: 'a: x - 1\ncomplete: 1 of 1, 0 failed\n' } });
  assert.equal(await text.run(['setup', '--yes']), 0);
  assert.equal(await text.run(['run'], stdin(request('x \u2212 1'))), 0);
  assert.equal(text.said.out, 'a: read: x - 1 (changed: minus)\na: x - 1\ncomplete: 1 of 1, 0 failed\n');
  const json = machine({ answer: { stdout: '{"results":[{"id":"a","ok":true}]}' } });
  assert.equal(await json.run(['setup', '--yes']), 0);
  assert.equal(await json.run(['run', '--json'], stdin(request('x\u00b2'))), 0);
  assert.deepEqual(JSON.parse(json.said.out).results[0], { id: 'a', ok: true, read: 'x^2', changed: ['superscript'] });
});

test('no expression is an argument of a started program', async () => {
  const it = machine();
  assert.equal(await it.run(['setup', '--yes']), 0);
  for (const expression of ['"x"', "'x'", '$(x)', '`x`', '%PATH%', 'x\\u0041']) {
    it.calls.length = 0;
    const status = await it.run(['run'], stdin(request(expression)));
    assert.equal(status, 2, expression);
    assert.deepEqual(it.calls, []);
  }
  assert.equal(await it.run(['run'], stdin(request('secretname + 1'))), 0);
  assert.ok(it.calls[0].args.every((word) => !word.includes('secretname')) && it.calls[0].options.input.includes('secretname'));
});

test('the exit status of Python passes through and a killed process is a crash', async () => {
  for (const [status, expected] of [[0, 0], [2, 2], [3, 3], [4, 4], [10, 10], [null, 1]]) {
    const it = machine({ answer: { status } });
    assert.equal(await it.run(['setup', '--yes']), 0);
    assert.equal(await it.run(['run'], stdin(request('x'))), expected);
  }
});

test('only a normal local file of at most 1 MiB is read', async () => {
  const it = machine();
  const big = join(it.base, 'big.json');
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 32));
  const bad = join(it.base, 'bad.json');
  writeFileSync(bad, '{"private words": ');
  const unfit = [big, it.base, ...(WINDOWS ? ['NUL', 'com1.json'] : ['/dev/null'])];
  if (!WINDOWS && spawnSync('mkfifo', [join(it.base, 'pipe')]).status === 0) unfit.push(join(it.base, 'pipe'));
  const before = listing(it.base);
  for (const file of unfit) assert.equal(await it.run(['run', '--file', file]), 2, file);
  assert.equal(await it.run(['run', '--file', bad]), 2);
  assert.doesNotMatch(it.said.err, /private/);
  assert.deepEqual(listing(it.base), before);
});

test('a network path or device name is refused before it is opened', () => {
  for (const path of ['\\\\host\\share\\a.json', '//host/share/a.json', '\\\\.\\pipe\\x', '\\\\?\\UNC\\host\\a']) {
    assert.throws(() => readRequest(path, process.platform), /network path/, path);
  }
  for (const path of ['nul', 'CON.txt', 'lpt1']) assert.throws(() => readRequest(path, 'win32'), /network path or a device/, path);
});

test('status says whether the direct form arrived', async () => {
  const it = machine({ answer: { stdout: 'a worker answers: on\n' } });
  assert.equal(await it.run(['setup', '--yes']), 0);
  await it.run(['status']);
  assert.match(it.said.out, /direct form: no\n$/);
  await it.run(['status', '--check', mark('status', [], {}, [])]);
  assert.match(it.said.out, /direct form: yes\n$/);
});

test('a key written twice in a request is refused at every depth', async () => {
  const it = machine();
  const one = '{"id":"a","function":"simplify","args":{"expression":"1"}}';
  for (const text of [
    `{"schema":"cas-request/1","calculations":[${one}],"calculations":[]}`,
    '{"schema":"cas-request/1","calculations":[{"id":"a","function":"simplify","args":{"expression":"1","expr\\u0065ssion":"2"}}]}',
    '{"calculations":[{"args":{"assume":{"x":["real"],"x":[]}}}]}',
  ]) {
    assert.equal(await it.run(['run'], stdin(text)), 2, text);
    assert.match(it.said.err, /twice/);
  }
});

test('the output keeps its limit when even the short form does not fit', () => {
  const read = new Map([['a', { read: 'x', changed: ['minus'] }]]);
  const long = `a: ${'x'.repeat(24 * 1024 - 40)}\ncomplete: 1 of 1, 0 failed\n`;
  assert.match(show(long, read, false), /^cut: [^\n]*\ncomplete: 1 of 1, 1 failed\n$/);
  const json = JSON.stringify({ results: [{ id: 'a', ok: true, text: 'x'.repeat(24 * 1024 - 60) }] });
  const shown = show(json, read, true);
  assert.ok(Buffer.byteLength(shown) <= 24 * 1024);
  assert.equal(JSON.parse(shown).results[0].category, 'cut');
});

test('a finished environment is never built again, and a stale lock is taken over by one caller', async () => {
  const it = machine();
  mkdirSync(dirname(it.folder), { recursive: true });
  writeFileSync(`${it.folder}.lock`, '999999999'); // a process that is gone
  writeFileSync(`${it.folder}.lock.take`, ''); // another caller is taking it over
  assert.equal(await it.run(['setup', '--yes']), 3);
  assert.match(it.said.err, /already running/);
  rmSync(`${it.folder}.lock.take`);
  assert.equal(await it.run(['setup', '--yes']), 0);
  writeFileSync(join(it.folder, 'in-use'), '');
  it.calls.length = 0;
  assert.equal(await it.run(['setup', '--yes']), 0);
  assert.match(it.said.out, /already set up/);
  assert.ok(existsSync(join(it.folder, 'in-use')));
  assert.deepEqual(it.calls, []);
});

test('a uv below the current folder is named as the reason', async () => {
  const it = machine();
  assert.equal(await it.run(['setup', '--yes'], { cwd: it.base }), 3);
  assert.match(it.said.err, /below the current folder/);
});

test('Python is told which process to end with', async () => {
  const it = machine();
  assert.equal(await it.run(['setup', '--yes']), 0);
  it.calls.length = 0;
  await it.run(['functions']);
  assert.equal(it.calls[0].options.env.IMPERIUM_CAS_PARENT, String(process.pid));
});

test('functions shows a complete example per calculation and leaves JSON output alone', async () => {
  const listing = 'matrix(matrix, operation) [rhs]: A matrix operation.\n';
  const text = machine({ answer: { stdout: listing } });
  assert.equal(await text.run(['setup', '--yes']), 0);
  assert.equal(await text.run(['functions']), 0, text.said.err);
  assert.ok(text.said.out.startsWith(listing));
  const examples = text.said.out.split('\n').filter((line) => line.startsWith('node '));
  assert.deepEqual(examples.map((line) => /^node '[^']+' (\w+) '/.exec(line)?.[1]), [
    'simplify', 'expand', 'factor', 'solve', 'differentiate', 'integrate', 'limit', 'series', 'matrix', 'evaluate', 'equal',
  ]);
  for (const command of examples) {
    const rewritten = hookAnswer({ tool_name: 'Bash', tool_input: { command }, cwd: text.io.cwd }, { env: text.env });
    assert.equal(rewritten?.permissionDecision, undefined, rewritten?.permissionDecisionReason ?? command);
    assert.match(rewritten?.updatedInput?.command ?? '', / --check '[0-9a-f]{12}'$/, command);
  }
  assert.match(examples[8], /matrix '\[\[.*\]\]' --operation 'det'$/);
  assert.match(text.said.out, /Matrix --operation values: value, det, inverse, transpose, rank, rref, nullspace, eigenvalues, eigenvectors, charpoly, solve\./);
  const json = '{"schema":"cas-functions/1","functions":[]}\n';
  const machineWithJson = machine({ answer: { stdout: json } });
  assert.equal(await machineWithJson.run(['setup', '--yes']), 0);
  assert.equal(await machineWithJson.run(['functions', '--json']), 0);
  assert.equal(machineWithJson.said.out, json);
});
