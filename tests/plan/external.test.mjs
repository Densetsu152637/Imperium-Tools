// Dependencies on nodes of another repository's plan, with two small repositories: `game` depends on `engine`.
import '../quiet-git.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeTmp, rmTmp, TOOLS } from './helpers.mjs';

const { run } = await import(pathToFileURL(path.join(TOOLS, 'plan.mjs')));
const { waitsText } = await import(pathToFileURL(path.join(TOOLS, 'plan', 'view', 'client', 'list.mjs')));

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Two repositories with a plan each in docs/plan, and no network anywhere. */
function fixture(t) {
  const tmp = makeTmp();
  t.after(() => rmTmp(tmp));
  const env = { IMPERIUM_PLAN_CACHE_DIR: path.join(tmp, 'cache'), IMPERIUM_PLAN_STATE_DIR: path.join(tmp, 'state'), IMPERIUM_PLAN_NOW: '2026-01-02T00:00:00.000Z' };
  const repo = (name) => {
    const root = path.join(tmp, name);
    const dir = path.join(root, 'docs', 'plan');
    fs.mkdirSync(root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
    const call = (args, more = {}) => run([...args, '--plan', dir], { env: { ...env, ...more.env }, cwd: root, github: more.github });
    const ok = (...args) => {
      const r = call(args);
      assert.equal(r.ok, true, `${args.join(' ')}: ${r.error}`);
      return r;
    };
    const commit = () => { git(root, 'add', '-A'); git(root, 'commit', '-q', '--allow-empty', '-m', 'plan'); };
    ok('init', '--title', name);
    return { root, dir, call, ok, commit };
  };
  const engine = repo('engine');
  engine.ok('add', 'render', '--title', 'Renderer <b>|x|', '--size', 'large');
  engine.ok('add', 'audio', '--title', 'Audio', '--size', 'large', '--status', 'done');
  engine.commit();
  const game = repo('game');
  game.ok('add', 'level', '--title', 'Level', '--size', 'large');
  return { tmp, env, engine, game, makeRepo: repo };
}

const DECLARE = ['external', 'add', 'engine', '--repo', 'acme/engine', '--path', 'docs/plan'];
const ready = (p) => p.ok('ready', '--json');
const errors = (p) => JSON.parse(p.call(['check', '--json']).value).findings;

test('declaring: safe names and paths only, and never a name that would capture a local reference', (t) => {
  const { game } = fixture(t);
  for (const [name, args] of [['Engine', []], ['e_1', []], ['engine', ['--path', '../x']], ['engine', ['--path', '/abs']], ['engine', ['--path', 'C:/x']], ['engine', ['--repo', 'a/../b']], ['engine', ['--branch', '-x']]]) {
    assert.equal(game.call(['external', 'add', name, '--repo', 'acme/engine', '--path', 'docs/plan', ...args]).ok, false, `${name} ${args}`);
  }
  const undeclared = game.call(['dep', 'add', 'level', 'engine:audio']);
  assert.match(undeclared.error, /external add engine --repo/);
  assert.match(game.call(['add', 'b', '--title', 'B', '--depends', 'engine:audio']).error, /external add engine/);
  game.ok(...DECLARE);
  assert.match(game.ok('external', 'list').value, /engine {2}acme\/engine {2}docs\/plan {2}main {2}not linked/);
  game.ok('dep', 'add', 'level', 'engine:audio');
  assert.match(game.call(['external', 'remove', 'engine']).error, /level still depends on engine/);
  game.ok('dep', 'rm', 'level', 'engine:audio');
  game.ok('external', 'remove', 'engine');
  assert.equal(JSON.parse(fs.readFileSync(path.join(game.dir, 'plan.json'), 'utf8')).externalPlans, undefined);

  // A dependency written by hand before the name was declared stays local.
  const file = path.join(game.dir, 'nodes', 'level.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), depends: ['engine:old'] }));
  assert.match(game.call(DECLARE).error, /engine:old is already in this plan/);
});

test('ready: unknown without facts, then the rule of a local dependency, offline', (t) => {
  const { game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('add', 'sound', '--title', 'Sound', '--depends', 'engine:audio', '--size', 'large');
  game.ok('add', 'view', '--title', 'View', '--depends', 'engine:render', '--size', 'large');
  const before = ready(game);
  assert.deepEqual(JSON.parse(before.value), ['level']);
  assert.match(before.notes.join('\n'), /unknown, so not ready: sound waits for engine:audio: no facts yet/);
  assert.ok(errors(game).some((f) => f.level === 'warning' && f.code === 'external-unknown'));

  game.ok('external', 'link', 'engine', engine.root);
  const after = ready(game);
  assert.deepEqual(JSON.parse(after.value), ['level', 'sound']);
  assert.doesNotMatch(after.notes.join('\n'), /unknown/);
  assert.equal(git(engine.root, 'status', '--porcelain'), '', 'the other repository is not written');

  // Only what is committed to the counted branch counts.
  engine.ok('set', 'render', 'status', 'done', '--force', '--note', 'x');
  assert.deepEqual(JSON.parse(ready(game).value), ['level', 'sound']);
  engine.commit();
  assert.deepEqual(JSON.parse(ready(game).value), ['level', 'sound', 'view']);
});

test('check: a missing node is an error, an alias is followed, a cycle through both plans is found', (t) => {
  const { game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('dep', 'add', 'level', 'engine:nothing');
  assert.ok(errors(game).some((f) => f.level === 'error' && /no node nothing/.test(f.message)));
  assert.match(ready(game).notes.join('\n'), /has no node nothing/);
  game.ok('dep', 'rm', 'level', 'engine:nothing');

  engine.ok('add', 'mixer', '--title', 'Mixer', '--size', 'large');
  engine.ok('add', 'music', '--title', 'Music', '--size', 'large');
  engine.ok('merge', 'mixer', 'music', '--as', 'mixer');
  engine.commit();
  game.ok('dep', 'add', 'level', 'engine:music');
  assert.ok(errors(game).some((f) => f.code === 'external-alias' && /engine:music is now engine:mixer/.test(f.message)));
  assert.match(game.ok('show', 'level').value, /engine:music is now engine:mixer/);

  engine.ok('external', 'add', 'mygame', '--repo', 'Acme/game', '--path', 'docs/plan');
  engine.ok('dep', 'add', 'mixer', 'mygame:level');
  engine.commit();
  const cycle = errors(game).find((f) => f.code === 'external-cycle');
  assert.match(cycle?.message ?? '', /engine:mixer/);
  assert.match(cycle.message, /level/);
});

test('offline strict, ready, claim and view agree on linked cycles and missing inputs', (t) => {
  const { game, engine, tmp } = fixture(t);
  const revision = (repo) => repo.ok('revision').value;
  game.ok('migrate', '--if-revision', revision(game));
  game.ok(...DECLARE);
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('add', 'build', '--title', 'Build', '--kind', 'task', '--status', 'done', '--depends', 'engine:audio');
  game.ok('set', 'level', '--accept', 'Verify output', '--requires', 'producer:build', '--if-revision', revision(game));
  assert.deepEqual(JSON.parse(ready(game).value), ['level']);

  engine.ok('migrate', '--if-revision', revision(engine));
  engine.ok('external', 'add', 'mygame', '--repo', 'acme/game', '--path', 'docs/plan');
  engine.ok('add', 'bridge', '--title', 'Bridge', '--depends', 'mygame:level');
  engine.ok('set', 'audio', '--accept', 'Use the bridge', '--requires', 'producer:bridge', '--if-revision', revision(engine));
  engine.commit();
  game.ok('add', 'missing', '--title', 'Missing input', '--kind', 'task', '--depends', 'engine:absent');
  game.commit();

  const result = game.ok('check', '--strict', '--json');
  assert.equal(result.code, 1);
  const strict = JSON.parse(result.value);
  const cycle = strict.findings.find((item) => item.code === 'external-cycle' && item.id === 'level' && item.check === 1);
  assert.deepEqual(cycle.path, ['level', 'build', 'engine:audio', 'engine:bridge', 'level']);
  const missing = strict.findings.filter(({ code }) => code === 'external-missing');
  assert.equal(missing.length, 1);
  const rendered = JSON.parse(game.ok('view', '--out', path.join(tmp, 'linked-errors.html'), '--json').value);
  const notice = rendered.notices.join('\n');
  assert.ok(notice.includes(`The plan has ${strict.errors} error(s)`));
  assert.ok(notice.includes(missing[0].message));
  assert.deepEqual(JSON.parse(ready(game).value), []);
  const claim = game.call(['claim', 'take', 'level', '--worktree', game.root]);
  assert.equal(claim.ok, false);
  assert.match(claim.error, /level check 1.*engine:bridge/);
});

test('the same repository and folder on another branch use that branch’s facts before a real return edge', (t) => {
  const { game, engine, env, tmp } = fixture(t);
  game.ok('set', 'level', 'status', 'done', '--force', '--note', 'ready on the release branch');
  game.commit();
  git(game.root, 'branch', 'release/fixture');
  git(game.root, 'tag', 'main');
  game.ok('set', 'level', 'status', 'pending');
  game.ok('migrate', '--if-revision', game.ok('revision').value);
  game.ok(...DECLARE);
  game.ok('external', 'add', 'release', '--repo', 'Acme/Game', '--path', 'docs/plan', '--branch', 'release/fixture');
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('external', 'link', 'release', game.root);
  engine.ok('external', 'add', 'release', '--repo', 'ACME/GAME', '--path', 'docs/plan', '--branch', 'release/fixture');
  engine.ok('dep', 'add', 'audio', 'release:level');
  engine.commit();
  game.ok('add', 'build', '--title', 'Build', '--kind', 'task', '--status', 'done', '--depends', 'engine:audio');
  game.ok('set', 'level', '--accept', 'Verify output', '--requires', 'producer:build');
  game.commit();
  assert.deepEqual(JSON.parse(ready(game).value), ['level']);
  assert.equal(game.ok('check', '--strict', '--json').code, 0);

  const live = path.join(tmp, 'live-game');
  game.ok('live', 'init', '--name', 'test-game', '--dir', live, '--base', 'main');
  const liveReady = () => run(['ready', '--json', '--plan', '@test-game'], { env, cwd: game.root });
  assert.deepEqual(JSON.parse(liveReady().value), ['level']);

  engine.ok('external', 'add', 'main-game', '--repo', 'ACME/GAME', '--path', 'docs/plan', '--branch', 'main');
  engine.ok('dep', 'add', 'audio', 'main-game:level');
  engine.commit();
  const found = errors(game).find((item) => item.code === 'external-cycle' && item.check === 1);
  assert.deepEqual(found.path, ['level', 'build', 'engine:audio', 'level']);
  assert.deepEqual(JSON.parse(ready(game).value), []);
  assert.deepEqual(JSON.parse(liveReady().value), []);
});

test('a third declared plan with a differently cased address closes the offline cycle and appears in view', (t) => {
  const { tmp, game, engine, makeRepo } = fixture(t);
  const library = makeRepo('library');
  library.ok('external', 'add', 'game', '--repo', 'ACME/GAME', '--path', 'docs/plan');
  library.ok('add', 'asset', '--title', 'Asset', '--depends', 'game:level');
  library.commit();
  engine.ok('external', 'add', 'assets', '--repo', 'aCmE/LiBrArY', '--path', 'docs/plan');
  engine.ok('dep', 'add', 'audio', 'assets:asset');
  engine.commit();

  game.ok('migrate', '--if-revision', game.ok('revision').value);
  game.ok(...DECLARE);
  game.ok('external', 'add', 'library', '--repo', 'Acme/Library', '--path', 'docs/plan');
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('external', 'link', 'library', library.root);
  game.ok('add', 'build', '--title', 'Build', '--kind', 'task', '--status', 'done', '--depends', 'engine:render');
  game.ok('set', 'level', '--accept', 'Verify output', '--requires', 'producer:build');
  game.commit();
  engine.ok('dep', 'add', 'render', 'audio');
  engine.commit();

  const cycle = 'level -> build -> engine:render -> engine:audio -> library:asset -> level';
  const strict = game.ok('check', '--strict', '--json');
  assert.equal(strict.code, 1);
  assert.ok(JSON.parse(strict.value).findings.some((item) => item.code === 'external-cycle' && item.check === 1 && item.path.join(' -> ') === cycle));
  assert.deepEqual(JSON.parse(ready(game).value), []);
  const claim = game.call(['claim', 'take', 'level', '--worktree', game.root]);
  assert.match(claim.error, /level check 1.*library:asset/);
  const out = game.ok('view', '--out', path.join(tmp, 'plan.html'), '--json');
  assert.ok(JSON.parse(out.value).notices.some((notice) => notice.includes(cycle)));
});

test('a Markdown import that completes a linked acceptance cycle writes no plan or revision files', (t) => {
  const { tmp, game, engine } = fixture(t);
  game.ok('migrate', '--if-revision', game.ok('revision').value);
  game.ok(...DECLARE);
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('set', 'level', '--accept', 'Verify output', '--requires', 'producer:build');
  engine.ok('external', 'add', 'game', '--repo', 'ACME/GAME', '--path', 'docs/plan');
  engine.ok('dep', 'add', 'audio', 'game:level');
  engine.commit();

  const md = path.join(tmp, 'staged.md');
  fs.writeFileSync(md, ['# Plan', '', '## Stage 1', '', '| ID | Status | Depends on |', '| -- | ------ | ---------- |', '| build | pending | engine:audio |', ''].join('\n'));
  const bytes = () => [fs.readFileSync(path.join(game.dir, 'plan.json')), fs.readFileSync(path.join(game.dir, 'nodes', 'level.json')), fs.readdirSync(path.join(game.dir, 'nodes'))];
  const before = bytes();
  const failed = game.call(['import-md', md]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /cycle.*engine:audio.*nothing was imported/);
  assert.deepEqual(bytes(), before);
});

test('refresh: facts from the linked checkout or gh are stored, used with their age, and nothing else is read', (t) => {
  const { tmp, env, game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('dep', 'add', 'level', 'engine:audio');
  const asked = [];
  const file = (name) => fs.readFileSync(path.join(engine.dir, name), 'utf8');
  const blob = (text) => ({ text, byteSize: Buffer.byteLength(text), isTruncated: false });
  const github = (args) => {
    asked.push(args);
    const data = args.some((a) => a.includes('qualifiedName'))
      ? { ref: { target: { oid: 'a'.repeat(40), committedDate: '2026-01-01T00:00:00Z' } } }
      : { plan: blob(file('plan.json')), nodes: { entries: fs.readdirSync(path.join(engine.dir, 'nodes')).map((name) => ({ name, object: blob(file(`nodes/${name}`)) })) } };
    return { ok: true, value: JSON.stringify({ data: { repository: data } }) };
  };
  assert.equal(game.call(['external', 'refresh'], { github }).code, 0);
  assert.equal(asked.length, 2);
  assert.ok(!asked.flat().some((a) => /render|audio|Renderer/.test(a)), 'no text of the other plan reaches the command line');
  assert.deepEqual(JSON.parse(ready(game).value), ['level']);
  const later = game.call(['ready'], { env: { IMPERIUM_PLAN_NOW: '2026-01-05T00:00:00.000Z' }, github: () => assert.fail('a reading command asked GitHub') });
  assert.match(later.value, /level/);
  assert.match(later.notes.join('\n'), /facts of plan engine are old: read 3 days ago/);

  // Linked: refresh reads the checkout, not GitHub.
  game.ok('external', 'link', 'engine', engine.root);
  assert.equal(game.call(['external', 'refresh', 'engine'], { github: () => assert.fail('gh with a linked checkout') }).code, 0);
  assert.ok(fs.readdirSync(env.IMPERIUM_PLAN_STATE_DIR).some((f) => f.startsWith('external-')));
  assert.ok(!fs.readFileSync(path.join(game.dir, 'plan.json'), 'utf8').includes(path.basename(tmp)), 'no local path is committed');
});

test('what cannot be read strictly is unknown, never ready', (t) => {
  const { game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('dep', 'add', 'level', 'engine:audio');
  game.ok('external', 'link', 'engine', engine.root);
  const file = path.join(engine.dir, 'nodes', 'render.json');
  for (const bad of ['{', `{"id":"render","x":"${'y'.repeat(300 * 1024)}"}`]) {
    fs.writeFileSync(file, bad);
    engine.commit();
    const out = ready(game);
    assert.deepEqual(JSON.parse(out.value), []);
    assert.match(out.notes.join('\n'), /cannot be read|larger than/);
  }
});

test('show, list, render and view name the other plan, the title, the status and the age, escaped', (t) => {
  const { tmp, game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('dep', 'add', 'level', 'engine:render');
  const line = /engine:render "Renderer <b>\|x\|" \(plan engine, pending, facts commit of \d{4}-\d{2}-\d{2}\)/;
  assert.match(game.ok('show', 'level').value, line);
  assert.match(game.ok('list').value, line);
  game.ok('render');
  const md = fs.readFileSync(path.join(game.dir, 'render', 'plan.md'), 'utf8');
  assert.match(md, /\| level \| engine:render \| engine \| Renderer &lt;b&gt;\\\|x\\\| \| pending \| commit of \d{4}-\d{2}-\d{2} \|/);
  game.ok('view', '--out', path.join(tmp, 'page.html'));
  const page = fs.readFileSync(path.join(tmp, 'page.html'), 'utf8');
  assert.ok(!page.includes('<b>'));
  assert.match(page, /Other plans: engine:render .*Renderer \\u003cb\\u003e/);
});

test('import-md accepts a reference, and merge, split and move-to-issue keep it', (t) => {
  const { tmp, game } = fixture(t);
  game.ok(...DECLARE);
  const md = path.join(tmp, 'staged.md');
  fs.writeFileSync(md, ['# Plan', '', '## Stage 1', '', '| ID | Status | Depends on |', '| -- | ------ | ---------- |', '| imported | pending | engine:audio |', ''].join('\n'));
  game.ok('import-md', md);
  game.ok('add', 'other', '--title', 'Other', '--depends', 'engine:render', '--accept', 'one', '--accept', 'two');
  const deps = (id) => JSON.parse(game.ok('show', id, '--json').value).depends;
  assert.deepEqual(deps('imported'), ['engine:audio']);
  const revision = JSON.parse(game.ok('show', 'other', '--json').value).nodeRevision;
  game.ok('split', 'other', '--part', 'other2=2', '--if-node', revision);
  assert.deepEqual(deps('other2'), ['engine:render']);
  game.ok('add', 'third', '--title', 'Third', '--depends', 'engine:audio');
  game.ok('add', 'fourth', '--title', 'Fourth', '--depends', 'engine:render');
  game.ok('merge', 'third', 'fourth', '--as', 'third');
  assert.deepEqual(deps('third'), ['engine:audio', 'engine:render']);
  game.ok('move-to-issue', 'level', 'acme/game#1');
  assert.deepEqual(deps('third'), ['engine:audio', 'engine:render']);
  assert.deepEqual(errors(game).filter((f) => f.level === 'error'), []);
});

test('a link and stored facts answer only for the declaration they were made with', (t) => {
  const { game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('dep', 'add', 'level', 'engine:audio');
  game.ok('external', 'link', 'engine', engine.root);
  assert.equal(game.call(['external', 'refresh']).code, 0);
  assert.deepEqual(JSON.parse(ready(game).value), ['level']);
  game.ok('dep', 'rm', 'level', 'engine:audio');
  game.ok('external', 'remove', 'engine');
  game.ok('external', 'add', 'engine', '--repo', 'acme/other', '--path', 'docs/plan');
  game.ok('dep', 'add', 'level', 'engine:audio');
  const out = ready(game);
  assert.deepEqual(JSON.parse(out.value), []);
  assert.match(out.notes.join('\n'), /level waits for engine:audio: .*another declaration/);
});

test('the origin of a linked checkout is checked on every read; one without a GitHub origin is named as unchecked', (t) => {
  const { game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('dep', 'add', 'level', 'engine:audio');
  game.ok('external', 'link', 'engine', engine.root);
  git(engine.root, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git');
  const moved = ready(game);
  assert.deepEqual(JSON.parse(moved.value), []);
  assert.match(moved.notes.join('\n'), /not from acme\/engine/);

  git(engine.root, 'remote', 'remove', 'origin');
  assert.match(game.ok('external', 'link', 'engine', engine.root).notes.join('\n'), /not checked/);
  const unchecked = ready(game);
  assert.deepEqual(JSON.parse(unchecked.value), ['level']);
  assert.match(unchecked.notes.join('\n'), /plan engine: .*not checked to be acme\/engine/);
});

test('view does not call a declared reference "not in this plan"', (t) => {
  const { tmp, game, engine } = fixture(t);
  game.ok(...DECLARE);
  game.ok('external', 'link', 'engine', engine.root);
  game.ok('dep', 'add', 'level', 'engine:render');
  game.ok('view', '--out', path.join(tmp, 'page.html'));
  const data = JSON.parse(/id="plan-data">(.*?)<\/script>/s.exec(fs.readFileSync(path.join(tmp, 'page.html'), 'utf8'))[1]);
  const level = data.items.find((i) => i.id === 'level');
  assert.match(level.outside['engine:render'].text, /plan engine, pending, facts commit of \d{4}-\d{2}-\d{2}/);
  const ctx = { index: { byId: new Map(data.items.map((i) => [i.id, i])) } };
  assert.equal(waitsText(ctx, level), 'an item in another plan');
});
