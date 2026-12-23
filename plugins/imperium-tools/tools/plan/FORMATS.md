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

One SQLite file per plan, `<key>.sqlite` in `~/.imperium-tools/plan-state/`, or in the folder that `IMPERIUM_PLAN_STATE_DIR` names. Every host and every copy of the tool uses it. It is frozen like the lock, as version 1; `tests/plan/fixture/formats/` holds a stored file and stored keys.

- **Key:** the first 32 hexadecimal digits of SHA-256 over three lines joined by LF: `imperium-plan-key/1`, the address, and the path of the plan in its repository with `/` (`.` for the repository itself). The address is `remote.origin.url` without scheme, user, trailing `/` and `.git`; the host, and on github.com the whole path, is in lower case. `git@host:path` is read like `ssh://git@host/path`. Without a remote it is the real path of the shared Git folder. Without Git it is the real path of the plan, and the third line is empty. "Without Git" means that no parent folder holds a `.git`; if one does and Git gives no answer, there is no key.
- **File:** rollback journal, `application_id` 0x494D504E, `user_version` 1. Writes use `BEGIN IMMEDIATE` and wait at most 5 seconds. A tool that finds a newer `user_version` changes nothing and stops with exit code 4.
- **Tables** (all `STRICT`; exact definitions in the stored file):
  - `meta (name, value)`: `protocol` = `imperium-plan-next/1`; `state` = `closed` or `open`; `opened_at`; `reset_note`.
  - `claims`: `seq`, `node`, `state` (`active`, `handed-in`, `released`, `taken-over`), `token_hash` (SHA-256 of the token), `holder`, `host`, `session`, `worktree`, `branch`, `taken_at`, `renewed_at`, `ended_at`, `end_note`, `announced_pr`, `updates`, `risk_level`, `risk_reasons`, `no_builds`, `extra` (JSON; keep keys you do not know). At most one active claim per node and one per worktree.
  - `outcomes`: `seq`, `claim`, `node`, `repo`, `reason`, `conflict_round`, `recorded_at`; one row per claim and repository. No command writes it yet, nor the two `risk_` columns and `no_builds`.
- **Order of locks:** the publish lock, then the plan lock, then the store. Never the other way round.
- A claim that was not renewed for 90 minutes is shown as suspect. That is computed, not stored, and it frees nothing.

## Live plans

- **Registry:** `live.json` in the same folder: `{ "format": 1, "plans": { "<key>": { "name", "worktree", "plan", "base" } } }`. Written by rename under a lock file `.plan.lock` in that folder, which follows the rules of the plan lock.
- **Marker:** `plan-live.json` in the private Git folder of the live worktree: `{ "format": 1, "key", "inside", "name", "worktree", "plan", "base" }`, where `inside` is the plan's path in the repository. A plan with a marker that the registry does not know refuses every write, and so do the copies of the same plan in other worktrees of that repository.
- **Publish lock:** `<key>.publish.lock` beside the claim store, with the content and the recovery of the plan lock. `publish`, `live adopt` and `history --verify` hold it from the first step to the last. The plan lock is never held while the network is used.
- **Batches:** `refs/plan/batches/<name>/<n>` in the plan's repository points at the commit of the newest batch. It is local and never pushed under that name. Only the files that a batch changed against its first parent count as its work. Contents are compared, not commits, so a squash merge counts.
- **Batch memory:** `refs/plan/batch-memory/<name>` points at a blob: `{ "format": 1, "commits": ["<commit of a batch>"], "files": { "nodes/<file>.json": [["<blob ID>", ["notes"], ["notes"]]] } }`. `files` holds every version that `publish` ever began to push, oldest first, with `null` for a deletion. The first list names the fields that the version ever changed on the target branch; `id` stands for the file itself, when it was added or removed. The second list is there only while the version is at the end of the batch branch and has not arrived. It names the fields that its arrival can still change; a list as a value counts as one field. `commits` tells our own batches from commits of others at the end of the batch branch; the last one is the newest batch. The ref moves in one transaction with `HEAD` and the new batch, before the push. A version leaves the list only when root takes it from the target branch. The newest batch always stays, so batches without a memory, or with one that does not end in the newest batch, mean that the memory is lost.
- **Refs of release 0.2.0:** `refs/plan/batch-ends/<name>`, `refs/plan/batch-begun/<name>/<n>` and `refs/plan/batch-unclear/<name>`. The first publish makes the memory from them and from the batches, and deletes them. A plan of 0.2.0 that has only a commit from `--no-push` has none of these refs, so it needs `publish --rebuild-memory` once.
- **Batch commit:** the first parent is the target branch. The second, if there is one, is the earlier end of `plan/<name>-batch`, so a normal push is enough. The `HEAD` of the live worktree is the commit of the target branch that was last taken in.
- **Claim file:** `plan-claim.json` in the private Git folder of the claimed worktree: `{ "format": 1, "key", "plan", "node", "branch", "token" }`. It is the only place that holds the token.
- **History:** `.plan.history.jsonl` in the live plan folder, one JSON object per line, written under the plan lock: `{ "v": 1, "at", "actor", "host", "session", "command", "nodes": [{ "id", "fields", "before", "after" }], "plan" }`. `before` and `after` are node revisions or `null`; `plan` lists changed keys of `plan.json`, and `planAfter` is then the revision of the new file. `publish --discard` adds `note`, the reason that was given. A line that is no JSON was cut off by a killed process. `live init` makes the file, empty, because it also marks the folder: a plan folder that holds it and is not registered refuses every write, even when its `.git` leads nowhere. The repository's `info/exclude` names the file, so it is never committed, and a checkout of the plan does not have it.
