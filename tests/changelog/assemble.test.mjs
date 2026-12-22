// The changelog fragment assembler (tools/changelog-assemble.mjs) against temporary repository folders: fragment
// parsing, ordering and section grouping, insertion under the version heading, refusal of a malformed fragment with no
// partial write, idempotence on an empty changelog.d, and the CLI exit codes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { assemble, insertBlock, main, parseFragment, readFragments, renderBlock } from '../../plugins/imperium-tools/tools/changelog-assemble.mjs';

const SCRIPT = fileURLToPath(new URL('../../plugins/imperium-tools/tools/changelog-assemble.mjs', import.meta.url));
const frag = (section, body) => `---\nsection: ${section}\n---\n${body}\n`;
const HEAD = '# Changelog 0.16\n\n### 0.16.0 (unreleased)\n\n- Existing entry, kept as it is.\n\n### 0.15.0\n\n- Older entry.\n';

let root;
const dir = () => path.join(root, 'changelog.d');
const put = (name, text) => { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(path.join(dir(), name), text); };
const changelog = () => fs.readFileSync(path.join(root, 'CHANGELOG-0.16.md'), 'utf8');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-assemble-'));
  fs.writeFileSync(path.join(root, 'CHANGELOG-0.16.md'), HEAD);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('parseFragment', () => {
  test('reads the section and adds the bullet marker to a plain entry', () => {
    const r = parseFragment(frag('Added', 'DCT-X, a thing.\n  continued here.'));
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, { section: 'Added', entry: '- DCT-X, a thing.\n  continued here.' });
  });

  test('keeps an entry that already starts with a bullet', () => {
    assert.equal(parseFragment(frag('Fixed', '- Fixes the thing.')).value.entry, '- Fixes the thing.');
  });

  test('refuses a missing front matter, an unknown section, an empty entry, a heading and extra keys', () => {
    assert.equal(parseFragment('- no front matter\n').ok, false);
    assert.match(parseFragment(frag('Improved', 'x')).error, /unknown section "Improved"/);
    assert.match(parseFragment(frag('Added', '   ')).error, /empty entry/);
    assert.match(parseFragment(frag('Added', '## a heading')).error, /heading/);
    assert.match(parseFragment('---\nsection: Added\nnode: x\n---\nx\n').error, /exactly one line/);
  });

  test('keeps the relative indentation of continuation lines and strips only their shared minimum', () => {
    const r = parseFragment(frag('Added', 'Lead.\n    deeper\n  shallow\n\n      code-ish'));
    assert.equal(r.value.entry, '- Lead.\n    deeper\n  shallow\n\n      code-ish');
  });

  test('a heading inside a code fence is kept, and a heading after a closed fence is still refused', () => {
    const r = parseFragment(frag('Docs', 'Shows a section:\n  ```md\n  # Not a heading\n  ```'));
    assert.equal(r.ok, true);
    assert.equal(r.value.entry, '- Shows a section:\n  ```md\n  # Not a heading\n  ```');
    assert.match(parseFragment(frag('Docs', '```\ncode\n```\n# heading')).error, /heading/);
  });

  test('a code fence that is never closed is refused, so it cannot hide the rest of the changelog', () => {
    assert.match(parseFragment(frag('Docs', 'x\n```\n# still open')).error, /never closed/);
  });
});

describe('readFragments', () => {
  test('a missing directory holds no fragments', () => {
    assert.deepEqual(readFragments(path.join(root, 'none')), { ok: true, value: [] });
  });

  test('collects every bad fragment, not only the first', () => {
    put('good.md', frag('Added', 'ok'));
    put('Bad Name.md', frag('Added', 'x'));
    put('broken.md', 'no front matter');
    const r = readFragments(dir());
    assert.equal(r.ok, false);
    assert.match(r.error, /Bad Name\.md: not a fragment name/);
    assert.match(r.error, /broken\.md: no front matter/);
  });

  test('a dot-named file in changelog.d is reported as a bad fragment, not silently dropped', () => {
    put('good.md', frag('Added', 'ok'));
    put('.hidden.md', frag('Added', 'x'));
    const r = readFragments(dir());
    assert.equal(r.ok, false);
    assert.match(r.error, /\.hidden\.md: not a fragment name/);
    assert.doesNotMatch(r.error, /good\.md/);
  });

  test('README.md in changelog.d documents the folder and is the only file that is not read as a fragment', () => {
    put('README.md', 'Documents the folder, with no front matter.');
    put('a.md', frag('Added', 'x'));
    const r = readFragments(dir());
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.map((f) => f.file), ['a.md']);
  });

  test('a folder in changelog.d is refused, not silently skipped, and blocks assembly with no write', () => {
    put('good.md', frag('Added', 'ok'));
    fs.mkdirSync(path.join(dir(), 'nested.md'));
    const before = changelog();
    const r = assemble(root, '0.16.0');
    assert.equal(r.ok, false);
    assert.equal(r.bad, true);
    assert.match(r.error, /nested\.md: not a regular file/);
    assert.equal(changelog(), before);
    assert.deepEqual(fs.readdirSync(dir()).sort(), ['good.md', 'nested.md']);
  });

  test('a symlink in changelog.d is refused, not silently skipped (skipped when the OS cannot create symlinks)', (t) => {
    put('good.md', frag('Added', 'ok'));
    try {
      fs.symlinkSync(path.join(root, 'CHANGELOG-0.16.md'), path.join(dir(), 'linked.md'), 'file');
    } catch (e) {
      t.skip(`cannot create a symlink here: ${e.code}`);
      return;
    }
    const r = readFragments(dir());
    assert.equal(r.ok, false);
    assert.match(r.error, /linked\.md: not a regular file/);
    assert.doesNotMatch(r.error, /good\.md/);
  });
});

describe('assemble', () => {
  test('orders by section (Added before Fixed, whatever the file name) then by file name, and groups each section', () => {
    put('zeta.md', frag('Fixed', 'Fix from zeta.'));
    put('beta.md', frag('Added', 'Second added, from beta.'));
    put('alpha.md', frag('Added', 'First added, from alpha.'));
    put('gamma.md', frag('Changed', 'Changed from gamma.'));
    const r = assemble(root, '0.16.0');
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.fragments, ['alpha.md', 'beta.md', 'gamma.md', 'zeta.md']);
    const text = changelog();
    const added = text.indexOf('#### Added');
    const changed = text.indexOf('#### Changed');
    const fixed = text.indexOf('#### Fixed');
    assert.ok(added > 0 && added < changed && changed < fixed, 'sections are out of order');
    assert.equal(text.split('#### Added').length - 1, 1, 'Added is grouped under one heading');
    assert.ok(text.indexOf('First added') < text.indexOf('Second added'), 'entries are out of file-name order');
  });

  test('inserts the block at the end of the version section and leaves the other sections alone', () => {
    put('a.md', frag('Docs', 'A doc note.'));
    assert.equal(assemble(root, '0.16.0').ok, true);
    const text = changelog();
    assert.ok(text.includes('- Existing entry, kept as it is.'), 'an existing entry was lost');
    const block = text.indexOf('#### Docs');
    assert.ok(block > text.indexOf('- Existing entry') && block < text.indexOf('### 0.15.0'), 'block is not inside the 0.16.0 section');
    assert.ok(text.includes('- Older entry.'));
  });

  test('a changelog without the version heading gets one, and a missing file is created', () => {
    put('a.md', frag('Added', 'New.'));
    assert.equal(assemble(root, '0.17.0').value.file, 'CHANGELOG-0.17.md');
    assert.match(fs.readFileSync(path.join(root, 'CHANGELOG-0.17.md'), 'utf8'), /^# Changelog 0\.17\n[\s\S]*### 0\.17\.0 \(unreleased\)\n\n#### Added\n\n- New\./);
  });

  test('a second run for the same version appends another Added block under the same heading (pins current behaviour, see release.md)', () => {
    put('a.md', frag('Added', 'First.'));
    assert.equal(assemble(root, '0.16.0').ok, true);
    put('b.md', frag('Added', 'Second.'));
    assert.equal(assemble(root, '0.16.0').ok, true);
    const text = changelog();
    assert.equal(text.split('#### Added').length - 1, 2, 'a second run merges into the existing subsection, but the doc says it appends');
    assert.ok(text.indexOf('- First.') < text.indexOf('- Second.'));
  });

  test('deletes the fragments it consumed', () => {
    put('a.md', frag('Added', 'x'));
    assert.deepEqual(fs.readdirSync(dir()), ['a.md']);
    assemble(root, '0.16.0');
    assert.deepEqual(fs.readdirSync(dir()), []);
  });

  test('a malformed fragment is refused with no partial write: the changelog and every fragment are unchanged', () => {
    put('a-good.md', frag('Added', 'Would be assembled.'));
    put('b-bad.md', frag('Nope', 'Unknown section.'));
    const before = changelog();
    const r = assemble(root, '0.16.0');
    assert.equal(r.ok, false);
    assert.equal(r.bad, true);
    assert.match(r.error, /b-bad\.md: unknown section "Nope"/);
    assert.equal(changelog(), before, 'the changelog was written');
    assert.deepEqual(fs.readdirSync(dir()).sort(), ['a-good.md', 'b-bad.md'], 'a fragment was deleted');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.includes('.tmp-')), [], 'a temporary file was left');
  });

  test('an empty or absent changelog.d is a no-op: the file is byte-identical and a second run changes nothing', () => {
    const before = changelog();
    assert.deepEqual(assemble(root, '0.16.0').value, { file: 'CHANGELOG-0.16.md', count: 0, fragments: [], written: false });
    fs.mkdirSync(dir());
    assert.equal(assemble(root, '0.16.0').value.written, false);
    assert.equal(changelog(), before);
    put('a.md', frag('Fixed', 'Once.'));
    assemble(root, '0.16.0');
    const once = changelog();
    assert.equal(assemble(root, '0.16.0').value.count, 0);
    assert.equal(changelog(), once, 'a second run changed the changelog');
  });

  test('a dry run reports the fragments and writes nothing', () => {
    put('a.md', frag('Added', 'x'));
    const before = changelog();
    const r = assemble(root, '0.16.0', { dryRun: true });
    assert.deepEqual(r.value.fragments, ['a.md']);
    assert.equal(changelog(), before);
    assert.deepEqual(fs.readdirSync(dir()), ['a.md']);
  });

  test('a version that is not x.y.z is refused', () => {
    assert.match(assemble(root, '0.16').error, /not x\.y\.z/);
  });
});

describe('renderBlock and insertBlock', () => {
  test('renderBlock puts sections in the fixed order and separates them with a blank line', () => {
    const block = renderBlock([
      { section: 'Fixed', file: 'a.md', entry: '- F.' },
      { section: 'Added', file: 'b.md', entry: '- A.' },
    ]);
    assert.equal(block, '#### Added\n\n- A.\n\n#### Fixed\n\n- F.');
  });

  test('insertBlock with an existing version section keeps a single blank line before the next heading', () => {
    const out = insertBlock('### 0.16.0 (unreleased)\n\n- one\n### 0.15.0\n\n- two\n', '0.16.0', '#### Docs\n\n- d');
    assert.equal(out, '### 0.16.0 (unreleased)\n\n- one\n\n#### Docs\n\n- d\n\n### 0.15.0\n\n- two\n');
  });
});

describe('CLI', () => {
  test('exit 0 on success, 1 on a bad fragment, 2 on usage', () => {
    put('a.md', frag('Added', 'Via the CLI.'));
    const ok = main(['--version', '0.16.0', '--root', root]);
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(ok.out).count, 1);
    put('b.md', 'bad');
    assert.equal(main(['--version', '0.16.0', '--root', root]).code, 1);
    assert.equal(main(['--root', root]).code, 2);
    assert.equal(main(['--version', '0.16.0', '--bogus', 'x']).code, 2);
  });

  test('runs as a script and prints the summary on stdout', () => {
    put('a.md', frag('Changed', 'Script run.'));
    const out = execFileSync(process.execPath, [SCRIPT, '--version', '0.16.0', '--root', root], { encoding: 'utf8' });
    assert.equal(JSON.parse(out).file, 'CHANGELOG-0.16.md');
    assert.match(changelog(), /#### Changed\n\n- Script run\./);
  });
});

describe('fragment names, headings and I/O failures', () => {
  test('a continuation line that starts with an issue reference is kept; a markdown heading is still refused', () => {
    const r = parseFragment(frag('Fixed', 'Fixes the thing.\n  #123 is the related issue.'));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.value.entry, '- Fixes the thing.\n  #123 is the related issue.');
    assert.equal(parseFragment(frag('Fixed', 'Entry.\n# Heading')).ok, false);
    assert.equal(parseFragment(frag('Fixed', 'Entry.\n  ### Indented heading')).ok, false);
  });

  test('README.md in changelog.d is documentation, not a fragment, and does not block assembly', () => {
    put('README.md', '# Fragments\n\nOne file per node PR.\n');
    put('a.md', frag('Added', 'Assembled.'));
    const r = assemble(root, '0.16.0');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.value.count, 1);
    assert.deepEqual(fs.readdirSync(dir()), ['README.md'], 'the README was consumed or deleted');
  });

  test('an unreadable changelog (a directory at the target path) returns a Result with no throw, no temp file and no fragment deleted', () => {
    fs.rmSync(path.join(root, 'CHANGELOG-0.16.md'));
    fs.mkdirSync(path.join(root, 'CHANGELOG-0.16.md'));
    put('a.md', frag('Added', 'Kept.'));
    let r;
    assert.doesNotThrow(() => { r = assemble(root, '0.16.0'); });
    assert.equal(r.ok, false);
    assert.notEqual(r.bad, true);
    assert.match(r.error, /cannot read CHANGELOG-0\.16\.md/);
    assert.deepEqual(fs.readdirSync(dir()), ['a.md']);
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.includes('.tmp-')), []);
  });

  test('exit 2, not an uncaught exception, for an unreadable changelog from the CLI', () => {
    fs.rmSync(path.join(root, 'CHANGELOG-0.16.md'));
    fs.mkdirSync(path.join(root, 'CHANGELOG-0.16.md'));
    put('a.md', frag('Added', 'Kept.'));
    const r = main(['--version', '0.16.0', '--root', root]);
    assert.equal(r.code, 2, r.out);
    assert.doesNotMatch(r.out, /\bat .*\.mjs:\d+/, 'a stack trace was printed');
  });

  test('a failed temporary write leaves no temp file, changes nothing and deletes no fragment', () => {
    put('a.md', frag('Added', 'Kept.'));
    const before = changelog();
    const tmp = path.join(root, `CHANGELOG-0.16.md.tmp-${process.pid}`);
    fs.mkdirSync(tmp);
    let r;
    try {
      assert.doesNotThrow(() => { r = assemble(root, '0.16.0'); });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    assert.equal(r.ok, false);
    assert.notEqual(r.bad, true);
    assert.match(r.error, /cannot write CHANGELOG-0\.16\.md/);
    assert.equal(changelog(), before);
    assert.deepEqual(fs.readdirSync(dir()), ['a.md']);
  });
});

describe('the tool away from the project', () => {
  test('without --root the current folder is the project, not the folder the tool is in', () => {
    fs.writeFileSync(path.join(root, 'CHANGELOG-0.16.md'), HEAD);
    put('a.md', frag('Added', 'From here.'));
    const out = execFileSync(process.execPath, [SCRIPT, '--version', '0.16.0', '--dry-run'], { cwd: root, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out).fragments, ['a.md']);
  });

  test("this repository's own fragments are valid", () => {
    const repo = fileURLToPath(new URL('../..', import.meta.url));
    const out = execFileSync(process.execPath, [SCRIPT, '--version', '0.0.0', '--dry-run'], { cwd: repo, encoding: 'utf8' });
    assert.equal(JSON.parse(out).written, false);
  });
});
