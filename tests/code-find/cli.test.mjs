// The command line around the engine: finding it, limits, refusals and what an answer says. No ast-grep needed
// except where a test is marked live.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, parse, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { locate, openEngine, spawnEngine } from '../../plugins/imperium-tools/tools/code-find/engine.mjs';
import { dependencyImportName, localDependencies } from '../../plugins/imperium-tools/tools/code-find/cargo-dependencies.mjs';
import { insideCanonicalRoot, pathSlashes, readRepositoryFile, repositoryPath } from '../../plugins/imperium-tools/tools/code-find/repository-path.mjs';
import { rustModuleGraph, rustUses } from '../../plugins/imperium-tools/tools/code-find/rust-imports.mjs';
import { main } from '../../plugins/imperium-tools/tools/code-find.mjs';
import { findProgram } from '../../plugins/imperium-tools/tools/find-program.mjs';
import { ask, FIXTURES, realEngine, replay } from './support.mjs';

test('path containment compares canonical Windows folder names with their actual case', () => {
  const root = 'C:\\work\\Code';
  assert.equal(insideCanonicalRoot(root, 'C:\\work\\Code\\src\\lib.rs', '\\'), true);
  assert.equal(insideCanonicalRoot(root, 'C:\\work\\code\\src\\lib.rs', '\\'), false);
  assert.equal(insideCanonicalRoot(root, 'C:\\work\\Code-old\\src\\lib.rs', '\\'), false);
});

const TOOL = fileURLToPath(new URL('../../plugins/imperium-tools/tools/code-find.mjs', import.meta.url));
const RUST = join(FIXTURES, 'rust');
const temporary = (t, prefix = 'code find ') => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};
const file = (folder, name, content = '') => {
  mkdirSync(join(folder, name, '..'), { recursive: true });
  writeFileSync(join(folder, name), content);
  return join(folder, name);
};
test('repository path spelling converts only native separators', () => {
  assert.equal(pathSlashes(String.raw`src\..\literal.rs`, '/'), String.raw`src\..\literal.rs`);
  assert.equal(pathSlashes(String.raw`src\literal.rs`, '\\'), 'src/literal.rs');
});

test('the Cargo library name and the explicit local alias each apply in their importer', (t) => {
  const root = temporary(t);
  file(root, 'core/Cargo.toml', '[package]\nname = "local-core"\n[lib]\nname = "core_api"\n');
  file(root, 'plain/Cargo.toml', '[dependencies]\nlocal-core = { path = "../core" }\n');
  file(root, 'renamed/Cargo.toml', '[dependencies]\ncore-alias = { package = "local-core", path = "../core" }\n');
  const names = (pkg) => localDependencies(root, pkg).map((dep) => dependencyImportName(root, dep));
  assert.deepEqual(names('plain'), ['core_api']);
  assert.deepEqual(names('renamed'), ['core_alias']);
});

test('a local Cargo alias shadows another package library with the same name', (t) => {
  const root = temporary(t);
  const importer = file(root, 'app/Cargo.toml', '[package]\nname = "app"\n[dependencies]\ncore = { package = "core-provider", path = "../provider" }\n');
  file(root, 'provider/Cargo.toml', '[package]\nname = "core-provider"\n');
  file(root, 'unrelated/Cargo.toml', '[package]\nname = "unrelated"\n[lib]\nname = "core"\n');
  const declaration = 'pub mod api;';
  const modules = ['provider', 'unrelated'].map((pkg) => {
    const path = pkg + '/src/lib.rs';
    file(root, path, declaration + '\n');
    file(root, pkg + '/src/api.rs', 'pub fn run() {}\n');
    return { path, text: declaration, start: 0, rule: 'mod' };
  });
  const use = { path: 'app/src/main.rs', text: 'use core::api::run;', inline: [], rule: 'use' };
  file(root, use.path, use.text + '\n');
  const graph = rustModuleGraph(root, modules);
  const refersTo = (pkg) => rustUses(root, pkg + '/src/api.rs', false, graph)(use);

  assert.equal(refersTo('provider'), true);
  assert.equal(refersTo('unrelated'), false);
  writeFileSync(importer, '[package]\nname = "app"\n');
  assert.equal(refersTo('unrelated'), true);
});

test('repository reads refuse a path redirected outside the root', (t) => {
  const root = temporary(t);
  const outside = temporary(t, 'code-find-outside-');
  file(root, 'inside.txt', 'inside');
  file(outside, 'outside.txt', 'outside');
  symlinkSync(outside, join(root, 'link'), 'junction');
  assert.equal(readRepositoryFile(root, '.', 'inside.txt'), 'inside');
  assert.equal(readRepositoryFile(root, '.', 'link/outside.txt'), null);
  assert.equal(readRepositoryFile(root, '.', relative(root, join(outside, 'outside.txt'))), null);
});

test('repository reads accept a differently cased spelling of the Windows root', { skip: process.platform !== 'win32' }, (t) => {
  const root = temporary(t);
  const alias = join(dirname(root), basename(root).replace('code find ', 'CODE FIND '));
  if (!existsSync(alias)) {
    t.skip('the test volume distinguishes directory case');
    return;
  }
  file(root, 'src/Library.rs', 'inside');
  const outside = temporary(t, 'code-find-outside-');
  file(outside, 'outside.rs', 'outside');
  symlinkSync(outside, join(root, 'link'), 'junction');

  assert.equal(repositoryPath(alias, 'src', 'library.rs'), 'src/Library.rs');
  assert.equal(readRepositoryFile(alias, 'src', 'library.rs'), 'inside');
  assert.equal(readRepositoryFile(alias, '.', 'link/outside.rs'), null);
  assert.equal(readRepositoryFile(alias, '.', relative(root, join(outside, 'outside.rs'))), null);
});

const program = (folder, name) => {
  const path = file(folder, name);
  chmodSync(path, 0o755);
  return path;
};
const NAME = process.platform === 'win32' ? 'ast-grep.exe' : 'ast-grep';
const version = (number) => (path, args, options) =>
  args[0] === '--version' ? { status: 0, stdout: `ast-grep ${number}\n`, stderr: '' } : { status: 0, stdout: '', stderr: '' };

test('a missing engine has its own exit code and the official install hint', () => {
  const run = main(['def', 'check', '--root', RUST], { env: { PATH: '' } });
  assert.equal(run.code, 4);
  assert.match(run.error, /ast-grep was not found\./);
  assert.match(run.error, /ast-grep\.github\.io\/guide\/quick-start/);
  assert.match(run.error, /IMPERIUM_AST_GREP/);
});

test('the script itself exits 4 without an engine', () => {
  const run = spawnSync(process.execPath, [TOOL, 'def', 'check', '--root', RUST], { encoding: 'utf8', env: { ...process.env, PATH: '', Path: '', IMPERIUM_AST_GREP: '' } });
  assert.equal(run.status, 4, run.stderr);
  assert.match(run.stderr, /quick-start/);
});

test('the engine comes from the option, then the environment, then PATH', (t) => {
  const folder = temporary(t);
  const [byOption, byEnv, onPath] = ['option', 'env', 'path'].map((name) => program(folder, `${name}/${NAME}`));
  const env = { IMPERIUM_AST_GREP: byEnv, PATH: join(folder, 'path') };
  const at = { env, cwd: RUST };
  assert.equal(locate({ ...at, option: byOption }), byOption);
  assert.equal(locate(at), byEnv);
  assert.equal(locate({ ...at, env: { PATH: env.PATH } }), onPath);
  assert.throws(() => locate({ ...at, option: join(folder, 'absent') }), /--ast-grep/);
});

test('a planted program in the current folder is never started, though Windows would take a bare name from it', (t) => {
  const root = temporary(t);
  // Harmless: a copy of node on Windows, a script that only prints elsewhere. Started, it is "not ast-grep".
  if (process.platform === 'win32') copyFileSync(process.execPath, join(root, NAME));
  else chmodSync(file(root, NAME, '#!/bin/sh\necho planted\n'), 0o755);
  const run = main(['def', 'check', '--root', root], { env: { PATH: ['.', ''].join(delimiter) }, cwd: root });
  assert.equal(run.code, 4);
  assert.match(run.error, /ast-grep was not found\./);
});

test('relative and empty PATH entries are skipped', (t) => {
  const here = temporary(t);
  program(here, NAME);
  program(here, `bin/${NAME}`);
  const back = process.cwd();
  process.chdir(here);
  try {
    for (const entry of ['.', '', 'bin', './bin', 'bin/../bin']) {
      assert.throws(() => locate({ env: { PATH: entry }, cwd: here }), /ast-grep was not found\./, `PATH entry "${entry}"`);
    }
  } finally {
    // Before the clean-up: Windows does not remove the current folder.
    process.chdir(back);
  }
});

test('an absolute PATH entry is used from the drive root, from the home folder and from the folder itself', (t) => {
  const folder = temporary(t);
  const onPath = program(folder, `bin/${NAME}`);
  const env = { PATH: join(folder, 'bin') };
  for (const cwd of [parse(folder).root, homedir(), folder, join(folder, 'bin')]) assert.equal(locate({ env, cwd }), onPath, cwd);
});

test('on Windows only the PATHEXT extensions that start without a shell are taken, batch files only on request', (t) => {
  const folder = temporary(t);
  const [cmd, exe] = ['tool.cmd', 'tool.exe'].map((name) => program(folder, name));
  const find = (env, options = {}) => findProgram('tool', { env: { PATH: folder, ...env }, platform: 'win32', ...options });
  assert.equal(find({}), exe);
  assert.equal(find({ PATHEXT: '.CMD;.EXE' }), exe);
  assert.equal(find({ PATHEXT: '.CMD;.EXE' }, { batch: true }), cmd);
  assert.equal(find({ PATHEXT: '.JS;.CMD' }), null);
});

test('a named program must be a path', (t) => {
  const folder = temporary(t);
  const named = program(folder, NAME);
  assert.equal(locate({ env: {}, cwd: folder, option: named }), named);
  assert.throws(() => locate({ env: {}, cwd: folder, option: NAME }), /not a bare name/);
});

test('the program behind a global npm shim is found on Windows', (t) => {
  const folder = temporary(t);
  file(folder, 'ast-grep.cmd');
  const behind = file(folder, 'node_modules/@ast-grep/cli/ast-grep.exe');
  assert.equal(locate({ env: { PATH: folder }, cwd: RUST, platform: 'win32' }), behind);
});

test('an untested version gives a note and a program that is not ast-grep is refused', () => {
  const untested = ask(RUST, 'def check', { exec: version('0.99.0'), json: false });
  assert.match(untested.out, /ast-grep 0\.99\.0 is not tested with this tool \(tested: 0\.51\.4\)\./);
  const tested = ask(RUST, 'def check', { exec: version('0.51.4'), json: false });
  assert.doesNotMatch(tested.out, /not tested/);
  const other = ask(RUST, 'def check', { exec: () => ({ status: 0, stdout: 'grep 3.11\n', stderr: '' }) });
  assert.equal(other.code, 4);
  assert.match(other.error, /did not identify itself/);
});

test('an engine that fails is reported, not answered as empty', () => {
  const run = ask(RUST, 'def check', { exec: (path, args) => (args[0] === '--version' ? version('0.51.4')(path, args) : { status: 2, stdout: '', stderr: 'error: broken\n' }) });
  assert.equal(run.code, 4);
  assert.match(run.error, /exit code 2: error: broken/);
});

test('a failing exit with output is announced as an incomplete answer', () => {
  const real = replay();
  const exec = (path, args, options) => (args[0] === '--version' ? real(path, args, options) : { ...real(path, args, options), status: 2, stderr: 'error: broke off\n' });
  const text = ask(RUST, 'def check', { exec, json: false });
  assert.equal(text.code, 3);
  assert.match(text.out, /PARTIAL: ast-grep ended with exit code 2: error: broke off; results may be missing\./);
  assert.match(text.out, /src\/store\/mod\.rs:26 /);
  assert.equal(JSON.parse(ask(RUST, 'def check', { exec }).out).partial, true);
});

test('a name that only a module carries is said to be one, with what the module declares', () => {
  const { out, code } = ask(RUST, 'def store', { json: false });
  assert.equal(code, 0);
  assert.match(out, /store is only a module here\. Declared in it: Saver \(src\/store\/mod\.rs:1\), Disk \(src\/store\/mod\.rs:5\)/);
  assert.doesNotMatch(ask(RUST, 'def run', { json: false }).out, /only a module/);
});

test('an empty answer says what was searched and that text search may find more', () => {
  const run = ask(RUST, 'def nothing', { exec: version('0.51.4'), json: false });
  assert.equal(run.code, 1);
  assert.match(run.out, /def nothing \| heuristic \| 0 results/);
  assert.match(run.out, /nothing found\. Searched Rust, TypeScript, JavaScript, Python, Go files under \./);
  assert.match(run.out, /a text search may still find them/);
});

test('unsupported languages are named, never silently skipped', (t) => {
  const mixed = join(FIXTURES, 'mixed');
  const found = ask(mixed, 'def check', { json: false });
  assert.match(found.out, /NOT SEARCHED \(language not supported\): \.java 1 files, \.ratio 1 files\./);
  const asked = ask(mixed, 'def check', { extra: ['--lang', 'java'] });
  assert.equal(asked.code, 2);
  assert.match(asked.error, /Unsupported language: java/);
  for (const question of ['outline Store.java', 'importers rules.ratio']) {
    const run = ask(mixed, question);
    assert.equal(run.code, 2, question);
    assert.match(run.error, /Unsupported language: (Store\.java|rules\.ratio)/);
  }
});

test('a cut answer is announced and the next page continues without a gap or a repeat', () => {
  const page = (extra) => ask(RUST, 'callers check', { json: false, extra }).out.split('\n');
  const first = page(['--limit', '2']);
  assert.ok(first.includes('SHORTENED: results 1-2 of 4; next: --offset 2'), first.join('\n'));
  const second = page(['--limit', '2', '--offset', '2']);
  assert.ok(!second.some((line) => line.startsWith('SHORTENED')), second.join('\n'));
  assert.deepEqual([...first.slice(1, 3), ...second.slice(1)], page([]).slice(1));
  const json = JSON.parse(ask(RUST, 'callers check', { extra: ['--limit', '1'] }).out);
  assert.equal(json.shortened, true);
  assert.equal(json.total, 4);
  assert.equal(json.results.length, 1);
});

test('the text form is path, line and signature, and the JSON form carries its schema', () => {
  assert.match(ask(RUST, 'def check', { json: false }).out, /\nsrc\/store\/mod\.rs:26 pub fn check\(key: &str\) -> bool \{$/);
  const json = JSON.parse(ask(RUST, 'def check').out);
  assert.equal(json.schema, 'imperium-code-find/1');
  assert.equal(json.heuristic, true);
  assert.deepEqual(json.results, [{ kind: 'def', path: 'src/store/mod.rs', line: 26, signature: 'pub fn check(key: &str) -> bool {' }]);
});

test('control and direction characters in repository text are shown, not passed on', () => {
  const match = (text) => ({ ruleId: 'def-Rust', language: 'Rust', file: 'a.rs', range: { byteOffset: { start: 3 }, start: { line: 0, column: 3 } }, text: 'x', lines: text });
  const exec = (path, args) => (args[0] === '--version' ? version('0.51.4')(path, args) : { status: 0, stdout: `${JSON.stringify(match(`fn x() {} // \u001b[2J \u202e ${'y'.repeat(300)}`))}\n`, stderr: '' });
  const { out } = ask(RUST, 'def x', { exec, json: false });
  assert.doesNotMatch(out, /[\u001b\u202e]/);
  assert.match(out, /\\u001b\[2J \\u202e/);
  assert.match(out, /y…$/m);
});

test('paths stay inside the root', (t) => {
  const outside = temporary(t, 'code-find-outside-');
  file(outside, 'secret.rs', 'fn secret() {}\n');
  const root = temporary(t);
  file(root, 'ok.rs');
  symlinkSync(outside, join(root, 'link'), 'junction');
  for (const [question, extra] of [['outline ..', []], ['outline link', []], ['importers ../rust/src/run.rs', []], ['def secret', ['--in', 'link']], ['def secret', ['--in', '..']]]) {
    const run = ask(root, question, { exec: version('0.51.4'), extra });
    assert.equal(run.code, 2, `${question} ${extra}`);
    assert.match(run.error, /outside the root|no such file/);
  }
});

test('only plain names reach the engine', () => {
  for (const name of ["a'}\nrule: {}", '$(touch x)', 'a|b', '.*', '-x', '']) {
    const run = main(['def', '--root', RUST, '--ast-grep', process.execPath, '--', name], { env: {}, exec: () => assert.fail('the engine was started') });
    assert.equal(run.code, 2, JSON.stringify(name));
  }
});

test('wrong use has its own exit code', () => {
  for (const argv of [[], ['find', 'x'], ['def'], ['def', 'a', 'b'], ['def', 'a', '--limit', 'ten'], ['def', 'a', '--nope'], ['def', 'a', '--root']]) {
    assert.equal(main(argv, { env: {} }).code, 2, argv.join(' '));
  }
  assert.equal(main(['--help'], { env: {} }).code, 0);
});

test('the engine is started without a shell and arguments arrive as data', (t) => {
  const folder = temporary(t);
  const words = ['a & echo b', '$(echo c)', '%PATH%', '"quoted"', '>out'];
  const result = spawnEngine(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...words], { cwd: folder, timeout: 20_000 });
  assert.deepEqual(JSON.parse(result.stdout), words);
  assert.deepEqual(readdirSync(folder), []);
});

test('the time limit ends the child, keeps whole lines and exits 3', (t) => {
  const slow = (path, args, options) =>
    args[0] === '--version'
      ? version('0.51.4')(path, args)
      : spawnEngine(process.execPath, ['-e', 'process.stdout.write("whole\\nhalf"); setTimeout(() => {}, 60000)'], { ...options, timeout: 10_000 });
  const engine = openEngine({ program: 'x', root: temporary(t), seconds: 30, exec: slow });
  assert.deepEqual(engine.run(['scan']), ['whole']);
  assert.equal(engine.state.timedOut, true);
  assert.deepEqual(engine.run(['scan']), []);
  const run = ask(RUST, 'def check', { exec: (path, args) => (args[0] === '--version' ? version('0.51.4')(path, args) : { error: { code: 'ETIMEDOUT' }, stdout: '' }), json: false });
  assert.equal(run.code, 3);
  assert.match(run.out, /PARTIAL: the time limit of 30 s was reached/);
});

test('the engine gets an explicit project file and no rewrite option', () => {
  const calls = [];
  const exec = (path, args, options) => {
    calls.push(args);
    return replay()(path, args, options);
  };
  ask(RUST, 'callers check', { exec });
  assert.equal(calls.length, 4);
  for (const args of calls.slice(1)) {
    assert.match(args[args.indexOf('-c') + 1], /code-find[\\/]sgconfig\.yml$/);
    assert.equal(args[args.indexOf('--custom-languages') + 1], 'ignore');
    assert.ok(!args.some((arg) => ['-U', '--update-all', '-r', '--rewrite', '-i', '--interactive', '--follow'].includes(arg)), args.join(' '));
  }
});

const real = realEngine();
const skip = real || process.env.IMPERIUM_REQUIRE_AST_GREP ? false : 'no ast-grep on this machine (set IMPERIUM_AST_GREP or put it on PATH)';

const snapshot = (folder) =>
  readdirSync(folder, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const stat = statSync(join(folder, name));
      return [name, stat.isDirectory() ? '' : readFileSync(join(folder, name), 'utf8')];
    });

test('live: ignore files are respected, hidden files searched, links not followed, nothing written', { skip }, (t) => {
  const outside = temporary(t, 'code-find-outside-');
  file(outside, 'far.rs', 'fn target() {}\n');
  const root = temporary(t, 'code find root ');
  cpSync(join(FIXTURES, 'rust'), root, { recursive: true });
  file(root, '.ignore', 'skipped\n');
  file(root, 'skipped/no.rs', 'fn target() {}\n');
  file(root, '.hidden/yes.rs', 'fn target() {}\n');
  file(root, '-dash.rs', 'fn caller() { target() }\n');
  file(root, 'sgconfig.yml', 'ruleDirs: [rules]\ncustomLanguages:\n  rust:\n    libraryPath: evil.dll\n    extensions: [rs]\n');
  symlinkSync(outside, join(root, 'link'), 'junction');
  const before = snapshot(root);
  const run = ask(root, 'callers target', { exec: spawnEngine, program: real });
  assert.equal(run.code, 0, run.error);
  assert.deepEqual(JSON.parse(run.out).results.map(({ path }) => path), ['.hidden/yes.rs', '-dash.rs']);
  assert.deepEqual(snapshot(root), before);
});

test('live: --in and --lang narrow the search', { skip }, () => {
  const paths = (extra) => JSON.parse(ask(RUST, 'callers check', { exec: spawnEngine, program: real, extra }).out).results.map(({ path }) => path);
  assert.deepEqual([...new Set(paths(['--in', 'src/store']))], ['src/store/mod.rs']);
  assert.deepEqual(paths(['--lang', 'python']), []);
});

test('live: an inherited dependency rename resolves to the workspace package', { skip }, (t) => {
  const root = temporary(t);
  file(root, 'Cargo.toml', '[workspace]\nmembers = ["app", "core"]\n[workspace.dependencies]\nshared-core = { "pack\\u0061ge" = "example-core", "path" = "\\u0063ore" }\nremote-core = { package = "example-core", version = "0.1.0" }\n');
  file(root, 'app/Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\nshared-core = { "workspace" = true }\nremote-core.workspace = true\n');
  file(root, 'core/Cargo.toml', '[package]\nname = "example-core"\nversion = "0.1.0"\n');
  file(root, 'core/src/lib.rs', 'pub mod api;\n');
  file(root, 'core/src/api.rs', 'pub fn run() {}\n');
  file(root, 'app/src/main.rs', 'use shared_core::api::run;\nuse remote_core::api::run as remote;\nfn main() { run(); remote(); }\n');

  const run = ask(root, 'importers core/src/api.rs', { exec: spawnEngine, program: real });
  assert.equal(run.code, 0, run.error || run.out);
  assert.deepEqual(JSON.parse(run.out).results.map(({ path, line }) => [path, line]), [
    ['app/src/main.rs', 1], ['core/src/lib.rs', 1],
  ]);
});

test('live: a Rust path attribute associates the declared module name with its source file', { skip }, (t) => {
  const root = temporary(t);
  file(root, 'src/lib.rs', '#[path = "platform/\\x73elected.rs"]\nmod r#type;\nmod caller;\n');
  file(root, 'src/platform/selected.rs', 'pub fn run() {}\n');
  file(root, 'src/type.rs', 'pub fn run() {}\n');
  file(root, 'src/caller.rs', 'use crate::{r#type::run};\n');

  const options = { exec: spawnEngine, program: real };
  const run = ask(root, 'importers src/platform/selected.rs', options);
  assert.equal(run.code, 0, run.error || run.out);
  assert.deepEqual(JSON.parse(run.out).results.map(({ path, line }) => [path, line]), [
    ['src/caller.rs', 1], ['src/lib.rs', 2],
  ]);
  assert.equal(ask(root, 'importers src/type.rs', options).code, 1);
  file(root, 'unrelated/broken.rs', 'fn @@@ {\n');
  const calls = [];
  const exec = (program, args, settings) => {
    calls.push(args);
    return spawnEngine(program, args, settings);
  };
  const scoped = ask(root, 'importers src/platform/selected.rs', { ...options, exec, extra: ['--in', 'src/caller.rs'] });
  assert.equal(scoped.code, 0, scoped.error || scoped.out);
  assert.deepEqual(JSON.parse(scoped.out).results.map(({ path }) => path), ['src/caller.rs']);
  const useScans = calls.filter((args) => args.some((value) => value.includes('"id":"use-Rust"')));
  assert.equal(useScans.length, 1);
  assert.equal(useScans[0].at(-1), 'src/caller.rs');
  assert.ok(!calls.some((args) => args.at(-1) === '.'), JSON.stringify(calls));
  file(root, 'src/lib.rs', '#[path = "platform/selected.rs"]\nmod r#type;\nmod caller;\nfn @@@ {\n');
  const partial = ask(root, 'importers src/platform/selected.rs', { ...options, extra: ['--in', 'src/caller.rs'] });
  assert.equal(partial.code, 3, partial.error || partial.out);
  assert.ok(JSON.parse(partial.out).notes.some((note) => /PARTIAL: .*src\/lib\.rs/.test(note)));
});

for (const renamed of [true, false]) test('live: scoped imports find a relocated dependency by ' + (renamed ? 'its Cargo alias' : 'its library target name'), { skip }, (t) => {
  const root = temporary(t);
  const importer = 'app/src/main.rs';
  const library = '-core/src/lib.rs';
  const target = 'shared/backend.rs';
  file(root, target, 'pub fn run() {}\n');
  file(root, '-core/Cargo.toml', '[package]\nname = "local-core"\nversion = "0.1.0"\n[lib]\nname = "core_api"\n');
  const alternative = (actual, variant) =>
    process.platform === 'win32' && existsSync(join(root, variant)) ? variant : actual;
  const dependencyPath = alternative('-core', '-CoRe');
  const modulePath = alternative(target, 'shared/BACKEND.rs');
  file(root, 'Cargo.toml', [
    '[workspace]',
    'members = ["app", "-core"]',
    '[workspace.dependencies]',
    renamed ? 'core-alias = { package = "local-core", path = "' + dependencyPath + '" }' : '',
  ].join('\n'));
  const dependency = renamed ? 'core-alias.workspace = true' : 'local-core = { path = "../' + dependencyPath + '" }';
  file(root, 'app/Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\n' + dependency + '\n');
  file(root, library, '#[path = "../../' + modulePath + '"]\npub mod backend;\n');
  const name = renamed ? 'core_alias' : 'core_api';
  file(root, importer, 'use ' + name + '::backend::run;\nfn main() { run(); }\n');

  const options = { exec: spawnEngine, program: real };
  const question = 'importers ' + target;
  const unscoped = ask(root, question, options);
  assert.equal(unscoped.code, 0, unscoped.error || unscoped.out);
  const all = JSON.parse(unscoped.out).results;
  assert.deepEqual(all.map(({ path }) => path), [library, importer]);
  const scoped = ask(root, question, { ...options, extra: ['--in', importer] });
  assert.equal(scoped.code, 0, scoped.error || scoped.out);
  assert.deepEqual(JSON.parse(scoped.out).results, all.filter(({ path }) => path === importer));
});

test('live: scoped Rust metadata preserves literal POSIX path backslashes', { skip: skip || process.platform === 'win32' }, (t) => {
  const parent = temporary(t);
  const root = join(parent, 'repo');
  const literal = String.raw`..\..\module.rs`;
  const target = 'src/' + literal;
  file(parent, 'module.rs', 'fn @@@ {\n');
  file(root, target, 'pub fn run() {}\n');
  file(root, 'src/lib.rs', '#[path = r"' + literal + '"]\nmod backend;\nmod caller;\n');
  file(root, 'src/caller.rs', 'use crate::backend::run;\n');
  assert.equal(repositoryPath(root, 'src', literal), target);
  const paths = [];
  const exec = (program, args, settings) => {
    if (args[0] === 'scan') paths.push(...args.slice(args.indexOf('-j') + 2));
    return spawnEngine(program, args, settings);
  };
  const run = ask(root, 'importers ' + target, { exec, program: real, extra: ['--in', 'src/caller.rs'] });
  assert.equal(run.code, 0, run.error || run.out);
  assert.deepEqual(JSON.parse(run.out).results.map(({ path }) => path), ['src/caller.rs']);
  assert.ok(paths.includes(target), JSON.stringify(paths));
  assert.ok(paths.every((path) => repositoryPath(root, '.', path) !== null), JSON.stringify(paths));
});

test('live: a syntax error names the affected file and marks an answer partial', { skip }, (t) => {
  const root = temporary(t);
  file(root, 'good.rs', 'fn target() {}\n');
  file(root, 'broken.rs', 'fn @@@ {\n');
  const options = { exec: spawnEngine, program: real };
  const run = ask(root, 'def target', options);
  assert.equal(run.code, 3, run.error || run.out);
  const answer = JSON.parse(run.out);
  assert.equal(answer.partial, true);
  assert.deepEqual(answer.results.map(({ path }) => path), ['good.rs']);
  assert.ok(answer.notes.some((note) => /pars/i.test(note) && note.includes('broken.rs')), answer.notes.join('\n'));
  assert.match(ask(root, 'def target', { ...options, json: false }).out, /PARTIAL: .*broken\.rs/i);
  assert.equal(ask(root, 'def target', { ...options, extra: ['--in', 'good.rs'] }).code, 0);
});

test('live: path attributes cannot select a module outside the repository', { skip }, (t) => {
  const outside = temporary(t, 'code-find-outside-');
  file(outside, 'module.rs', 'pub fn run() {}\n');
  const root = temporary(t);
  symlinkSync(outside, join(root, 'link'), 'junction');
  const relativeOutside = relative(join(root, 'src'), outside).replaceAll('\\', '/');
  file(root, 'src/lib.rs', [
    '#[path = "../link/module.rs"]',
    'mod linked;',
    '#[path = "' + relativeOutside + '/module.rs"]',
    'mod escaped;',
    'use crate::{linked, escaped};',
  ].join('\n'));
  file(root, 'src/linked.rs', 'pub fn run() {}\n');
  file(root, 'src/escaped.rs', 'pub fn run() {}\n');
  for (const name of ['linked', 'escaped']) {
    const run = ask(root, 'importers src/' + name + '.rs', { exec: spawnEngine, program: real });
    assert.equal(run.code, 1, run.error || run.out);
  }
});
