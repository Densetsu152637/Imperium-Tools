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

The tool wraps [ast-grep](https://github.com/ast-grep/ast-grep) (MIT), which you install yourself: see its [quick start](https://ast-grep.github.io/guide/quick-start.html). It is not bundled and never downloaded. It is taken from `--ast-grep <program>`, else the `IMPERIUM_AST_GREP` environment variable, else `PATH`. On `PATH`, empty and relative entries and anything inside the searched or the current folder are skipped, so an install below the current folder has to be named; a named one is a path, not a bare name. It is always started by its absolute path (`tools/find-program.mjs`). Tested with 0.51.4; another version gives a note.

## Commands

`node code-find.mjs --help` lists the commands and options. Notes on the answers:

- `callers` shows the definitions, then one line per file, kind of use (`call`, `method-call`, `ref`, `import`) and enclosing function.
- `impls` lists direct implementations. Go has no `implements`, so a type counts when it declares every method of the interface by name, in one package folder.
- `importers` takes a name, or a file or folder under the root. Path aliases, package names and computed imports are not resolved.
- `def` lists a Rust `mod name;` only when nothing else defines the name.

## Output and exit codes

Text output is `path:line` and a signature of at most 160 characters, 60 results at a time; a cut answer ends with `SHORTENED` and the next `--offset`. `--json` gives the same facts as `imperium-code-find/1`: fields may be added, and removing or changing one needs `/2`. Exit codes: 0 answered, 1 nothing found, 2 wrong use, 3 time limit reached (partial), 4 ast-grep missing or unusable.

## What it does and does not touch

It only reads. ast-grep is started without a shell, with the tool's own empty project file (so a repository's `sgconfig.yml` is not used), with custom language libraries ignored and without rewrite options. Paths must lie inside the root and links are not followed. Hidden files are searched. Ignore files are respected as ast-grep reads them: `.gitignore` applies inside a Git repository, `.ignore` everywhere.

## Limits

Every answer is `heuristic`. Names are matched, not types, so unrelated things with one name are listed together, and dynamic calls, reflection, macro output and generated code are not seen. Source files in other languages are counted and named. There is no index and no text search: use `grep` for text.

## Tests

`tests/code-find/` runs the fixture questions from recorded ast-grep output everywhere, and again live where ast-grep is found (`IMPERIUM_AST_GREP` or `PATH`). After changing a rule or a fixture, record again with `node tests/code-find/record.mjs`.
