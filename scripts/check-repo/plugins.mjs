// Catalogues, manifests, licences and the "nothing runs by itself" rules.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CATALOGUE_KEYS, MANIFEST_KEYS, keyProblems, layoutProblems } from './allowed.mjs';
import { frontMatter, isObject, pluginOf, readJson, readText } from './files.mjs';

const CATALOGUES = [
  { host: 'claude', path: '.claude-plugin/marketplace.json', source: (entry) => entry.source },
  {
    host: 'codex',
    path: '.agents/plugins/marketplace.json',
    source: (entry) => (entry.source?.source === 'local' ? entry.source.path : undefined),
  },
];
const MANIFESTS = { claude: '.claude-plugin/plugin.json', codex: '.codex-plugin/plugin.json' };

export const isInside = (folder, target) => {
  const path = relative(folder, target);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** The repository-relative folder a catalogue source names, or the reason it names none. */
const resolveSource = (root, source) => {
  if (typeof source !== 'string' || !source.startsWith('./')) return { ok: false, error: 'does not start with ./' };
  const target = resolve(root, source);
  if (!isInside(root, target)) return { ok: false, error: 'leaves the repository' };
  if (!existsSync(target) || !statSync(target).isDirectory()) return { ok: false, error: 'does not exist' };
  const real = realpathSync(target);
  if (!isInside(root, real)) return { ok: false, error: 'leaves the repository' };
  // Only plugins/<name> is checked as a plugin, so nothing else may be installed.
  const folder = relative(root, real).split(sep).join('/');
  return /^plugins\/[^/]+$/.test(folder) ? { ok: true, value: folder } : { ok: false, error: 'is not a folder directly under plugins/' };
};

// The first folder is compared without case: Windows and macOS may check Plugins/ out inside plugins/.
const underPlugins = (path) => path.split('/')[0].toLowerCase() === 'plugins';

export const linkProblems = (links) =>
  links.filter(underPlugins).map((path) => `${path}: nothing automatic: a link under plugins/`);

/** Submodules are read from the index alone: Git may leave one absent or as an empty folder on disk. */
export const submoduleProblems = (index) =>
  index
    .filter(({ mode, path }) => mode === '160000' && underPlugins(path))
    .map(({ path }) => `${path}: nothing automatic: a submodule under plugins/`);

/** The Codex catalogue may only offer a plugin; other policy values install it without being asked. */
const policyProblems = (path, entries) =>
  entries
    .filter(({ entry }) => entry.policy?.installation !== 'AVAILABLE' || entry.policy?.authentication !== 'ON_INSTALL')
    .map(({ entry }) => `${path}: nothing automatic: the policy of "${entry.name}" must be AVAILABLE and ON_INSTALL`);

const readCatalogue = (root, { host, path, source }) => {
  const json = readJson(root, path);
  if (!json.ok) return { path, problems: [`${path}: catalogue: ${json.error}`], entries: [] };
  const listed = Array.isArray(json.value.plugins) ? json.value.plugins : [];
  const entries = listed.filter(isObject).map((entry) => ({ entry, folder: resolveSource(root, source(entry)) }));
  const problems = [
    ...(Array.isArray(json.value.plugins) ? [] : [`${path}: catalogue: has no plugins list`]),
    ...(entries.length === listed.length ? [] : [`${path}: catalogue: an entry is not an object`]),
    ...entries
      .filter(({ folder }) => !folder.ok)
      .map(({ entry, folder }) => `${path}: catalogue: source path of "${entry.name}" ${folder.error}`),
    ...keyProblems(path, json.value, CATALOGUE_KEYS[host].top),
    ...entries.flatMap(({ entry }) => keyProblems(path, entry, CATALOGUE_KEYS[host].entry)),
    ...(host === 'codex' ? policyProblems(path, entries) : []),
  ];
  return { path, problems, entries };
};

const listing = ({ entries }) =>
  JSON.stringify(entries.map(({ entry, folder }) => `${entry.name}=${folder.value ?? ''}`).sort());

const pluginFolders = (root) =>
  existsSync(join(root, 'plugins'))
    ? readdirSync(join(root, 'plugins'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `plugins/${entry.name}`)
        .sort()
    : [];

const readManifests = (root, folder) =>
  Object.entries(MANIFESTS).map(([host, name]) => ({ host, path: `${folder}/${name}`, ...readJson(root, `${folder}/${name}`) }));

const manifestProblems = (folder, manifests, catalogues) => {
  const [claude, codex] = manifests;
  const unread = manifests.filter((manifest) => !manifest.ok).map(({ path, error }) => `${path}: manifest: ${error}`);
  const unlisted = catalogues
    .filter(({ entries }) => !entries.some((item) => item.folder.value === folder))
    .map(({ path }) => `${path}: manifest: ${folder} is missing from this catalogue`);
  const fields = unread.length
    ? []
    : ['name', 'version'].flatMap((field) => {
        if (typeof claude.value[field] !== 'string' || typeof codex.value[field] !== 'string') {
          return [`${folder}: manifest: both manifests need a ${field}`];
        }
        return claude.value[field] === codex.value[field] ? [] : [`${folder}: manifest: the two manifests differ in ${field}`];
      });
  return [...unread, ...unlisted, ...fields];
};

// A plugin being brought in: code only, which no host can load. Remove the name when its manifests arrive.
const STAGED = new Set(['plugins/imperium-cas']);

/** Staged, listed in no catalogue, and holding only a licence and tools. Anything else is checked as a plugin. */
const isStaged = (folder, files, catalogues) =>
  STAGED.has(folder) &&
  !catalogues.some(({ entries }) => entries.some((item) => item.folder.value === folder)) &&
  files.every((path) => pluginOf(path) !== folder || path === `${folder}/LICENSE` || path.startsWith(`${folder}/tools/`));

const licenceProblems = (root, folder) => {
  const own = join(root, folder, 'LICENSE');
  const top = join(root, 'LICENSE');
  const same = existsSync(own) && existsSync(top) && readFileSync(own).equals(readFileSync(top));
  return same ? [] : [`${folder}/LICENSE: licence: missing or different from the root LICENSE`];
};

/** A skill, or any other markdown file of a plugin, can declare hooks in its front matter. */
const headerProblems = (root, files) =>
  files
    .filter((path) => pluginOf(path) && path.endsWith('.md'))
    .filter((path) => frontMatter(readText(root, path)).some((line) => /^["']?(hooks|monitors)["']?\s*:/.test(line)))
    .map((path) => `${path}: nothing automatic: hooks or monitors in the front matter`);

const mcpProblems = (manifests) =>
  manifests
    .filter(({ host, value }) => host === 'claude' && value.mcpServers !== undefined && value.defaultEnabled !== false)
    .map(({ path }) => `${path}: MCP off by default: mcpServers without "defaultEnabled": false`);

/** `{ problems, manifests }`; `manifests` lists every plugin manifest that could be read. */
export const checkPlugins = (root, files) => {
  const catalogues = CATALOGUES.map((catalogue) => readCatalogue(root, catalogue));
  const folders = pluginFolders(root);
  const staged = folders.filter((folder) => isStaged(folder, files, catalogues));
  const perFolder = folders.filter((folder) => !staged.includes(folder)).map((folder) => ({ folder, pair: readManifests(root, folder) }));
  const manifests = perFolder.flatMap(({ pair }) => pair).filter((manifest) => manifest.ok);
  const versions = new Set(manifests.map(({ value }) => value.version).filter((version) => typeof version === 'string'));
  const acrossPlugins = perFolder.length > 1 && versions.size > 1 ? ['plugins: manifest: versions differ between plugins'] : [];
  const problems = [
    ...catalogues.flatMap((catalogue) => catalogue.problems),
    ...(listing(catalogues[0]) === listing(catalogues[1]) ? [] : ['catalogue: the two catalogues list different plugins']),
    ...perFolder.flatMap(({ folder, pair }) => [...manifestProblems(folder, pair, catalogues), ...licenceProblems(root, folder)]),
    ...staged.flatMap((folder) => licenceProblems(root, folder)),
    ...acrossPlugins,
    ...layoutProblems(files),
    ...manifests.flatMap(({ host, path, value }) => keyProblems(path, value, MANIFEST_KEYS[host])),
    ...headerProblems(root, files),
    ...mcpProblems(manifests),
  ];
  return { problems, manifests };
};
