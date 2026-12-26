# Local commits for the primary roadmap

An authorized edit of the registered primary roadmap makes one local commit on
`main` while holding the roadmap writer lock. This includes a claim holder's
`update` and `claim end` when they change a graph file. An edit that changes
no graph file does not create a commit. The older detached live mode still writes
its files without committing.

The commit contains the changed `plan.json` and node files selected by that
command. Staged, unstaged and untracked work elsewhere in the checkout and
ignored history files stay out of the commit. Finish any pending Git operation
and resolve any staged or unstaged changes to the graph before making an edit.
The command uses your configured Git identity, signing and hooks and keeps
`main` local.

If Git refuses the commit and the parent, index and graph still match the
attempt, the command restores the original graph bytes. You can retry the
same edit after resolving the Git error. Git's configured hooks can inspect
and change the commit they receive. The command checks the committed parent,
paths and graph bytes before it reports success. It also stops when it detects
a concurrent change to the graph or local `main`.

If the outcome needs inspection, the command gives the path to
`imperium-plan-primary-commit.json` in Git's directory. This file records the
expected parent and the before and after blob IDs for each file in the edit.
A later graph write stops while the file exists. Compare the current tip and
its parent, the named paths in the commit, the index and the worktree with the
record. Reconcile any changes first, preserving work from outside the attempt.
Remove the marker only after deciding which work has already landed and which
work makes sense to retry. A pending `.plan.txn.json` in the roadmap
directory also needs inspection with `plan repair` before another write.
