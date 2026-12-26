// Map Rust module declarations to their files, keeping logical names separate from physical paths.
import { posix } from 'node:path';
import { repositoryPath } from './repository-path.mjs';

const keyOf = ({ path, start }) => JSON.stringify([path, start]);
const locationKey = ({ crate, module }) => JSON.stringify([crate, ...module]);

/** Normalize declarations and use-tree segments to their Rust identifier spelling. */
export const rustIdentifier = (text) => text.replace(/^r#/, '');

const moduleName = ({ text }) => {
  const name = /\bmod\s+((?:r#)?[\p{L}_][\p{L}\p{N}_]*)/u.exec(text)?.[1];
  return name && rustIdentifier(name);
};

/** Find the enclosing inline modules in source order. ast-grep offsets count UTF-8 bytes. */
export const inlineModules = (matches) => {
  const files = Map.groupBy(matches.filter(({ rule }) => rule === 'inline'), ({ path }) => path);
  return ({ path, start }) => (files.get(path) ?? [])
    .filter((outer) => outer.start < start && start < outer.start + Buffer.byteLength(outer.text))
    .toSorted((a, b) => a.start - b.start);
};

export const inlineNames = (modules) => modules.map(moduleName).filter(Boolean);

const SIMPLE_ESCAPES = new Map([['0', '\0'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['"', '"'], ["'", "'"], ['\\', '\\']]);

const decodeCooked = (literal) => {
  const quoted = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(literal);
  if (!quoted) return null;
  let valid = true;
  const decoded = quoted[1].replace(/\\(?:(\r?\n[ \t\r\n]*)|x([0-7][0-9a-fA-F])|u\{([0-9a-fA-F][0-9a-fA-F_]*)\}|([\s\S]))/g,
    (_, continuation, byte, unicode, character) => {
      if (continuation) return '';
      if (byte) return String.fromCharCode(Number.parseInt(byte, 16));
      const simple = SIMPLE_ESCAPES.get(character);
      if (simple !== undefined) return simple;
      if (unicode) {
        const digits = unicode.replaceAll('_', '');
        const number = Number.parseInt(digits, 16);
        if (digits.length <= 6 && number <= 0x10ffff && (number < 0xd800 || number > 0xdfff)) return String.fromCodePoint(number);
      }
      valid = false;
      return '';
    },
  );
  return valid ? decoded : null;
};

/** Read a Rust path string from the module's preceding attribute. */
const pathLiteral = (text) => {
  const literal = /^#\s*\[\s*path\s*=\s*([\s\S]*?)\s*\]$/.exec(text)?.[1] ?? '';
  const raw = /^r(#*)"([\s\S]*)"\1$/.exec(literal);
  return raw ? raw[2] : decodeCooked(literal);
};

const declaredPublicly = ({ text }) => /^pub\s+mod\b/.test(text);

const attributedPath = (root, directory, attribute, isDirectory) => {
  const path = pathLiteral(attribute);
  return path === null ? null : repositoryPath(root, directory, path, isDirectory);
};

const inlineDirectory = (root, around, current, attributes) => around.reduce(({ plain, normal }, outer) => {
  const attribute = attributes.get(keyOf(outer));
  const next = plain === null ? null : attribute !== undefined
    ? attributedPath(root, plain, attribute, true)
    : posix.join(normal, moduleName(outer));
  return { plain: next, normal: next };
}, current);

const childPath = (root, match, parent, around, attributes) => {
  const name = moduleName(match);
  const attribute = attributes.get(keyOf(match));
  const { plain, normal } = inlineDirectory(root, around, parent, attributes);
  if (plain === null) return null;
  if (attribute !== undefined) return attributedPath(root, plain, attribute, false);
  return [posix.join(normal, name + '.rs'), posix.join(normal, name, 'mod.rs')]
    .map((path) => repositoryPath(root, '.', path))
    .find((path) => path !== null) ?? null;
};

const moduleDirectory = (path, place, overridden) => {
  const plain = posix.dirname(path);
  const same = overridden || place.module.length === 0 || posix.basename(path) === 'mod.rs';
  return { plain, normal: same ? plain : path.replace(/\.rs$/i, '') };
};

const add = (index, key, value) => index.set(key, [...(index.get(key) ?? []), value]);

/** Index module paths and declaration destinations, including sources brought in by a path attribute. */
export const rustModulePaths = (root, matches, defaultPlace) => {
  const around = inlineModules(matches);
  const attributes = new Map(matches.filter(({ rule }) => rule === 'pathmod').map((match) => [keyOf(match), match.secondary]));
  const bySource = Map.groupBy(matches.filter((match) => ['mod', 'inline'].includes(match.rule) && moduleName(match)), ({ path }) => path);
  const byFile = new Map();
  const byName = new Map();
  const fromDeclaration = new Map();

  const walk = (path, place) => {
    const stack = [{ path, place, ancestors: new Set() }];
    while (stack.length) {
      const entry = stack.pop();
      if (entry.ancestors.has(entry.path)) continue;
      const at = entry.place;
      if (byFile.get(entry.path)?.some((other) => locationKey(other) === locationKey(at))) continue;
      add(byFile, entry.path, at);
      const directories = moduleDirectory(entry.path, at, at.pathOverride);
      const ancestors = new Set([...entry.ancestors, entry.path]);
      for (const declaration of bySource.get(entry.path) ?? []) {
        const inline = around(declaration);
        const module = [...at.module, ...inlineNames(inline), moduleName(declaration)];
        const key = keyOf(declaration);
        const child = {
          ...at,
          module,
          visible: at.visible && inline.every(declaredPublicly) && declaredPublicly(declaration),
          relocated: at.relocated || attributes.has(key) || inline.some((outer) => attributes.has(keyOf(outer))),
          pathOverride: attributes.has(key),
        };
        const destination = declaration.rule === 'inline' ? null : childPath(root, declaration, directories, inline, attributes);
        add(byName, locationKey(child), destination);
        if (destination === null) continue;
        add(fromDeclaration, key, destination);
        stack.push({ path: destination, place: child, ancestors });
      }
    }
  };

  const places = (path) => {
    const known = byFile.get(path);
    if (known) return known;
    const inferred = defaultPlace(path);
    return byName.has(locationKey(inferred)) ? [] : [inferred];
  };

  const roots = [...bySource.keys()].map((path) => [path, defaultPlace(path)]);
  for (const [path, place] of roots) {
    if (!place.module.length) walk(path, { ...place, visible: true });
  }
  // Detached source files still use the conventional Rust layout when no declaration supersedes it.
  for (const [path] of roots.toSorted(([a], [b]) => a.length - b.length)) {
    if (!byFile.has(path)) for (const place of places(path)) walk(path, place);
  }

  return {
    places,
    files: [...byFile.keys()],
    child: (place, module, name) => byName.has(locationKey({ ...place, module: [...module, name] })),
    declares: (match, target) => fromDeclaration.get(keyOf(match))?.includes(target) ?? false,
  };
};
