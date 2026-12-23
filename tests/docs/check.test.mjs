import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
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
  assert.match(result.out, /README\.md:1  fact: trays says "4", src\/oven\.js:1 says "8" \(docs sync\)/);
  assert.match(result.out, /src\/help\.js:1 .*\(edit by hand: sync writes only documents\)/);
  assert.deepEqual(brief(root), ['fact README.md:1 trays', 'fact docs/a.md:1 trays', 'fact src/help.js:1 trays']);
});

test('--report lists the same findings and exits 0', (t) => {
  const root = project(t, { 'src/oven.js': CODE, 'README.md': `${mark(4)}\n`, 'docs.config.json': facts() });
  const result = docs(root, 'check', '--report');
  assert.equal(result.code, 0);
  assert.match(result.out, /README\.md:1  fact:/);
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
  assert.match(out, /\[cut: 3 more findings; --limit 23 shows all\]\n23 findings; checked 1 document, 1 fact, 0 sets\n$/);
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
