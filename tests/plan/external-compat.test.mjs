// A plan without externalPlans behaves byte for byte as it did in 0.2.1: the golden file was written by that release.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTmp, rmTmp, TOOLS } from './helpers.mjs';
import { pathToFileURL } from 'node:url';

const { run } = await import(pathToFileURL(path.join(TOOLS, 'plan.mjs')));
const GOLDEN = new URL('./golden/no-external.json', import.meta.url);

test('a plan without externalPlans gives the output of 0.2.1', () => {
  // The tool prints resolved paths, and a Windows temporary folder can be named in its short 8.3 form.
  const tmp = fs.realpathSync.native(makeTmp());
  /** A string with the temporary folder named, and the separators after it in one form on every system. */
  const portable = (text) => text.replaceAll(tmp, '<tmp>').replace(/<tmp>[\\/\w.]*/g, (p) => p.replaceAll('\\', '/'));
  try {
    const dir = path.join(tmp, 'plan');
    const env = { IMPERIUM_PLAN_CACHE_DIR: path.join(tmp, 'cache'), IMPERIUM_PLAN_STATE_DIR: path.join(tmp, 'state'), IMPERIUM_PLAN_NOW: '2026-01-02T00:00:00.000Z' };
    const plan = (...args) => run([...args, '--plan', dir], { env, cwd: tmp });
    const seen = [];
    const record = (...args) => {
      const r = plan(...args);
      seen.push(JSON.parse(JSON.stringify([args.join(' '), r.ok, r.ok ? r.value : r.error, r.code ?? 0, r.notes ?? []]), (_key, v) => (typeof v === 'string' ? portable(v) : v)));
    };
    record('init', '--title', 'Game');
    record('add', 'a', '--title', 'First', '--size', 'large', '--status', 'done', '--repo', 'acme/game');
    record('add', 'b', '--title', 'Second', '--depends', 'a', '--accept', 'works');
    record('add', 'c', '--title', 'Third', '--depends', 'b');
    record('add', 'x', '--title', 'Bad', '--depends', 'nowhere');
    record('dep', 'add', 'b', 'missing');
    record('dep', 'add', 'a', 'c');
    record('show', 'b');
    record('list');
    record('list', '--json');
    record('ready');
    record('ready', '--json');
    record('check');
    record('render');
    for (const f of ['plan.md', 'plan.mmd', 'plan.dot']) seen.push([f, fs.readFileSync(path.join(dir, 'render', f), 'utf8')]);
    record('view', '--out', path.join(tmp, 'page.html'));
    seen.push(['page data', /id="plan-data">(.*?)<\/script>/s.exec(fs.readFileSync(path.join(tmp, 'page.html'), 'utf8'))[1]]);
    seen.push(['plan.json', fs.readFileSync(path.join(dir, 'plan.json'), 'utf8')]);
    const text = `${JSON.stringify(seen, null, 1)}\n`;
    if (process.env.WRITE_GOLDEN) fs.writeFileSync(GOLDEN, text);
    assert.equal(text, fs.readFileSync(GOLDEN, 'utf8').replace(/\r\n/g, '\n'));
  } finally {
    rmTmp(tmp);
  }
});
