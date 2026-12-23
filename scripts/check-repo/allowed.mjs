// What a plugin may contain and declare. Anything not listed is refused, so that a host feature which loads by
// itself (hooks, agents, commands, monitors, language servers) cannot arrive unnoticed. Extend deliberately.
import { isObject, pluginOf } from './files.mjs';

const PLUGIN_FOLDERS = new Set(['.claude-plugin', '.codex-plugin', 'skills', 'tools']);
const PLUGIN_FILES = new Set(['LICENSE', 'README.md']);
const HOST_FOLDERS = new Set(['.claude-plugin', '.codex-plugin']);

// A nested object lists the keys allowed below that key; `null` allows the value as it is.
const SHARED = { name: null, version: null, description: null };
/** The two exceptions, both in the calculator's plugin: one skill an agent may start, and one hook file. */
export const AGENT_SKILL = 'plugins/imperium-cas/skills/cas/SKILL.md';
export const HOOK_FILE = 'plugins/imperium-cas/hooks/hooks.json';

export const MANIFEST_KEYS = {
  claude: {
    ...SHARED,
    displayName: null,
    author: { name: null },
    homepage: null,
    repository: null,
    license: null,
    keywords: null,
    defaultEnabled: null,
    mcpServers: null, // only with "defaultEnabled": false
  },
  codex: { ...SHARED, skills: null },
};
export const CATALOGUE_KEYS = {
  claude: {
    top: { name: null, owner: { name: null }, description: null, plugins: null },
    entry: { name: null, source: null, description: null },
  },
  codex: {
    top: { name: null, interface: { displayName: null }, plugins: null },
    entry: {
      name: null,
      source: { source: null, path: null },
      policy: { installation: null, authentication: null },
      category: null,
    },
  },
};

/** The dotted names of the keys of `value` that `allowed` does not list. */
export const unlistedKeys = (value, allowed) =>
  Object.entries(value).flatMap(([key, inner]) => {
    if (!Object.hasOwn(allowed, key)) return [key];
    return allowed[key] && isObject(inner) ? unlistedKeys(inner, allowed[key]).map((name) => `${key}.${name}`) : [];
  });

export const keyProblems = (path, value, allowed) =>
  unlistedKeys(value, allowed).map((key) => `${path}: nothing automatic: key "${key}" is not on the allowed list`);

const isAllowed = (parts) => {
  if (parts.length === 1) return PLUGIN_FILES.has(parts[0]);
  if (HOST_FOLDERS.has(parts[0])) return parts.length === 2 && parts[1] === 'plugin.json';
  return PLUGIN_FOLDERS.has(parts[0]);
};

export const layoutProblems = (files) =>
  files
    .filter((path) => pluginOf(path) && path !== HOOK_FILE && !isAllowed(path.slice(pluginOf(path).length + 1).split('/')))
    .map((path) => `${path}: nothing automatic: not on the allowed list of plugin folders and files`);
