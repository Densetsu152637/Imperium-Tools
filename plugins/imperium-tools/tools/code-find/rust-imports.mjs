// Which Rust `use` declarations refer to a file. A module has its own path inside one crate, so the same file name in
// another crate is a different module.
import { posix } from 'node:path';
import { cargoNames, dependencyImportName, localDependencies } from './cargo-dependencies.mjs';
import { readRepositoryFile, repositoryPath } from './repository-path.mjs';
import { rustIdentifier, rustModulePaths } from './rust-module-paths.mjs';

const TOPS = ['src', 'tests', 'examples', 'benches'];
const read = (root, path) => readRepositoryFile(root, '.', path) ?? '';

/** The folder of the package a file belongs to: the nearest with Cargo.toml, else the one above its source folder. */
const packageOf = (root, path) => {
  for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
    if (repositoryPath(root, folder, 'Cargo.toml') !== null) return folder;
    if (folder === '.') break;
  }
  const parts = path.split('/');
  const top = parts.findLastIndex((part) => TOPS.includes(part));
  return top > 0 ? parts.slice(0, top).join('/') : '.';
};

/** `{ pkg, crate, base, module }`: the crate a file (or folder) is compiled into and its module path there. */
const placeOf = (root, path, isFolder = false) => {
  const pkg = packageOf(root, path);
  const parts = posix.relative(pkg, path).split('/');
  const top = TOPS.includes(parts[0]) ? parts.shift() : '.';
  let base = posix.join(pkg, top);
  let crate = `${pkg}|${top}`;
  if (!isFolder) parts.push(parts.pop().replace(/\.rs$/, ''));
  if (top === 'src' && parts[0] === 'bin' && parts.length > 1) {
    const name = parts[1];
    crate = `${pkg}|bin/${name}`;
    base = posix.join(base, 'bin', name);
    parts.splice(0, 2);
  } else if (top === 'src' && parts.length === 1 && parts[0] === 'main' && repositoryPath(root, pkg, 'src/lib.rs') !== null) {
    crate = `${pkg}|main`;
    parts.length = 0;
  } else if (top !== 'src' && top !== '.' && parts.length === 1) parts.length = 0;
  if (parts.at(-1) === 'mod' || (parts.length === 1 && ['lib', 'main'].includes(parts[0]))) parts.pop();
  return { pkg, crate, base, module: parts };
};

const declaredName = (name) => '(?:r#)?' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}_])';

const sourcesOf = (place, module) => {
  const at = posix.join(place.base, ...module);
  return module.length ? [`${at}.rs`, posix.join(at, 'mod.rs')] : [posix.join(at, 'lib.rs'), posix.join(at, 'main.rs')];
};

/** Whether `module` has a child module `name`: a file, or a `mod` item in one of its own files. */
const hasChild = (root, place, module, name) =>
  sourcesOf(place, [...module, name]).some((path) => repositoryPath(root, '.', path) !== null) ||
  sourcesOf(place, module).some((path) => new RegExp(`\\bmod\\s+${declaredName(name)}`, 'u').test(read(root, path)));

/** Whether every step down to the module is `pub mod`, so that another crate can name it. */
const isPublic = (root, place) =>
  place.module.every((name, depth) =>
    sourcesOf(place, place.module.slice(0, depth)).some((path) => new RegExp(`^\\s*pub\\s+mod\\s+${declaredName(name)}`, 'mu').test(read(root, path))),
  );

const split = (list) => {
  const parts = [''];
  let depth = 0;
  for (const char of list) {
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
};

const expand = (tree, prefix) => {
  const open = tree.indexOf('{');
  if (open < 0) {
    const path = tree.replace(/\s+as\s+(?:r#)?[\p{L}\p{N}_]+$/u, '').split('::').map((part) => rustIdentifier(part.trim()));
    return [[...prefix, ...path.filter((part, index) => part !== '*' && !(part === 'self' && (index > 0 || prefix.length)))]];
  }
  const head = tree.slice(0, open).split('::').map((part) => rustIdentifier(part.trim())).filter((part, index) => part || index === 0);
  if (head.at(-1) === '') head.pop();
  return split(tree.slice(open + 1, tree.lastIndexOf('}'))).flatMap((part) => expand(part, [...prefix, ...head]));
};

/** The paths one `use` declaration names, each as segments; a leading `::` leaves an empty first segment. */
export const usePaths = (text) => {
  const tree = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ' ').replace(/\s+/g, ' ').replace(/^.*?\buse\b/, '').replace(/;\s*$/, '').trim();
  return tree ? expand(tree, []) : [];
};

/** The module a path means when written inside `module` of the importing file's crate, or null for an outside crate. */
const resolve = (from, module, path, libraries, child) => {
  const [first, ...rest] = path;
  if (!first && !rest.length) return null;
  if (first === 'crate') return { own: true, segments: rest };
  if (first === 'self') return { own: true, segments: [...module, ...rest] };
  if (first === 'super') {
    let at = module;
    let left = path;
    while (left[0] === 'super') {
      at = at.slice(0, -1);
      left = left.slice(1);
    }
    return { own: true, segments: [...at, ...left] };
  }
  if (first !== '' && child(from, module, first)) return { own: true, segments: [...module, ...path] };
  return libraries.includes(first === '' ? rest[0] : first) ? { own: false, segments: first === '' ? rest.slice(1) : rest } : null;
};

const dependencyBindings = (root, pkg, crateNames = (folder) => cargoNames(root, folder)) =>
  localDependencies(root, pkg).flatMap((dependency) => {
    const target = crateNames(dependency.folder);
    if (dependency.packageName && dependency.packageName !== target.name) return [];
    return [{ name: dependencyImportName(root, dependency, target), folder: dependency.folder }];
  });

/** Conventional module source files that can supply the context for a scoped search. */
export const rustModuleSeeds = (root, paths, matches) => {
  const sources = paths.flatMap((path) => {
    const place = placeOf(root, path);
    const parents = place.module.map((_, depth) => sourcesOf(place, place.module.slice(0, depth))).flat();
    return [path, ...parents];
  });
  const uses = Map.groupBy(matches.filter(({ rule }) => rule === 'use'), ({ path }) => packageOf(root, path));
  const dependencySources = [...uses].flatMap(([pkg, statements]) => {
    const names = new Set(statements.flatMap(({ text }) => usePaths(text).map(([first, second]) => first || second)));
    return dependencyBindings(root, pkg)
      .filter(({ name }) => names.has(name))
      .map(({ folder }) => posix.join(folder, 'src/lib.rs'));
  });
  return [...new Set([...sources, ...dependencySources]
    .map((path) => repositoryPath(root, '.', path))
    .filter((path) => path !== null))];
};

/** Index module locations once for a set of AST matches. */
export const rustModuleGraph = (root, matches) => {
  const defaults = new Map();
  const defaultPlace = (path) => {
    if (!defaults.has(path)) {
      const place = placeOf(root, path);
      defaults.set(path, { ...place, visible: isPublic(root, place) });
    }
    return defaults.get(path);
  };
  return rustModulePaths(root, matches, defaultPlace);
};

/** Resolve Rust imports and module declarations against a file or folder. */
export const rustUses = (root, target, isFolder, graph) => {
  const targets = isFolder ? [placeOf(root, target, true)] : graph.places(target);
  const child = (place, module, name) =>
    graph.child(place, module, name) || (!place.relocated && hasChild(root, place, module, name));
  const dependencies = new Map();
  const bindings = new Map();
  const names = new Map();
  const crateNames = (pkg) => {
    if (!names.has(pkg)) names.set(pkg, cargoNames(root, pkg));
    return names.get(pkg);
  };
  const libraries = (from, wanted) => {
    if (wanted.crate !== wanted.pkg + '|src' || !(wanted.visible ?? isPublic(root, wanted))) return [];
    const key = JSON.stringify([from.pkg, wanted.pkg]);
    if (!dependencies.has(key)) {
      if (!bindings.has(from.pkg)) bindings.set(from.pkg, dependencyBindings(root, from.pkg, crateNames));
      const declared = bindings.get(from.pkg);
      const local = declared.filter(({ folder }) => folder === wanted.pkg).map(({ name }) => name);
      const { library } = crateNames(wanted.pkg);
      const inferred = library && !declared.some(({ name }) => name === library) ? [library] : [];
      dependencies.set(key, local.length ? local : inferred);
    }
    return dependencies.get(key);
  };

  return ({ path, text, inline, rule, ...site }) => {
    if (rule === 'mod') return !isFolder && graph.declares({ path, ...site }, target);
    const uses = usePaths(text);
    return graph.places(path).some((from) => targets.some((wanted) =>
      uses.some((used) => {
        const at = resolve(from, [...from.module, ...inline], used, libraries(from, wanted), child);
        if (!at || (at.own && from.crate !== wanted.crate)) return false;
        if (!wanted.module.every((segment, index) => at.segments[index] === segment)) return false;
        // Further down is another file's module.
        const depth = wanted.module.length;
        return at.segments.length === depth || !child(wanted, wanted.module, at.segments[depth]);
      }),
    ));
  };
};
