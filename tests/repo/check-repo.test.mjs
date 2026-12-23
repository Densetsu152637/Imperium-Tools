// The repository checks. Each test breaks a valid temporary repository in one way and expects that rule's message.
// Strings that the private-data rule rejects are built from pieces, so that this file passes the rule itself.
import '../quiet-git.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRepo } from '../../scripts/check-repo.mjs';
import { specifiers } from '../../scripts/check-repo/imports.mjs';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const PLUGIN = 'plugins/sample';
const CLAUDE_MARKET = '.claude-plugin/marketplace.json';
const CODEX_MARKET = '.agents/plugins/marketplace.json';
const CLAUDE = `${PLUGIN}/.claude-plugin/plugin.json`;
const CODEX = `${PLUGIN}/.codex-plugin/plugin.json`;
const SKILL = `${PLUGIN}/skills/hello/SKILL.md`;
const OPENAI = `${PLUGIN}/skills/hello/agents/openai.yaml`;

const validFiles = () => ({
  LICENSE: 'A made-up licence.\n',
  [CLAUDE_MARKET]: { name: 'sample', owner: { name: 'Sample' }, plugins: [{ name: 'sample', source: `./${PLUGIN}` }] },
  [CODEX_MARKET]: {
    name: 'sample',
    plugins: [
      {
        name: 'sample',
        source: { source: 'local', path: `./${PLUGIN}` },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    ],
  },
  [CLAUDE]: { name: 'sample', version: '1.2.3' },
  [CODEX]: { name: 'sample', version: '1.2.3', skills: './skills/' },
  [`${PLUGIN}/LICENSE`]: 'A made-up licence.\n',
  [SKILL]: '---\nname: hello\ndisable-model-invocation: true\n---\nSay hello.\n',
  [OPENAI]: 'policy:\n  allow_implicit_invocation: false\n',
  [`${PLUGIN}/tools/main.mjs`]: "import fs from 'node:fs';\nimport { a } from './lib/a.mjs';\n",
  [`${PLUGIN}/tools/lib/a.mjs`]: 'export const a = 1;\n',
  'CHANGELOG-1.2.md': '# Changelog 1.2\n\n### 1.2.3\n\n#### Added\n\n- A made-up entry.\n\n### 1.2.2\n\n- Older.\n',
});

/** Writes a valid repository changed by `change` (null removes a file), checks it and removes it. */
const check = (change = {}, options, prepare = () => {}) => {
  const root = mkdtempSync(join(tmpdir(), 'check-repo-'));
  try {
    for (const [path, content] of Object.entries({ ...validFiles(), ...change })) {
      if (content === null) continue;
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
    }
    prepare(root);
    return checkRepo(root, options);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const expectProblem = (change, message, options, prepare) => {
  const result = check(change, options, prepare);
  assert.equal(result.ok, false, `expected a problem: ${message}`);
  assert.ok(result.error.some((line) => line.includes(message)), `no "${message}" in:\n${result.error.join('\n')}`);
  return result.error;
};

const edited = (path, edit) => {
  const value = structuredClone(validFiles()[path]);
  edit(value);
  return { [path]: value };
};

test('the valid repository has no problems, with and without a release', () => {
  assert.equal(check().error, undefined);
  assert.equal(check({}, { release: '1.2.3' }).error, undefined);
});

test('catalogues: different plugins', () => {
  expectProblem(edited(CODEX_MARKET, (c) => (c.plugins = [])), 'the two catalogues list different plugins');
});

test('catalogues: a source path that is bare, outside or absent', () => {
  for (const [source, message] of [
    [PLUGIN, 'does not start with ./'],
    ['./../elsewhere', 'leaves the repository'],
    ['./plugins/absent', 'does not exist'],
  ]) {
    expectProblem(edited(CLAUDE_MARKET, (c) => (c.plugins[0].source = source)), message);
  }
});

test('catalogues: missing or not JSON', () => {
  expectProblem({ [CLAUDE_MARKET]: null }, `${CLAUDE_MARKET}: catalogue: is missing`);
  expectProblem({ [CODEX_MARKET]: '{' }, `${CODEX_MARKET}: catalogue: is not valid JSON`);
});

test('manifests: one is lacking', () => {
  expectProblem({ [CODEX]: null }, `${CODEX}: manifest: is missing`);
  expectProblem({ [CLAUDE]: null }, `${CLAUDE}: manifest: is missing`);
});

test('manifests: a plugin folder in no catalogue', () => {
  expectProblem({ 'plugins/other/LICENSE': 'A made-up licence.\n' }, 'plugins/other is missing from this catalogue');
});

test('manifests: name or version differ', () => {
  expectProblem(edited(CODEX, (m) => (m.name = 'other')), 'the two manifests differ in name');
  expectProblem(edited(CODEX, (m) => (m.version = '1.2.4')), 'the two manifests differ in version');
  expectProblem(edited(CODEX, (m) => delete m.version), 'both manifests need a version');
});

test('manifests: versions differ between plugins', () => {
  const second = {
    'plugins/second/.claude-plugin/plugin.json': { name: 'second', version: '2.0.0' },
    'plugins/second/.codex-plugin/plugin.json': { name: 'second', version: '2.0.0' },
    'plugins/second/LICENSE': 'A made-up licence.\n',
  };
  expectProblem(second, 'versions differ between plugins');
});

test('licence: differs from the root file', () => {
  expectProblem({ [`${PLUGIN}/LICENSE`]: 'Another licence.\n' }, 'licence: missing or different');
});

test('nothing automatic: unlisted folders and files of a plugin', () => {
  const unlisted = ['agents/a.md', 'commands/c.md', 'hooks/hooks.json', 'monitors/m.json', 'bin/run', '.mcp.json', '.lsp.json', '.claude-plugin/hooks.json'];
  for (const path of unlisted) {
    expectProblem({ [`${PLUGIN}/${path}`]: '{}\n' }, `${PLUGIN}/${path}: nothing automatic: not on the allowed list`);
  }
});

test('nothing automatic: unlisted keys in each manifest', () => {
  for (const key of ['hooks', 'agents', 'commands', 'lspServers', 'monitors']) {
    for (const path of [CLAUDE, CODEX]) {
      expectProblem(edited(path, (m) => (m[key] = {})), `${path}: nothing automatic: key "${key}"`);
    }
  }
  expectProblem(edited(CODEX, (m) => (m.mcpServers = {})), `${CODEX}: nothing automatic: key "mcpServers"`);
});

test('nothing automatic: unlisted keys in each catalogue, at the top, in an entry and nested', () => {
  expectProblem(edited(CLAUDE_MARKET, (c) => (c.hooks = {})), `${CLAUDE_MARKET}: nothing automatic: key "hooks"`);
  expectProblem(edited(CLAUDE_MARKET, (c) => (c.plugins[0].mcpServers = {})), `${CLAUDE_MARKET}: nothing automatic: key "mcpServers"`);
  expectProblem(edited(CODEX_MARKET, (c) => (c.commands = [])), `${CODEX_MARKET}: nothing automatic: key "commands"`);
  expectProblem(edited(CODEX_MARKET, (c) => (c.plugins[0].source.ref = 'x')), `${CODEX_MARKET}: nothing automatic: key "source.ref"`);
});

test('nothing automatic: hooks in the front matter of a skill', () => {
  const skill = '---\ndisable-model-invocation: true\nhooks:\n  Stop: []\n---\n';
  expectProblem({ [SKILL]: skill }, `${SKILL}: nothing automatic: hooks or monitors in the front matter`);
});

test('MCP off by default', () => {
  expectProblem(edited(CLAUDE, (m) => (m.mcpServers = {})), 'MCP off by default');
  assert.equal(check(edited(CLAUDE, (m) => Object.assign(m, { mcpServers: {}, defaultEnabled: false }))).error, undefined);
});

test('skills run only when called', () => {
  expectProblem({ [SKILL]: '---\nname: hello\n---\n' }, `${SKILL}: skills run only when called`);
  expectProblem({ [OPENAI]: null }, `${OPENAI}: skills run only when called`);
  expectProblem({ [OPENAI]: 'policy:\n  allow_implicit_invocation: true\n' }, `${OPENAI}: skills run only when called`);
  expectProblem({ [OPENAI]: 'other:\n  allow_implicit_invocation: false\n' }, `${OPENAI}: skills run only when called`);
});

test('imports stay inside the plugin', () => {
  const sources = [
    "import x from '../../../scripts/x.mjs';",
    "export * from '../../other/x.mjs';",
    "const x = await import('left-pad');",
    "import 'fs';",
    "const x = require('./%2e%2e/%2e%2e/%2e%2e/x.cjs');",
    'const x = await import(`../../x.mjs`);',
  ];
  for (const source of sources) {
    expectProblem({ [`${PLUGIN}/tools/main.mjs`]: `// first line\n${source}\n` }, `${PLUGIN}/tools/main.mjs:2: imports stay inside`);
  }
});

test('imports: text in comments, strings, templates and regular expressions is not an import', () => {
  const source = [
    "// import a from 'comment'",
    "/* from 'block' */",
    'const b = "import c from \'string\'";',
    "const d = /from 'regex'/.test(b);",
    'const e = `from "template" ${b} import("tail")`;',
    "const f = Array.from('abc');",
    "const g = { from: 'key' };",
    "import real from './real.mjs';",
    'const h = `${await import("./inside.mjs")}`;',
  ].join('\n');
  assert.deepEqual(specifiers(source).map(({ name }) => name), ['./real.mjs', './inside.mjs']);
});

const secrets = () => ({
  'home path (Windows)': ['C:', 'Users', 'someone', 'file.txt'].join('\\'),
  'home path (JSON)': ['C:', 'Users', 'someone'].join('\\\\'),
  'home path (macOS)': ['', 'Users', 'someone', 'file'].join('/'),
  'home path (Linux)': ['', 'home', 'someone', 'file'].join('/'),
  'home path (Git Bash)': ['', 'c', 'Users', 'someone'].join('/'),
  'e-mail address': ['someone', 'mail.invalid'].join('@'),
  'private key': ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' '),
  'GitHub token': ['ghp', 'a1B2'.repeat(9)].join('_'),
  'Anthropic key': ['sk', 'ant', 'api03', 'a1B2'.repeat(8)].join('-'),
  'OpenAI key': ['sk', 'proj', 'a1B2'.repeat(8)].join('-'),
  'AWS key': ['AKIA', 'ABCD2345'.repeat(2)].join(''),
  'home path (encoded Windows)': ['C', '', 'Users', 'someone', 'project'].join('-'),
  'home path (encoded Linux)': ['', 'home', 'someone', 'project'].join('-'),
  'home path (encoded macOS)': ['', 'Users', 'someone', 'project'].join('-'),
});

test('private data: each kind is reported with file and line, and never echoed', () => {
  for (const [name, secret] of Object.entries(secrets())) {
    const kind = name.replace(/ \(.*/, '');
    const lines = expectProblem({ 'docs/note.md': `first\nsee ${secret} here\n` }, `docs/note.md:2: private data: ${kind}`);
    assert.ok(!lines.join('\n').includes(secret), `${name} was echoed`);
    assert.ok(!lines.join('\n').includes('someone'), `${name} was partly echoed`);
  }
});

test('private data: another rule quoting such a value redacts it', () => {
  const path = secrets()['home path (Linux)'];
  const lines = expectProblem({ [`${PLUGIN}/tools/main.mjs`]: `import '${path}';\n` }, 'imports stay inside: "<redacted>');
  assert.ok(!lines.join('\n').includes('someone'));
});

test('private data: placeholders, allowed addresses, URLs and binary files pass', () => {
  const at = (local, domain) => [local, domain].join('@');
  const text = [
    at('12+name', 'users.noreply.github.com'),
    at('noreply', 'anthropic.com'),
    at('someone', 'example.org'),
    ['https://host.invalid', 'home', 'page'].join('/'),
    ['', 'home', '<user>', 'file'].join('/'),
    'actions/checkout@v7.0.1',
    'tool --home-dir here, and a go-home-button',
  ].join('\n');
  const binary = Buffer.from([0, 1, 2, 3, 0, 255]);
  assert.equal(check({ 'docs/note.md': text, 'docs/image.bin': binary }).error, undefined);
});

test('catalogues: a source that is not a folder directly under plugins/', () => {
  const extra = { 'extra/hooks/hooks.json': '{}\n', 'plugins/sample/tools/x.txt': 'x\n' };
  for (const source of ['./extra', './plugins', './plugins/sample/tools']) {
    const change = {
      ...extra,
      ...edited(CLAUDE_MARKET, (c) => (c.plugins[0].source = source)),
      ...edited(CODEX_MARKET, (c) => (c.plugins[0].source.path = source)),
    };
    for (const path of [CLAUDE_MARKET, CODEX_MARKET]) expectProblem(change, `${path}: catalogue: source path of "sample" is not a folder directly under plugins/`);
  }
});

test('nothing automatic: a Codex policy other than on request', () => {
  const message = `${CODEX_MARKET}: nothing automatic: the policy of "sample"`;
  expectProblem(edited(CODEX_MARKET, (c) => (c.plugins[0].policy.installation = 'INSTALLED_BY_DEFAULT')), message);
  expectProblem(edited(CODEX_MARKET, (c) => (c.plugins[0].policy.authentication = 'ON_USE')), message);
  expectProblem(edited(CODEX_MARKET, (c) => delete c.plugins[0].policy), message);
});

test('skills: a case variant of SKILL.md', () => {
  for (const name of ['skill.md', 'Skill.MD']) {
    const path = `${PLUGIN}/skills/other/${name}`;
    expectProblem({ [path]: '---\nname: other\n---\n' }, `${path}: skills run only when called: the file must be named SKILL.md`);
  }
});

// A junction needs no privilege on Windows; the type is ignored elsewhere, where this is a symbolic link.
test('nothing automatic: a link under plugins/', () => {
  for (const link of [`${PLUGIN}/skills/linked`, 'plugins/linked']) {
    const prepare = (root) => symlinkSync(join(root, PLUGIN, 'skills', 'hello'), join(root, link), 'junction');
    expectProblem({}, `${link}: nothing automatic: a link under plugins/`, undefined, prepare);
  }
});

const git = (root, ...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));

test('tracked files are read even in a skipped folder', () => {
  const prepare = (root) => {
    git(root, 'init', '-q');
    git(root, 'add', '-f', 'dist/b.txt');
  };
  expectProblem({ 'dist/b.txt': secrets()['e-mail address'] }, 'dist/b.txt:1: private data: e-mail address', undefined, prepare);
});

// Where Git checks links out as plain files, only the index still says that this is a link.
test('nothing automatic: a link recorded in the Git index under plugins/', () => {
  const path = `${PLUGIN}/tools/linked`;
  const prepare = (root) => {
    git(root, 'init', '-q');
    const blob = spawnSync('git', ['hash-object', '-w', path], { cwd: root, encoding: 'utf8' }).stdout.trim();
    git(root, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
  };
  expectProblem({ [path]: '../../..' }, `${path}: nothing automatic: a link under plugins/`, undefined, prepare);
});

// A submodule is an index entry of mode 160000. Git may leave its path absent or an empty folder, so the index alone says it.
const SUBMODULE_COMMIT = '1111111111111111111111111111111111111111';
test('nothing automatic: a submodule recorded in the Git index under plugins/, path absent on disk', () => {
  const path = `${PLUGIN}/skills/sub`;
  const prepare = (root) => {
    git(root, 'init', '-q');
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${SUBMODULE_COMMIT},${path}`);
  };
  expectProblem({}, `${path}: nothing automatic: a submodule under plugins/`, undefined, prepare);
});

test('nothing automatic: a submodule recorded in the Git index under plugins/, path an empty folder', () => {
  const path = `${PLUGIN}/skills/sub`;
  const prepare = (root) => {
    git(root, 'init', '-q');
    mkdirSync(join(root, path), { recursive: true });
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${SUBMODULE_COMMIT},${path}`);
  };
  expectProblem({}, `${path}: nothing automatic: a submodule under plugins/`, undefined, prepare);
});

// Windows and macOS may check a folder named Plugins/ out inside plugins/, so the folder name is compared without case.
test('nothing automatic: a submodule under a case variant of plugins/ is refused', () => {
  const path = `Plugins/imperium-tools/skills/s`;
  const prepare = (root) => {
    git(root, 'init', '-q');
    git(root, 'update-index', '--add', '--cacheinfo', `160000,${SUBMODULE_COMMIT},${path}`);
  };
  expectProblem({}, `${path}: nothing automatic: a submodule under plugins/`, undefined, prepare);
});

test('nothing automatic: a link under a case variant of plugins/ is refused', () => {
  const path = `Plugins/imperium-tools/linked`;
  const prepare = (root) => {
    git(root, 'init', '-q');
    const blob = spawnSync('git', ['hash-object', '-w', path], { cwd: root, encoding: 'utf8' }).stdout.trim();
    git(root, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
  };
  expectProblem({ [path]: '../../..' }, `${path}: nothing automatic: a link under plugins/`, undefined, prepare);
});

test('private data: UTF-16 text is read', () => {
  const text = `first\nsee ${secrets()['e-mail address']} here\n`;
  const little = Buffer.from(`\uFEFF${text}`, 'utf16le');
  for (const content of [little, Buffer.from(little).swap16()]) {
    expectProblem({ 'docs/note.txt': content }, 'docs/note.txt:2: private data: e-mail address');
  }
});

test('untracked files in skipped folders are not read', () => {
  const text = secrets()['e-mail address'];
  assert.equal(check({ 'node_modules/a.txt': text, 'dist/b.txt': text, '.venv/c.txt': text }).error, undefined);
});

test('release: malformed version, other version, no heading', () => {
  expectProblem({}, 'the version is not of the form x.y.z', { release: '1.2' });
  expectProblem({}, `${CLAUDE}: release: the version differs from 1.2.4`, { release: '1.2.4' });
  expectProblem({ 'CHANGELOG-1.2.md': null }, 'has no "### 1.2.3" heading', { release: '1.2.3' });
  expectProblem({ 'CHANGELOG-1.2.md': '## 1.2.3\n\n- An entry.\n' }, 'has no "### 1.2.3" heading', { release: '1.2.3' });
});

test('release: an empty block', () => {
  const changelog = '# Changelog 1.2\n\n### 1.2.3\n\n#### Added\n\n### 1.2.2\n\n- Older.\n';
  expectProblem({ 'CHANGELOG-1.2.md': changelog }, "the version's block is empty", { release: '1.2.3' });
});

test('release: a block that says it is unreleased', () => {
  const changelog = '### 1.2.3 (unreleased)\n\n- An entry.\n';
  expectProblem({ 'CHANGELOG-1.2.md': changelog }, 'says "(unreleased)"', { release: '1.2.3' });
});

test('release notes are the version block and nothing after it', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-notes-'));
  try {
    for (const path of ['scripts/check-repo/release.mjs', 'scripts/check-repo/files.mjs']) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), readFileSync(join(repository, path)));
    }
    writeFileSync(join(root, 'CHANGELOG-1.2.md'), validFiles()['CHANGELOG-1.2.md']);
    const notes = (version) => spawnSync(process.execPath, [join(root, 'scripts/check-repo/release.mjs'), version], { encoding: 'utf8' });
    assert.equal(notes('1.2.3').stdout, '### 1.2.3\n\n#### Added\n\n- A made-up entry.\n');
    assert.equal(notes('1.2.9').status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('one agent-started skill and one hook file, both in the calculator plugin; every other one is refused', () => {
  const cas = 'plugins/imperium-cas';
  const skill = `${cas}/skills/cas/SKILL.md`;
  const hooks = `${cas}/hooks/hooks.json`;
  const listed = validFiles();
  listed[CLAUDE_MARKET].plugins.push({ name: 'imperium-cas', source: `./${cas}` });
  listed[CODEX_MARKET].plugins.push({ name: 'imperium-cas', source: { source: 'local', path: `./${cas}` }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } });
  const base = {
    [CLAUDE_MARKET]: listed[CLAUDE_MARKET],
    [CODEX_MARKET]: listed[CODEX_MARKET],
    [`${cas}/.claude-plugin/plugin.json`]: { name: 'imperium-cas', version: '1.2.3' },
    [`${cas}/.codex-plugin/plugin.json`]: { name: 'imperium-cas', version: '1.2.3', skills: './skills/' },
    [`${cas}/LICENSE`]: 'A made-up licence.\n',
    [skill]: '---\nname: cas\n---\nText.\n',
    [`${cas}/skills/cas/agents/openai.yaml`]: 'policy:\n  allow_implicit_invocation: true\n',
    [hooks]: { hooks: { PreToolUse: [] } },
  };
  assert.equal(check(base).ok, true, JSON.stringify(check(base).error));
  const refused = (change) => {
    const result = check({ ...base, ...change });
    assert.ok(!result.ok, JSON.stringify(Object.keys(change)));
    return result.error.join('\n');
  };
  assert.match(refused({ [`${cas}/skills/other/SKILL.md`]: '---\nname: other\n---\n' }), /skills run only when called/);
  assert.match(refused({ [SKILL]: '---\nname: hello\n---\n' }), /skills run only when called/);
  assert.match(refused({ [`${PLUGIN}/hooks/hooks.json`]: { hooks: { PreToolUse: [] } } }), /nothing automatic/);
  assert.match(refused({ [`${cas}/hooks/more.json`]: { hooks: { PreToolUse: [] } } }), /nothing automatic/);
  assert.match(refused({ [hooks]: { hooks: { PreToolUse: [], SessionStart: [] } } }), /only PreToolUse/);
});

test('the command line: clean is 0, wrong usage is 2, problems are 1', () => {
  const run = (...args) => spawnSync(process.execPath, [join(repository, 'scripts/check-repo.mjs'), ...args], { encoding: 'utf8' });
  assert.equal(run().status, 0, run().stdout);
  for (const args of [['--nope'], ['--release'], ['--release', '0.1.0', 'more']]) assert.equal(run(...args).status, 2, args.join(' '));
  const bad = run('--release', '9.9.9');
  assert.equal(bad.status, 1);
  assert.ok(bad.stdout.trim().split('\n').length >= 2);
});
