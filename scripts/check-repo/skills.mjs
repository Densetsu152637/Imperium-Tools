// Skills run only when the user calls them, on both hosts; the one exception is named in `allowed.mjs`.
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { AGENT_SKILL } from './allowed.mjs';
import { frontMatter, pluginOf, readText } from './files.mjs';

const CLAUDE_OFF = /^disable-model-invocation:\s*true\s*(#.*)?$/;
const CODEX_OFF = /^\s+allow_implicit_invocation:\s*false\s*(#.*)?$/;

/** The indented lines under the top-level `policy:` key. */
const policyLines = (text) => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^policy:\s*(#.*)?$/.test(line));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^[^\s#]/.test(line));
  return end < 0 ? rest : rest.slice(0, end);
};

/** Windows and macOS hosts would read `skill.md` as a skill, so only the exact name is accepted. */
export const checkSkills = (root, files) =>
  files
    .filter((path) => pluginOf(path) && posix.basename(path).toLowerCase() === 'skill.md')
    .flatMap((path) => {
      if (path === AGENT_SKILL) return [];
      if (posix.basename(path) !== 'SKILL.md') return [`${path}: skills run only when called: the file must be named SKILL.md`];
      const openai = `${posix.dirname(path)}/agents/openai.yaml`;
      const claude = frontMatter(readText(root, path)).some((line) => CLAUDE_OFF.test(line));
      const codex = existsSync(join(root, openai)) && policyLines(readText(root, openai)).some((line) => CODEX_OFF.test(line));
      return [
        ...(claude ? [] : [`${path}: skills run only when called: needs disable-model-invocation: true`]),
        ...(codex ? [] : [`${openai}: skills run only when called: needs policy allow_implicit_invocation: false`]),
      ];
    });
