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
coherent batch. The text form lists the verified paths. Inspect the changes and
confirm that local main is still at the reported parent. Commit just those paths
with your repository's ordinary Git command and hooks. For a new path, make it
eligible for a path-limited commit with intent-to-add for that path only. The next
authorized save accepts the prior batch as committed when the new local main is
its direct child and has exactly the recorded paths and blob IDs.

The plan tool preserves unrelated staged, unstaged and untracked work. Before
making another batch edit, resolve any staged graph changes, graph changes outside
the recorded batch, or a pending Git operation. Keep the writer slot held until
the exact commit and the remaining Git status have been reviewed.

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
scratch folder to a safe location before retrying. Unreadable journals and moved
parents require manual inspection. Keep their records and copies until the coordinator can establish the
working tree's ownership.
