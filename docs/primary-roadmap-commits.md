# Primary roadmap checkpoints and local commits

Authorized primary roadmap edits save the changed graph files under the roadmap
writer lock. Consecutive writers can contribute to the same batch. The plan tool
records the exact worktree bytes by fingerprint and the blob IDs Git will stage.
The tool verifies literal bytes or CRLF line endings. A Git transformation that
changes other bytes prevents the edit from being accepted. The Git index,
local main and private history are outside that batch. A claim holder's graph
update records its normal audit line in the ignored `.plan.history.jsonl` file.

## Coordinator commit

Hold the roadmap writer slot for the whole handoff. Run
`plan repair --plan @roadmap --json` and use its parent and files to verify the
coherent batch. The text form lists the verified paths and warns about each one
that has a newer version on main; in the JSON form these are in `replaced`. Inspect the changes.
Commit just those paths
with your repository's ordinary Git command and hooks. For a new path, make it
eligible for a path-limited commit with intent-to-add for that path only. The next
authorized save settles the batch as described below.

The plan tool preserves unrelated staged, unstaged and untracked work. Before
making another batch edit, resolve any staged graph changes, graph changes outside
the recorded batch, or a pending Git operation. Keep the writer slot held until
the exact commit and the remaining Git status have been reviewed.

## When local main moves

Other commits and merges may land before or after the batch is committed. As long
as main still contains the commit the batch was recorded on, the tool compares
only the paths of the batch:

| Batch paths on main | Next save, or `plan repair --as root --keep-current --note "reason"` |
| --- | --- |
| All as in the batch | The batch is committed. Its record is cleared. |
| All as before the batch | The batch still waits. Its record moves to the new main. |
| Anything else, such as a partial commit or an edit by someone else | A save is refused. The coordinator adopts the files. |

A save is also refused when main no longer contains that commit because its
history was rewritten, and when roadmap files were edited by hand outside the
batch. Every such refusal names the command to run.

To adopt, compare the worktree files with main, correct them if needed and run
`plan repair --plan @roadmap --as root --keep-current --note "reason"`. The files
must pass `check`. The command writes no graph file: it records every difference
from main as the new batch, with a line in private history. It names each path
that has a newer version on main, because committing the batch replaces that
version. The batch record and the history line keep these paths, and every
`plan repair` repeats the warning until the batch is committed or the kept file
is the same as main's. Read it before you commit: afterwards the newer version is only in Git
history. Staged roadmap changes and a pending Git
operation still have to be resolved first.

## Interrupted graph write

A pending `.plan.txn.json` blocks further primary writes. Run
`plan repair --plan @roadmap` to see the affected paths, current states and any
available recovery copies. The original is the file captured at its previous path.
The candidate is the new file prepared for installation. A mismatch can be an
intervening edit. Keep a copy of any distinct intervening bytes before deciding
what the graph should contain. When a file is missing, the inspection report can
identify its original or candidate for the coordinator to restore into that empty
path. If `plan.json` itself is missing, first inspect the transaction file in
the registered roadmap directory. Its `scratch` field names the recovery folder.
The position of the `plan.json` entry in `files`, starting at zero, gives the
number in `<number>.before`. Verify that original, restore it to the empty
`plan.json` path, then run the public inspection command.

If a genuine staged graph change is present, decide how to preserve it with
Git before acknowledging the interrupted write.

Once the current graph is coherent, use
`plan repair --plan @roadmap --as root --keep-current --note "reason"`. This validates the
current graph, records the kept paths in the batch and releases the interruption
so the next authorized edit can proceed. The command records the kept graph
revisions in private history before releasing the interruption. If a recovery
entry contains distinct intervening bytes, verify it and move that entry from the
scratch folder to a safe location before retrying.

Inspection also works after local main has moved. It then names both commits and
still lists the recovery copies. Keeping the current graph in that case adopts it
as described above. Recovery copies that differ from the kept files stay in their
`.plan-primary-*` folder, and the command prints their paths. Remove that folder
yourself once nothing in it is needed, and do not commit it.

Unreadable journals and a malformed batch record require manual inspection. The
message gives the path of the batch record. Keep both until the coordinator can
establish the working tree's ownership.
