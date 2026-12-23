# docs

Find passages in a project's documents in few tokens, and find statements that have gone stale. Plain Node, no dependencies, no server, no model and no index file: every run reads the documents as they are. It reads Markdown (`.md`, `.markdown`, `.mdx`), reStructuredText (`.rst`) and plain text (`.txt`).

```
node tools/docs.mjs outline [<file or folder>]                headings, with path:line and size
node tools/docs.mjs search <words> [--in <file or folder>]    the best sections, not lines
node tools/docs.mjs show <file>#<heading>                     one section (also <file>:<line>)
node tools/docs.mjs check [--report] [--json]                 statements that have gone stale
node tools/docs.mjs sync [--dry-run] [--allow-dirty]          write source values into their copies
```

The script is in the plugin folder. It works on the current folder, or on `--root <folder>`; paths are relative to it and nothing outside it is read. In a Git repository, files that an ignore file excludes are not read; elsewhere `.git` and `node_modules` are skipped. Output is limited (`--limit <n>`), and a cut is always announced. An outline of a folder that is too long leaves out the deepest headings first.

## Search

A section is a heading and the text up to the next heading. Each hit gives the path, the line of the heading, the headings above it, its length and one matching line. A word in the heading counts more than one in the text, and a rare word counts more than a common one. Word endings such as plurals and `-ing` are ignored, and `maxTrays` also matches `trays`. An answer with no hit says what was searched.

`show` takes the heading as its anchor (`#second-example`, `-1` for a repeat) or its title, and prints its subsections too.

## Check

`check` compares; it never guesses which section describes which code. It exits 1 when something is stale, so a CI step can block a merge; `--report` lists the same and exits 0. Exit 2 means the check could not be made: wrong use, bad configuration, a pattern that matches nothing, or missing Git history. With no facts or sets declared, the report says that versions, counts and lists were not compared.

| Rule | Finding |
| ---- | ------- |
| `fact` | a copy of a value differs from its source, or covers only part of a number, range or word |
| `set` | a member of a declared set is named in no document |
| `deleted-path` | a document names a file or folder that Git history shows was deleted or renamed |
| `marker`, `ignore` | a fact marker that is open or unknown; a `docs-ignore` without a reason |

The deleted-path rule needs no configuration. In CI it needs full history (`fetch-depth: 0` in GitHub Actions); with a shallow clone it exits 2 rather than pass.

### Configuration: `docs.config.json`

```json
{
  "schema": "docs/1",
  "docs": ["README.md", "docs/**/*.md"],
  "history": ["docs/reports/**"],
  "facts": {
    "max-trays": {
      "source": { "file": "src/oven.js", "pattern": "MAX_TRAYS = (\\d+)" },
      "copies": [{ "file": "src/help.js", "pattern": "up to (\\d+) trays" }]
    }
  },
  "sets": {
    "settings": {
      "source": { "file": "src/settings.js", "pattern": "def\\(\"([a-z.]+)\"" },
      "rule": "mentioned"
    }
  },
  "ignore": [{ "match": "docs/old-guide.md", "reason": "kept for readers of earlier releases" }]
}
```

- `docs`: the documents to check; without it, every document. `history`: records of the past, which are not checked and do not count as mentions. `CHANGELOG*.md` and `changelog.d/**` are always history.
- A pattern is a JavaScript regular expression with exactly one group, applied line by line. A source is matched without its comments, so a commented-out line is not the value or a set member. A fact's source and each listed copy must match once; a set's source at least once. A pattern that runs for more than 2 seconds is stopped.
- In Markdown, a copy of a fact stands between markers on one line and needs no entry in the configuration:

  ```
  At most <!-- fact:max-trays -->8<!-- /fact --> trays.
  ```

- `*` stays inside one folder name, `**` crosses folders, and a pattern without `/` matches a name in any folder.

### What does not alarm

Only paths that Git history shows were removed are reported, so placeholders and files that never existed stay silent. Also silent: URLs; anything in fenced or indented code blocks or HTML comments; inline code that holds a command rather than one path; a file that an ignore file excludes (made at run time); and a short form of a path that still exists, unless it is written as a link.

A document that describes the layout of the project of its reader (a skill, a guide to installing something) marks that with a reason:

```
<!-- docs-reader-paths: the layout of the project that installs this -->
```

Under a heading it covers that section and its subsections; before the first heading, the whole file. It silences only paths written as text. A link, and a path written from the document itself (`./`, `../`), name this project's file and still alarm. Files under a `templates/` folder are treated the same way without a marker, because they are copied into the reader's project.

Two more ways silence a real match, both with a reason:

- in the document, on the line or the line above: `<!-- docs-ignore: the story of the old script -->` (reStructuredText: `.. docs-ignore: reason`);
- in the configuration: an `ignore` entry whose `match` is the path, the set member or the fact name.

Ignored findings are counted in the summary. Findings are listed under their file, followed by a count of each kind. A run that takes more than 5 seconds says once, on the error output, what it is checking.

## Sync

`sync` writes source values into marked copies and into listed copies that are in documents, and changes nothing else in them. Copies in code are reported, not written. It never writes prose. `--dry-run` shows the changes first.

It writes only when it can prove the result, and otherwise changes nothing, says why and exits 2:

- every target is tracked by Git, reached by its real path inside the root (no link or junction), writable and valid UTF-8;
- no target has uncommitted changes, unless `--allow-dirty` is given;
- no document copy covers only part of a value (`8` of `8.0` or `8-10`, `1` of `1,000` or `1 000`), and no two copies or markers overlap;
- the check of the new texts passes before anything is written.

The new texts are written beside their targets and then renamed into place. If a rename fails, the message lists the files already written.
