# Releasing

One version covers the whole repository. Work is merged into `release/<version>`; the train pull request then goes from that branch to `main`. Nothing publishes automatically.

Before the train pull request, every plugin manifest names the version, and `CHANGELOG-<x.y>.md` has a `### <version>` heading with the release's entries. An empty block, or one that still says "(unreleased)", fails the release check.

The maintainer then does these by hand:

1. Get the train pull request green on Ubuntu, Windows and macOS.
2. Have a critic review it.
3. Merge it.
4. Run the **Release check** workflow on `main` with the version. It runs the repository check and the tests, and uploads `SHA256SUMS` for the plugin files and `release-notes.md`. It publishes nothing.
5. Tag the merge commit `v<version>`.
6. Create the GitHub release from the notes.
7. Update the pinned copies in the projects that carry them.

A published tag is never moved or deleted. A fault gets a new version.
