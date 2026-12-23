// Tests for the page that `plan.mjs view` writes (`node --test tests/plan`). All plans are made up.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, test } from 'node:test';
import { rmTmp } from './helpers.mjs';
import { newNode } from '../../plugins/imperium-tools/tools/plan/schema.mjs';
import { webUrl } from '../../plugins/imperium-tools/tools/plan/view/client/dom.mjs';
import { STATE_KEYS } from '../../plugins/imperium-tools/tools/plan/view/client/filters.mjs';
import { CLIENT_MODULES, clientScript, viewPage } from '../../plugins/imperium-tools/tools/plan/view/page.mjs';
import { checkTarget } from '../../plugins/imperium-tools/tools/plan/view/target.mjs';
import { VIEW, add, embedded, go, mixed, must, page, refused, seed, tmp, tmps } from './view-helpers.mjs';

after(() => tmps.forEach(rmTmp));

describe('the page file', () => {
  const hostile = '</script><script>alert(1)</script><!-- <img src=x onerror=alert(1)> \u2028 "\'& $& ${x}';

  test('hostile text cannot leave its element and comes back unchanged as data', () => {
    const dir = seed([add('A', '--accept', hostile, '--notes', hostile, '--repo', 'r'), ['set', 'A', 'title', hostile]]);
    const file = path.join(dir, 'plan.json');
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...plan, title: hostile }));
    const { html } = page(dir, '--made-from', hostile);
    assert.equal(html.match(/<script/g).length, 2);
    assert.equal(html.match(/<\/script/g).length, 2);
    assert.equal(html.match(/<img|<!--/g), null);
    assert.equal(html.match(/<title>/g).length, 1);
    const model = JSON.parse(embedded(html));
    assert.deepEqual([model.title, model.madeFrom, model.items[0].title, model.items[0].notes, model.items[0].checks[0].text], Array(5).fill(hostile));
  });

  test('the policy allows only the inlined code and style, by hash, and no network', () => {
    const { html } = page(mixed());
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
    const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
    assert.equal(csp, `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; base-uri 'none'; form-action 'none'`);
    assert.doesNotMatch(html, /\s(?:src|srcset)=|<link|@import|url\((?!#)|\sstyle="/);
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest/);
  });

  test('the inlined code parses, holds no module syntax and has distinct top-level names', () => {
    const script = clientScript();
    assert.doesNotThrow(() => new Function(script));
    assert.doesNotMatch(script, /^\s*(?:import|export)\s/m);
    const names = CLIENT_MODULES.flatMap((m) => [...fs.readFileSync(path.join(VIEW, m), 'utf8').matchAll(/^(?:export )?(?:const|let|function|class) (\w+)/gm)].map((x) => x[1]));
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
  });

  test('only http and https addresses become links', () => {
    assert.equal(webUrl('https://example.test/a'), 'https://example.test/a');
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'file:///c:/x', '//example.test', 'plan.md#L1', '']) assert.equal(webUrl(bad), null, bad);
  });

  test('the same plan gives the same bytes, and only arguments add when and from what it was made', () => {
    const dir = mixed();
    const plain = page(dir).html;
    assert.equal(page(dir).html, plain);
    assert.doesNotMatch(embedded(plain), /"made(?:At|From)":"[^"]/);
    const model = JSON.parse(embedded(page(dir, '--made-at', '2026-12-01', '--made-from', 'abc123').html));
    assert.deepEqual([model.madeAt, model.madeFrom], ['2026-12-01', 'abc123']);
  });

  test('an empty plan makes a page', () => {
    const { r, html } = page(seed([]));
    assert.match(r.value, /wrote 0 item\(s\)/);
    assert.deepEqual(JSON.parse(embedded(html)).items, []);
  });

  test('a guarded view refuses a stale revision and writes nothing', () => {
    const out = path.join(tmp(), 'x.html');
    refused(go(mixed(), 'view', '--out', out, '--if-revision', '0'.repeat(64)), /stale revision/);
    assert.equal(fs.existsSync(out), false);
  });

  test('a page that cannot be built is an error, not a throw', () => {
    assert.equal(viewPage(null).ok, false);
  });

  test('1,000 items take little longer than reading the plan does', () => {
    const dir = seed([]);
    const file = path.join(dir, 'plan.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), groups: [{ id: 'g', title: 'g' }] }));
    for (let i = 0; i < 1000; i++) {
      const depends = [i - 1, i - 7, i - 50].filter((d) => d >= 0 && i % 20).map((d) => `N${d}`);
      fs.writeFileSync(path.join(dir, 'nodes', `n${i}.json`), JSON.stringify(newNode({ id: `N${i}`, title: `Item ${i}`, group: 'g', repos: [`r${i % 9}`], depends, notes: 'x'.repeat(500) })));
    }
    // The baseline is measured in the same moments, so a busy machine slows both. The best of five tries counts.
    const timed = (fn) => { const start = performance.now(); fn(); return performance.now() - start; };
    let [read, write] = [Infinity, Infinity];
    for (let i = 0; i < 5; i += 1) {
      read = Math.min(read, timed(() => assert.ok(go(dir, 'list').ok)));
      write = Math.min(write, timed(() => assert.match(page(dir).r.value, /wrote 1000 item\(s\)/)));
    }
    assert.ok(write < 5 * read + 500, `reading took ${Math.round(read)} ms, the page ${Math.round(write)} ms`);
  });
});

describe('where the page may be written', () => {
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const repo = () => {
    const dir = tmp();
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, '.gitignore'), '/private/\n');
    return dir;
  };

  test('a file that Git would pick up is refused, also in a folder that does not exist yet', () => {
    const dir = repo();
    for (const out of ['page.html', path.join('new', 'deep', 'page.html')]) {
      refused(go(mixed(), 'view', '--out', path.join(dir, out)), /not ignored.*whole text/);
      assert.equal(fs.existsSync(path.join(dir, out)), false);
    }
    assert.equal(fs.existsSync(path.join(dir, 'new')), false);
  });

  test('an ignored file is written, a tracked one is refused even when ignored, and --force writes', () => {
    const dir = repo();
    const out = path.join(dir, 'private', 'page.html');
    must(go(mixed(), 'view', '--out', out));
    git(dir, 'add', '-f', 'private/page.html');
    refused(go(mixed(), 'view', '--out', out), /and tracked/);
    must(go(mixed(), 'view', '--out', path.join(dir, 'page.html'), '--force'));
    assert.ok(fs.existsSync(path.join(dir, 'page.html')));
  });

  test('a tracked file is found whatever the case or Unicode form of --out, of the folder, and of the name in Git', () => {
    const dir = repo();
    const names = ['private/f.html', 'private/\u00e9t\u00e9.html', 'private/sub/deep.html'];
    for (const name of names) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), 'tracked');
    }
    git(dir, 'add', '-f', '.');
    // Gone from the disk but still in the index: only Git knows these names now.
    fs.rmSync(path.join(dir, 'private', 'sub'), { recursive: true });
    for (const out of ['private/F.HTML', 'PRIVATE/F.HTML', 'private/\u00c9T\u00c9.html', 'private/e\u0301te\u0301.html', 'private/SUB/Deep.html']) {
      const r = checkTarget(path.join(dir, out));
      assert.equal(r.ok, false, out);
      // Where case matters, PRIVATE is another folder that nothing ignores, but the tracked name still wins.
      assert.match(r.error, /and tracked/, out);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'private', 'f.html'), 'utf8'), 'tracked');
    assert.ok(checkTarget(path.join(dir, 'private', 'other.html')).ok);
  });

  test('a repository that Git cannot read is refused', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: nowhere');
    refused(checkTarget(path.join(dir, 'page.html')), /Git cannot say/);
  });

  test('a flag of view or list is a usage error elsewhere', () => {
    const dir = mixed();
    for (const args of [['list', '--force'], ['ready', '--force'], ['check', '--holds'], ['render', '--made-at', 'x']]) {
      const r = go(dir, ...args);
      assert.equal(r.usage, true, args.join(' '));
      assert.match(r.error, /is not supported by/);
    }
  });

  test('--out is required and must name an .html file, so plan data cannot be overwritten', () => {
    const dir = mixed();
    assert.equal(go(dir, 'view').usage, true);
    refused(go(dir, 'view', '--out', path.join(dir, 'plan.json'), '--force'), /must name an \.html file/);
  });
});

describe('colours', () => {
  const css = fs.readFileSync(path.join(VIEW, 'style.css'), 'utf8');
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const themes = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) => Object.fromEntries([...m[1].matchAll(/--([\w-]+): (#[0-9a-f]{6})/g)].map((x) => [x[1], x[2]])));

  test('text reaches 4.5:1 and control edges 3:1 on every surface, light and dark', () => {
    assert.equal(themes.length, 2);
    const low = themes.flatMap((t, i) => ['bg', 'surface', 'hover', 'selected'].flatMap((surface) =>
      [...['text', 'muted', 'accent', ...STATE_KEYS].map((ink) => [ink, 4.5]), ['edge', 3]]
        .filter(([ink, floor]) => contrast(t[ink], t[surface]) < floor).map(([ink]) => `${i ? 'dark' : 'light'}: ${ink} on ${surface} ${contrast(t[ink], t[surface]).toFixed(2)}`)));
    assert.deepEqual(low, []);
  });
});
