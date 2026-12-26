// Map Rust module declarations to their files, keeping logical names separate from physical paths.
import { posix } from 'node:path';
import { repositoryPath } from './repository-path.mjs';

const keyOf = ({ path, start }) => JSON.stringify([path, start]);
const locationKey = ({ crate, module }) => JSON.stringify([crate, ...module]);

const moduleName = ({ text }) => /\bmod\s+(?:r#)?([\p{L}_][\p{L}\p{N}_]*)/u.exec(text)?.[1];

/** Find the enclosing inline modules in source order. ast-grep offsets count UTF-8 bytes. */
export const inlineModules = (matches) => {
  const files = Map.groupBy(matches.filter(({ rule }) => rule === 'inline'), ({ path }) => path);
  return ({ path, start }) => (files.get(path) ?? [])
    .filter((outer) => outer.start < start && start < outer.start + Buffer.byteLength(outer.text))
    .toSorted((a, b) => a.start - b.start);
};

export const inlineNames = (modules) => modules.map(moduleName).filter(Boolean);

/** Read a literal path from the attribute matched as the module's preceding sibling. */
const pathLiteral = (text) => {
  const literal = /^#\s*\[\s*path\s*=\s*([\s\S]*?)\s*\]$/.exec(text)?.[1];
  const raw = /^r(#*)"([\s\S]*)"\1$/.exec(literal ?? '');
  if (raw) return raw[2];
  try {
    const value = JSON.parse(literal);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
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
    child: (place, module, name) => byName.has(locationKey({ ...place, module: [...module, name] })),
    declares: (match, target) => fromDeclaration.get(keyOf(match))?.includes(target) ?? false,
  };
};