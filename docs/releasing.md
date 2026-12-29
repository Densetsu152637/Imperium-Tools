# Releasing

One version covers the whole repository. Work is merged into `release/<version>`; the train pull request then goes from that branch to `main`. A node pull request into `release/**` runs no hosted CI: the train pull request runs the full tests. Nothing publishes automatically.

Before the train pull request, every plugin manifest names the version, and `CHANGELOG-<x.y>.md` has a `### <version>` heading with the release's entries. An empty block, or one that still says "(unreleased)", fails the release check.

When the merge-train tool pushes a temporary `train/**` branch, hosted CI runs Node tests on Ubuntu and Windows and CAS tests on Ubuntu x64, Ubuntu ARM64 and Windows. The required `gate` check fails if any job fails, is cancelled, is skipped, or is missing. Ordinary feature pushes rely on the pull request to trigger CI.

The owner has paused macOS and phone tests until explicitly re-enabled. To resume macOS testing, restore macos-latest in both .github/ci-scope.mjs and .github/workflows/ci.yml and update the matching matrix assertions in tests/repo/. There are no phone jobs in this repository.

The Windows CAS job has a 60-minute limit. In the [run that timed out](https://github.com/Densetsu152637/Imperium-Tools/actions/runs/51885479563/job/160414542069), pytest took 25m30s and the protection-removal checks took 6m24s. The 35-minute limit expired during the real-call check. The extra time covers the remaining calls and variation in hosted runner speed.

The maintainer then does these by hand:

1. Get the train pull request green on Ubuntu and Windows.
2. Have a critic review it.
3. Merge it.
4. Run the **Release check** workflow on `main` with the version. It runs the repository check and the tests, and uploads `SHA256SUMS` for the plugin files and `release-notes.md`. It publishes nothing.
5. Tag the merge commit `v<version>`.
6. Create the GitHub release from the notes.
7. Update the pinned copies in the projects that carry them.

A published tag is never moved or deleted. A fault gets a new version.

## Dependency updates

After `.github/dependabot.yml` lands on the default branch, check the Dependabot update logs for both weekly scans. Version proposals target `main` and require review and the hosted gate. This configuration does not merge them.

- Review GitHub Actions changes for full commit pins. Review `astral-sh/setup-uv` separately because `tests/repo/workflows.test.mjs` accepts only the approved commit.
- Review the CAS project and its `uv.lock` together. Keep SymPy and mpmath separate from tooling updates. Check the runtime closure and hashes before approving a version change in `tests/cas/lock.test.mjs`. A proposal changing a protected pin will fail CI until the corresponding test is updated after review.

The Node tools have no npm manifest. The Go and Rust manifests are search fixtures. Maintain the ast-grep version and asset hashes in `.github/fetch-ast-grep.mjs` manually. The plan tool names other Imperium repositories as roadmap references. Neither scan updates those references or coordinates releases across repositories.
