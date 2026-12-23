// For the hosted test runs only: fetches the official ast-grep release of the tested version, checks it against the
// SHA-256 written here and names it for the following steps. Any problem fails the job. The tool itself never downloads.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMain } from '../scripts/check-repo/files.mjs';

export const VERSION = '0.51.4';
export const ASSETS = {
  'linux-x64': ['app-x86_64-unknown-linux-gnu.zip', 'd45e3e09868fe7feda84a8d3ea507529c651b5a251e4a39b628a4030180b02e1'],
  'linux-arm64': ['app-aarch64-unknown-linux-gnu.zip', 'f69f77886e2facaf1ef953566f2dc50cbdc8a6ee0f491d77bbb213443fc7113b'],
  'darwin-x64': ['app-x86_64-apple-darwin.zip', 'ac58607739258f84bcfa3ca1dac5cfff91f264135a9ade70893f4d2bae826ff3'],
  'darwin-arm64': ['app-aarch64-apple-darwin.zip', '84f40ecf1732d4c3adf62a1a5e4b4d02f825f05cf82acdfcd71a85e7100fea2c'],
  'win32-x64': ['app-x86_64-pc-windows-msvc.zip', '815abb95d923b4468dc5cae419b8e5af337de2622711cff51545539294114295'],
  'win32-arm64': ['app-aarch64-pc-windows-msvc.zip', '6b7802e86c7a954222471320ddcceea1937d8f1932667bec2e0a0dbd815d9de5'],
};

const download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`fetching ${url} failed with status ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};

// Windows has a tar that reads zip files; Git's tar, first on PATH in some shells, does not.
const unpack = (archive, folder) => {
  if (process.platform === 'win32') execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', folder]);
  else execFileSync('unzip', ['-q', archive, '-d', folder]);
};

/** The unpacked program. Nothing is written unless the checksum of the fetched bytes is the recorded one. */
export const install = async (folder, { system = `${process.platform}-${process.arch}`, read = download, extract = unpack } = {}) => {
  if (!Object.hasOwn(ASSETS, system)) throw new Error(`no ast-grep release is recorded for ${system}`);
  const [name, expected] = ASSETS[system];
  const bytes = await read(`https://github.com/ast-grep/ast-grep/releases/download/${VERSION}/${name}`);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`${name} has SHA-256 ${actual}, expected ${expected}`);
  mkdirSync(folder, { recursive: true });
  const archive = join(folder, name);
  writeFileSync(archive, bytes);
  extract(archive, folder);
  const program = join(folder, system.startsWith('win32') ? 'ast-grep.exe' : 'ast-grep');
  if (!existsSync(program)) throw new Error(`${name} holds no ast-grep`);
  chmodSync(program, 0o755);
  return program;
};

if (isMain(import.meta.url)) {
  const program = await install(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'ast-grep-')));
  process.stdout.write(execFileSync(program, ['--version'], { encoding: 'utf8' }));
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `IMPERIUM_AST_GREP=${program}\n`);
}
