// Which Rust `use` declarations refer to a file. A module has its own path inside one crate, so the same file name in
// another crate is a different module.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const TOPS = ['src', 'tests', 'examples', 'benches'];
const read = (root, path) => {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch {
    return '';
  }
};

/** The folder of the package a file belongs to: the nearest with Cargo.toml, else the one above its source folder. */
const packageOf = (root, path) => {
  for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
    if (existsSync(join(root, folder, 'Cargo.toml'))) return folder;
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
  } else if (top === 'src' && parts.length === 1 && parts[0] === 'main' && existsSync(join(root, pkg, 'src/lib.rs'))) {
    crate = `${pkg}|main`;
    parts.length = 0;
  } else if (top !== 'src' && top !== '.' && parts.length === 1) parts.length = 0;
  if (parts.at(-1) === 'mod' || (parts.length === 1 && ['lib', 'main'].includes(parts[0]))) parts.pop();
  return { pkg, crate, base, module: parts };
};

/** The name other crates use for a package's library. */
const libraryName = (root, pkg) => {
  const manifest = read(root, posix.join(pkg, 'Cargo.toml'));
  const section = (name) => new RegExp(`^\\[${name}\\]([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(manifest)?.[1] ?? '';
  const named = (name) => /^\s*name\s*=\s*"([^"]+)"/m.exec(section(name))?.[1];
  return (named('lib') ?? named('package'))?.replaceAll('-', '_');
};

const sourcesOf = (place, module) => {
  const at = posix.join(place.base, ...module);
  return module.length ? [`${at}.rs`, posix.join(at, 'mod.rs')] : [posix.join(at, 'lib.rs'), posix.join(at, 'main.rs')];
};

/** Whether `module` has a child module `name`: a file, or a `mod` item in one of its own files. */
const hasChild = (root, place, module, name) =>
  sourcesOf(place, [...module, name]).some((path) => existsSync(join(root, path))) ||
  sourcesOf(place, module).some((path) => new RegExp(`\\bmod\\s+${name}\\b`).test(read(root, path)));

/** Whether every step down to the module is `pub mod`, so that another crate can name it. */
const isPublic = (root, place) =>
  place.module.every((name, depth) =>
    sourcesOf(place, place.module.slice(0, depth)).some((path) => new RegExp(`^\\s*pub\\s+mod\\s+${name}\\b`, 'm').test(read(root, path))),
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
    const path = tree.replace(/\s+as\s+[\p{L}\p{N}_]+$/u, '').split('::').map((part) => part.trim());
    return [[...prefix, ...path.filter((part, index) => part !== '*' && !(part === 'self' && (index > 0 || prefix.length)))]];
  }
  const head = tree.slice(0, open).split('::').map((part) => part.trim()).filter((part, index) => part || index === 0);
  if (head.at(-1) === '') head.pop();
  return split(tree.slice(open + 1, tree.lastIndexOf('}'))).flatMap((part) => expand(part, [...prefix, ...head]));
};

/** The paths one `use` declaration names, each as segments; a leading `::` leaves an empty first segment. */
export const usePaths = (text) => {
  const tree = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ' ').replace(/\s+/g, ' ').replace(/^.*?\buse\b/, '').replace(/;\s*$/, '').trim();
  return tree ? expand(tree, []) : [];
};

/** The module a path means when written inside `module` of the importing file's crate, or null for an outside crate. */
const resolve = (root, from, module, path, library) => {
  const [first, ...rest] = path;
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
  if (first !== '' && hasChild(root, from, module, first)) return { own: true, segments: [...module, ...path] };
  return (first === '' ? rest[0] : first) === library ? { own: false, segments: first === '' ? rest.slice(1) : rest } : null;
};

/**
 * A test for one `use` declaration (`{ path, text, inline }`, `inline` the inline modules around it): does it name the
 * module of the file or folder `target`, or something in it? Re-exports under another path are not followed.
 */
export const rustUses = (root, target, isFolder) => {
  const wanted = placeOf(root, target, isFolder);
  const library = wanted.crate === `${wanted.pkg}|src` ? libraryName(root, wanted.pkg) : undefined;
  const visible = library !== undefined && isPublic(root, wanted);
  const depth = wanted.module.length;
  return ({ path, text, inline }) => {
    const from = placeOf(root, path);
    const module = [...from.module, ...inline];
    return usePaths(text).some((used) => {
      const at = resolve(root, from, module, used, library);
      if (!at || (at.own ? from.crate !== wanted.crate : !visible)) return false;
      if (!wanted.module.every((segment, index) => at.segments[index] === segment)) return false;
      // Further down is another file's module.
      return at.segments.length === depth || !hasChild(root, wanted, wanted.module, at.segments[depth]);
    });
  };
};
