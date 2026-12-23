import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { slowNotice } from '../../plugins/imperium-tools/tools/docs.mjs';
import { CODE, TRAYS, commit, config, docs, git, project, write } from './helpers.mjs';

const mark = (value) => `<!-- fact:trays -->${value}<!-- /fact -->`;
const facts = (extra = {}) => config({ facts: { trays: { ...TRAYS, ...extra } } });
const findings = (root) => JSON.parse(docs(root, 'check', '--json').out).findings;
const brief = (root) => findings(root).map((f) => `${f.rule} ${f.file}:${f.line} ${f.id}`);

test('a changed source value is reported at every stale copy and exits 1', (t) => {
  const root = project(t, {
    'src/oven.js': CODE,
    'src/help.js': 'export const help = "up to 4 trays";\n',
    'README.md': `Trays: ${mark(4)}.\n`,
    'docs/a.md': `Fine: ${mark(8)}, stale: ${mark(6)}.\n`,
    'docs.config.json': facts({ copies: [{ file: 'src/help.js', pattern: 'up to (\\d+) trays' }] }),
  });
  const result = docs(root, 'check');
  assert.equal(result.code, 1);
  assert.match(result.out, /^README\.md\n  1  fact: trays says "4", src\/oven\.js:1 says "8" \(docs sync\)/);
  assert.match(result.out, /\nsrc\/help\.js\n  1  .*\(edit by hand: sync writes only documents\)/);
  assert.deepEqual(brief(root), ['fact README.md:1 trays', 'fact docs/a.md:1 trays', 'fact src/help.js:1 trays']);
});

test('--report lists the same findings and exits 0', (t) => {
  const root = project(t, { 'src/oven.js': CODE, 'README.md': `${mark(4)}\n`, 'docs.config.json': facts() });
  const result = docs(root, 'check', '--report');
  assert.equal(result.code, 0);
  assert.match(result.out, /^README\.md\n  1  fact:/);
});

test('a marker shown as code is not a copy; an open or unknown marker is a finding', (t) => {
  const root = project(t, {
    'src/oven.js': CODE,
    'README.md': `Write \`${mark(1)}\` so:\n\n\`\`\`\n${mark(2)}\n\`\`\`\n\n<!-- fact:trays -->8\n<!-- fact:shelves -->3<!-- /fact -->\n`,
    'docs.config.json': facts(),
  });
  assert.deepEqual(brief(root), ['marker README.md:7 trays', 'marker README.md:8 shelves']);
});

test('a set member that no document names is reported; history does not count', (t) => {
  const root = project(t, {
    'src/oven.js': CODE,
    'docs/a.md': 'The oven.heat setting. Also oven.timers, which is another word.\n',
    'CHANGELOG-1.0.md': 'Added oven.timer.\n',
    'docs.config.json': config({ sets: { settings: { source: { file: 'src/oven.js', pattern: 'def\\("([a-z.]+)"\\)' }, rule: 'mentioned' } } }),
  });
  assert.deepEqual(brief(root), ['set src/oven.js:2 oven.timer']);
  write(root, { 'docs/b.md': 'Set oven.timer.\n' });
  assert.deepEqual(brief(root), []);
});

test('a configuration that cannot be checked exits 2 and says why', (t) => {
  const root = project(t, { 'src/oven.js': `${CODE}const a = "${'a'.repeat(40)}!";\nconst two = [1, 1];\n`, 'mark.js': 'V = "<!-- x"\n' });
  const source = (file, pattern) => config({ facts: { trays: { source: { file, pattern } } } });
  const cases = [
    [source('src/oven.js', 'GONE = (\\d+)'), /matches nothing/],
    [source('src/oven.js', '(1)'), /matches 2 times/],
    [source('src/oven.js', '1'), /exactly one group/],
    [source('src/oven.js', '"((?:a+)+)$'), /longer than 2 seconds/],
    [source('../oven.js', '(x)'), /outside the project/],
    [source('gone.js', '(x)'), /cannot read gone\.js/],
    [source('mark.js', 'V = "(.*)"'), /marker or a hidden character/],
    [{ schema: 'docs/1', fact: {} }, /unknown key "fact"/],
    [config({ ignore: [{ match: 'a' }] }), /needs a "reason"/],
    [config({ sets: { s: { source: { file: 'src/oven.js', pattern: '(x)' }, rule: 'table' } } }), /only rule is "mentioned"/],
    ['{', /docs\.config\.json/],
  ];
  for (const [content, message] of cases) {
    write(root, { 'docs.config.json': content });
    const result = docs(root, 'check', '--report');
    assert.equal(result.code, 2, String(message));
    assert.match(result.err, message);
  }
});

const PAGE = `See \`src/old.js\`, [the plan](plan.md#top) and \`tools/gone/\`.
Also src/moved.js in plain words.
`;
const removed = (t, files = {}) => {
  const root = project(t, {
    'src/old.js': 'old\n',
    'src/moved.js': 'a file that will move, long enough to be recognised as the same one\n',
    'docs/plan.md': '# Plan\n',
    'tools/gone/x.sh': 'x\n',
    'docs/page.md': PAGE,
    ...files,
  });
  git(root, 'rm', '-q', '-r', 'src/old.js', 'docs/plan.md', 'tools/gone');
  git(root, 'mv', 'src/moved.js', 'src/kept.js');
  commit(root, 'tidy');
  return root;
};

test('a path or folder that history shows was deleted or renamed is reported', (t) => {
  const root = removed(t);
  assert.deepEqual(brief(root), [
    'deleted-path docs/page.md:1 docs/plan.md',
    'deleted-path docs/page.md:1 src/old.js',
    'deleted-path docs/page.md:1 tools/gone',
    'deleted-path docs/page.md:2 src/moved.js',
  ]);
  assert.match(docs(root, 'check').out, /src\/moved\.js no longer exists \(renamed to src\/kept\.js in [0-9a-f]+\)/);
});

test('placeholders, URLs, commands, code examples, comments and never-tracked files do not alarm', (t) => {
  const quiet = [
    'Write `src/<name>.js`, `changelog.d/*.md` or `src/{a,b}.js`.',
    'See https://example.com/src/old.js and [there](https://example.com/src/old.js).',
    'Run `node src/old.js --fast`.',
    'It creates `out/report.json` and `data/orders.db`.',
    '<!-- was `src/old.js` -->',
    '',
    '```',
    'cat `src/old.js`',
    '```',
    '',
    '    ls src/old.js',
  ];
  const root = removed(t);
  write(root, { 'docs/page.md': `${quiet.join('\n')}\n` });
  assert.deepEqual(brief(root), []);
  // None of these but the run-time files is even a question for Git, so a plain folder passes too.
  const bare = project(t, { 'a.md': `${quiet.filter((line) => !line.includes('out/report')).join('\n')}\n` }, { isGit: false });
  assert.equal(docs(bare, 'check').code, 0);
});

test('a path that exists again, ends a longer path or is ignored as a run-time file does not alarm', (t) => {
  const root = removed(t, { 'config.local': 'x\n', 'docs/other.md': 'x\n' });
  git(root, 'rm', '-q', 'config.local');
  write(root, { '.gitignore': 'config.local\n', 'lib/src/old.js': 'new home\n' });
  commit(root, 'settings are local now');
  write(root, { 'docs/page.md': 'Copy `config.local`; edit `src/old.js`.\n' });
  assert.deepEqual(brief(root), []);
});

test('a reason in the document or in the configuration silences a finding and is counted', (t) => {
  const root = removed(t);
  write(root, {
    'docs/page.md': '<!-- docs-ignore: the story of the old script -->\nIt was `src/old.js`.\n\nNot covered: `src/moved.js`.\n<!-- docs-ignore -->\n',
    'docs.config.json': config({ ignore: [{ match: 'src/moved.js', reason: 'kept for readers of old releases' }] }),
  });
  const result = JSON.parse(docs(root, 'check', '--json').out);
  assert.equal(result.ignored, 2);
  assert.deepEqual(result.findings.map((f) => `${f.rule}:${f.line}`), ['ignore:5']);
});

test('a shallow clone or a folder without Git cannot pass the deleted-path rule', (t) => {
  const origin = removed(t);
  const holder = mkdtempSync(join(tmpdir(), 'docs-shallow-'));
  t.after(() => rmSync(holder, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(origin).href, join(holder, 'copy')]);
  const shallow = docs(join(holder, 'copy'), 'check');
  assert.equal(shallow.code, 2);
  assert.match(shallow.err, /shallow/);
  const bare = project(t, { 'a.md': 'See `src/old.js`.\n' }, { isGit: false });
  assert.equal(docs(bare, 'check').code, 2);
});

test('the text report is cut at twenty findings and says so', (t) => {
  const root = project(t, { 'src/oven.js': CODE, 'a.md': `${mark(1)}\n`.repeat(23), 'docs.config.json': facts() });
  const out = docs(root, 'check').out;
  assert.match(out, /\[cut: 3 more findings; --limit 23 shows all\]\n23 findings in 1 file \(23 fact\); checked 1 document, 1 fact, 0 sets\nto silence one, with a reason: /);
});

test('a project in a folder of a larger repository is checked and synced by its own paths', (t) => {
  const outer = project(t, {
    'app/src/oven.js': CODE,
    'app/src/old.js': 'old\n',
    'app/README.md': `${mark(4)} See \`src/old.js\`.\n`,
    'app/docs.config.json': facts(),
  });
  git(outer, 'rm', '-q', 'app/src/old.js');
  commit(outer, 'tidy');
  const app = join(outer, 'app');
  assert.deepEqual(brief(app), ['fact README.md:1 trays', 'deleted-path README.md:1 src/old.js']);
  assert.equal(docs(app, 'sync').code, 0);
  assert.deepEqual(brief(app), ['deleted-path README.md:1 src/old.js']);
});

test('findings are grouped under their file and counted by kind', (t) => {
  const root = removed(t, { 'src/oven.js': CODE, 'docs.config.json': facts() });
  write(root, { 'docs/page.md': `\`src/old.js\`\n${mark(4)}\n`, 'docs/two.md': `${mark(5)}\n` });
  const out = docs(root, 'check').out;
  assert.match(out, /^docs\/page\.md\n  1  deleted-path: src\/old\.js [^\n]*\n  2  fact: [^\n]*\ndocs\/two\.md\n  1  fact: /);
  assert.match(out, /\n3 findings in 2 files \(1 deleted-path, 2 fact\); /);
  assert.match(out, /docs-ignore: reason -->.*docs-reader-paths: reason -->/);
});

test('a half of a number or word is never equal to the source', (t) => {
  const root = project(t, {
    's.js': 'N = 8\nBIG = 1000\n',
    'a.md': 'trays: 8.0\nmax 1,000 items\nfine: 8ms, v8, 8.\nmarked <!-- fact:n -->8<!-- /fact -->.5\n',
    'docs.config.json': config({
      facts: {
        n: { source: { file: 's.js', pattern: '\\bN = (\\d+)' }, copies: ['trays: (\\d+)', 'fine: (\\d+)ms', ', v(\\d)', ', (\\d)\\.$'].map((pattern) => ({ file: 'a.md', pattern })) },
        big: { source: { file: 's.js', pattern: 'BIG = (\\d+)' }, copies: [{ file: 'a.md', pattern: 'max (\\d+)' }] },
      },
    }),
  });
  assert.deepEqual(brief(root), ['fact a.md:1 n', 'fact a.md:2 big', 'fact a.md:4 n']);
  assert.ok(findings(root).every((finding) => finding.partial));
});

test('a source that is only half matched cannot be checked', (t) => {
  const root = project(t, { 's.js': 'N = 8.5\n', 'docs.config.json': config({ facts: { n: { source: { file: 's.js', pattern: 'N = (\\d+)' } } } }) });
  const result = docs(root, 'check');
  assert.equal(result.code, 2);
  assert.match(result.err, /only part of a value at s\.js:1/);
});

test('a copy that goes on across a space, dash or range sign is partial', (t) => {
  const after = ['8 000', '8-10', '8 - 10', '8\u201310', '8 \u2013 10', '8..10', '8~10'];
  const before = ['1 8', '10-8', '10 - 8', '10 \u2013 8', '10..8'];
  const lines = [...after.map((text) => `trays: ${text}`), ...before.map((text) => `${text} shelves`)];
  const whole = ['trays: 8 per oven', 'trays: 8 - ask first', 'step - 8 shelves'];
  const files = [...lines, ...whole].map((text, i) => [`c${i}.md`, `${text}\n`]);
  const copies = files.map(([file, text]) => ({ file, pattern: text.startsWith('trays') ? 'trays: (\\d+)' : '(\\d+) shelves' }));
  const root = project(t, { 's.js': 'N = 8\n', ...Object.fromEntries(files), 'docs.config.json': config({ facts: { n: { source: { file: 's.js', pattern: 'N = (\\d+)' }, copies } } }) });
  const found = findings(root);
  assert.deepEqual(found.map((f) => f.file).sort(), lines.map((_, i) => `c${i}.md`).sort());
  assert.ok(found.every((f) => f.partial));
  write(root, { 's.js': 'N = 8 000\n' });
  assert.match(docs(root, 'check').err, /only part of a value at s\.js:1/);
});

test('with no facts or sets declared, the report says what was not compared', (t) => {
  const root = project(t, { 'a.md': '# Trays\n\nEight trays.\n' });
  const { out, code } = docs(root, 'check');
  assert.equal(code, 0);
  assert.match(out, /^no deleted paths found; checked 1 document, 0 facts, 0 sets, no docs\.config\.json\n/);
  assert.match(out, /\nno facts or sets declared: versions, counts and lists were not compared\n/);
  assert.match(out, /\ncandidates for facts: [^\n]+\n$/);
  write(root, { 'docs.config.json': config({}) });
  assert.match(docs(root, 'check').out, /versions, counts and lists were not compared/);
  write(root, { 's.js': 'N = 8\n', 'docs.config.json': config({ facts: { n: { source: { file: 's.js', pattern: 'N = (\\d+)' } } } }) });
  const declared = docs(root, 'check').out;
  assert.match(declared, /^nothing stale;/);
  assert.doesNotMatch(declared, /not compared|candidates/);
});

test('two places that claim the same characters are a configuration error', (t) => {
  const source = (name) => ({ file: 's.js', pattern: `${name} = (\\d+)` });
  const copies = [{ file: 'a.md', pattern: 'trays: (\\d+)' }];
  const root = project(t, { 's.js': 'N = 8\nM = 9\n', 'a.md': 'trays: 4\n' });
  write(root, { 'docs.config.json': config({ facts: { n: { source: source('N'), copies }, m: { source: source('M'), copies } } }) });
  const two = docs(root, 'check');
  assert.equal(two.code, 2);
  assert.match(two.err, /a\.md:1: copy of n and copy of m overlap/);
  write(root, {
    'a.md': 'ver <!-- fact:n -->8<!-- /fact -->\n',
    'docs.config.json': config({ facts: { n: { source: source('N'), copies: [{ file: 'a.md', pattern: '(\\d)<!--' }] } } }),
  });
  assert.match(docs(root, 'check').err, /marker n and copy of n overlap/);
});

test('a commented-out line is neither the source of a value nor a member of a set', (t) => {
  const root = project(t, {
    's.js': '// N = 3\n/* def("gone") */\nconst N = 8; // def("old")\ndef("here"); const url = "http://x"; def("there");\n',
    'a.md': `${mark(3)} here there\n`,
    'docs.config.json': config({
      facts: { trays: { source: { file: 's.js', pattern: 'N = (\\d+)' } } },
      sets: { s: { source: { file: 's.js', pattern: 'def\\("([a-z]+)"\\)' }, rule: 'mentioned' } },
    }),
  });
  const result = findings(root);
  assert.deepEqual(result.map((f) => `${f.rule} ${f.expected ?? f.id}`), ['fact 8']);
});

test('a section or file marked as the reader\'s project, and a template, stay silent for unlinked paths only', (t) => {
  const root = removed(t);
  write(root, {
    'docs/page.md': [
      '# Guide',
      '## In your project',
      '<!-- docs-reader-paths: the layout of the project that installs this -->',
      'Plans live in docs/plan.md; see `src/old.js` and `./plan.md`.',
      '### Deeper',
      '`src/old.js`, but [ours](plan.md).',
      '## Ours',
      '`src/old.js`',
      '',
    ].join('\n'),
    'docs/whole.md': '<!-- docs-reader-paths: a sample layout -->\n# Sample\n\n## Part\n\n`src/old.js`\n',
    'skills/x/templates/plan.md': '# Plan\n\n`src/old.js` and [kept](../../../src/old.js)\n',
    'docs/bare.md': '<!-- docs-reader-paths -->\n',
  });
  assert.deepEqual(brief(root), [
    'ignore docs/bare.md:1 docs-reader-paths',
    'deleted-path docs/page.md:4 docs/plan.md',
    'deleted-path docs/page.md:6 docs/plan.md',
    'deleted-path docs/page.md:8 src/old.js',
    'deleted-path skills/x/templates/plan.md:3 src/old.js',
  ]);
});

test('a long run says once what it is checking', () => {
  const said = [];
  let now = 0;
  const notice = slowNotice((text) => said.push(text), 5000, () => now);
  for (const [at, what] of [[1000, 'a'], [6000, 'b'], [9000, 'c']]) {
    now = at;
    notice(what);
  }
  assert.deepEqual(said, ['docs check: still working after 5 s, now b\n']);
});
