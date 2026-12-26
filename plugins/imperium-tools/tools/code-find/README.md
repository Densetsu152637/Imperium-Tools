# Code search (`code-find.mjs`)

Answers structural questions about a repository in a few lines: where a name is defined, who calls it, which types implement it, what a file declares and who imports it. Rust, TypeScript, JavaScript, Python and Go.

```console
$ node code-find.mjs callers Check --root tests/code-find/fixtures/go
callers Check | heuristic | 3 results
store/store.go:17 [def] func Check(key string) bool { return key != "" }
app/app.go:10 method-call in Run
store/store.go:10 call in Save
```

## Requirement: ast-grep

The tool wraps [ast-grep](https://github.com/ast-grep/ast-grep) (MIT), which you install yourself: see its [quick start](https://ast-grep.github.io/guide/quick-start.html). It is not bundled and never downloaded. It is taken from `--ast-grep <program>`, else the `IMPERIUM_AST_GREP` environment variable, else `PATH`. Only the absolute entries of `PATH` are searched: empty and relative ones, `.` among them, are skipped, so a program in the current folder is not taken unless `PATH` names that folder. An absolute entry inside the searched repository (an npm script's `node_modules/.bin`, a project's virtual environment) is searched like any other, so run the tool only where you trust `PATH`. A named program is a path, not a bare name. It is always started by its absolute path (`tools/find-program.mjs`). Tested with 0.51.4; another version gives a note.

## Commands

`node code-find.mjs --help` lists the commands and options. Notes on the answers:

- `callers` shows the definitions, then one line per file, kind of use (`call`, `method-call`, `ref`, `import`) and enclosing function.
- `impls` lists direct implementations. Go has no `implements`, so a type counts when it declares every method of the interface by name, in one package folder.
- `importers` takes a name, or a file or folder under the root. For a file it resolves the import: a Rust `crate`, `self` or `super` path counts only inside the file's own crate, another crate uses its library target name or the alias of a renamed, repository-local path dependency and reaches modules through `pub mod`. A declared local dependency takes precedence over a library name inferred from another package. Rust module declarations follow literal `#[path]` attributes to source files within the repository. With `--in`, code-find returns importers from the selected scope and may read related Rust module declarations, including declarations in local Cargo dependencies named by the imports. An absolute Python module means the nearest one above the importer. Script path aliases, re-exports and computed imports are outside this search.
- `def` also lists enum variants, struct and record fields, class fields and object-literal keys; fields assigned on `self` in Python and string keys are left out.
- Rust macro bodies are not parsed: a use there is a `call` when `(` follows, a definition after `fn`, `struct` and the like, else `ref (macro)`.
- `def` lists a Rust `mod name;` only when nothing else defines the name, and then names what that module declares.

## Output and exit codes

Text output is `path:line` and a signature of at most 160 characters, 60 results at a time; a cut answer ends with `SHORTENED` and the next `--offset`. `--json` gives the same facts as `imperium-code-find/1`: fields may be added, and removing or changing one needs `/2`. When ast-grep reports an `ERROR` node, the answer names the affected file and keeps the matches it could find. Ast-grep 0.51.4 also recovers by inserting missing tokens, which its scan output does not report. Exit codes: 0 answered, 1 nothing found, 2 wrong use, 3 partial answer (detected syntax error, time limit reached, or ast-grep failed after some output), 4 ast-grep missing or unusable.

## What it does and does not touch

It only reads. ast-grep is started without a shell, with the tool's own empty project file (so a repository's `sgconfig.yml` is not used), with custom language libraries ignored and without rewrite options. Paths must lie inside the root and links are not followed. In reported paths, `/` separates directories and literal POSIX backslashes remain part of their filenames. Hidden files are searched. Ignore files are respected as ast-grep reads them: `.gitignore` applies inside a Git repository, `.ignore` everywhere.

## Limits

Every answer is `heuristic`. Names are matched, not types, so unrelated things with one name are listed together, and dynamic calls, reflection, macro output and generated code are not seen. Source files in other languages are counted and named. There is no index and no text search: use `grep` for text.

## Tests

`tests/code-find/` runs the fixture questions from recorded ast-grep output everywhere, and again live where ast-grep is found (`IMPERIUM_AST_GREP` or `PATH`). The hosted runs fetch the tested release first (`.github/fetch-ast-grep.mjs`) and fail without it. After changing a rule or a fixture, record again with `node tests/code-find/record.mjs`.
