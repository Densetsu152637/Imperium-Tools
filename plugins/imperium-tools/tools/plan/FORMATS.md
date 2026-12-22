# Frozen formats

Two copies of the plan tool may work on one plan folder at the same time, for example a plugin and a pinned copy of an earlier release. These formats keep them from writing over each other. `tests/plan/formats.test.mjs` holds them and `tests/plan/previous-release.test.mjs` runs the previous release beside the current tool.

## Plan lock

A change to the lock would let two copies write at once. It needs its own plan and an owner decision; a schema version bump does not cover it.

- **Name:** `.plan.lock` in the plan folder. Every command that **writes** a plan holds it. A command that only reads may hold it, or may read without it: one plan file as it is, or several if it proves that no plan file changed and no lock existed from start to end.
- **Creation:** exclusive (`wx`). An existing lock means busy.
- **Content:** one line, `<process id>-<random lower-case letters and digits>`, ended by LF. Only the holder whose line is still there removes it.
- **Recovery:** a lock is removed only when its modification time is more than 30 seconds old **and** its process no longer runs. A lock with no readable owner is removed once it is that old. A live owner keeps it for any length of time.
- **Recovery guard:** `.plan.lock.reap`, created exclusively, held while a lock is checked and removed. An orphaned guard is never removed to take it over. The next contender creates `.plan.lock.reap.<n>`, where `<n>` is the first 16 hexadecimal digits of SHA-256 over the orphan's file name, a newline, its modification time in milliseconds, a newline and its content.

## Transaction file

`.plan.txn.json` in the plan folder describes a change of two or more plan files, deletes included, that is under way or was interrupted. It is frozen like the lock, as version 1. The holder of the plan lock writes, repairs and removes it.

- **Content:** `{ "format": 1, "files": [{ "path", "temp", "before", "after" }] }`, two-space indent, LF. `path` and `temp` are relative to the plan folder, with `/`. `before` and `after` are SHA-256 over the file's bytes, in lower-case hexadecimal. `before` is `null` for a new file. `after` and `temp` are `null` for a delete. Only `plan.json` and `nodes/<name>.json` may appear as `path`, and `temp` is `<path>.<process id>.<number>.tmp`.
- **Order of a change:** write all temporary files; put `.plan.txn.json` in place by rename; do the renames and deletes in the order of the list; remove `.plan.txn.json`.
- **Repair:** compare every file with its two hashes. All as before: remove the temporary files (undo). All as after: only clean up. Each as before or after, and the temporary file of every remaining write there with the right hash: finish. Anything else, another `format` or unreadable content: change nothing and stop with exit code 8, because somebody may have edited a file since.
- A tool that does not know the format refuses every command while the file exists. Release 0.1.0 does. Copies from before 0.1.0 ignore the file, which is why the hashes are compared.

## Plan files

- `plan.json` and `nodes/<id-slug>.json`: UTF-8 JSON with sorted keys, two-space indent, LF and a final newline. The schema version is `schema` in `plan.json`, now `1`.
- **Reading:** a tool with plan schema N reads N and N-1. Only schema 1 exists, so the code for this comes with the first bump.
- **Writing:** editing an N-1 plan keeps it at N-1. A command that needs a new field says to run `plan.mjs migrate`.
- **Migration:** only the explicit `migrate` command, with `--dry-run`, run once every copy that uses the plan can read N. The command comes with the first bump.
- A tool refuses a newer plan with a message and changes nothing.

## Claim store

Reserved; no release creates it yet. It will be one SQLite file per plan, `~/.imperium-tools/plan-state/<key>.sqlite`, with `IMPERIUM_PLAN_STATE_DIR` to move the folder and `imperium-plan-next/1` as the protocol name. The change that adds it records its tables and `user_version` here, and they are then frozen like the lock.
