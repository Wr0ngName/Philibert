# Build and Release Process

## Prerequisites

- **Local Node version must match CI.** Both use Node 25 (npm 11). Mismatched
  npm versions silently corrupt `package-lock.json` by dropping optional/peer
  dependencies (e.g. `@emnapi/core`, `@emnapi/runtime`), causing CI builds to
  fail with `EUSAGE` / missing package errors.
- Tags `v*` are **protected** on the GitLab remote. They cannot be deleted via
  CLI (`git push origin :refs/tags/...`), only through the GitLab web UI under
  Settings > Repository > Protected Tags. Get it right before tagging.

## Git Hooks (husky)

The pre-commit hook is the first line of defence and it is easy to forget,
because it is **not** part of a fresh checkout — it is installed by the
`prepare` script when `npm install` runs. If it isn't installed, every guard
below is silently skipped and problems surface in CI instead.

Verify before starting a release:

```bash
git config core.hooksPath        # must print .husky/_
```

If it prints nothing, run `npm install` (or `npx husky`) to reinstall, and
confirm again. Never commit with `--no-verify` during a release.

What the hook checks, and why each exists:

- **Lockfile sync** (`npm ci --dry-run`) whenever `package.json` or
  `package-lock.json` is staged. CI installs with `npm ci`, which refuses an
  out-of-sync lockfile and fails *every* job — see Lockfile Integrity below.
  This guard runs on manifest-only commits, which nothing else covers.
- **Release notes** whenever `package.json` is staged: its version must have
  a section in `RELEASE_NOTES.md` (see Release Notes below). CI refuses a tag
  without one, and a pushed tag cannot be deleted, so this stops the bump
  before there is a tag at all.
- **eslint** on staged `.ts`/`.vue`/`.js` files.
- **typecheck** (`npm run typecheck`).

Watch for the hook's output when you commit (`Verifying package-lock.json is
in sync...`, `Running eslint on staged files...`, `Running typecheck...`). No
output means it did not run — stop and fix that before tagging.

## Version Bump

**Never run `npm install --package-lock-only` or any npm command that
re-resolves the lockfile.** Different npm versions resolve dependencies
differently, which can silently drop packages CI needs.

Instead, edit version strings directly:

1. Edit `package.json`: change the `"version"` field.
2. Edit `package-lock.json`: change both occurrences of the version string
   (line ~3 at the top level, and line ~9 under `packages["""]`).
3. If the lockfile was corrupted, restore it from the last known-good commit
   first: `git checkout <commit> -- package-lock.json`, then edit the version
   strings.

### Dependency upgrades (as opposed to version bumps)

A real dependency change must re-resolve, so the rule above cannot apply
as-written. Run the install, then **diff the resulting lockfile's package set
against the last known-good one** — npm prunes transitive deps of *other*
platforms' optional packages (on linux-x64 it drops `@emnapi/core`,
`@emnapi/runtime` and `encoding`). Rebuild by taking the known-good lockfile
and overlaying only the entries the bump actually changed; do not regenerate
from scratch, which drifts hundreds of packages. Confirm with
`npm ci --ignore-scripts --dry-run` before committing.

## Release Notes

Each release tells its users what it changes, so they can plan the update,
and lists every change it is made of, as open source projects do.

- **What's new** is written by hand in `RELEASE_NOTES.md`, for the release
  being prepared only, under its `## X.Y.Z` heading: a few plain-words
  bullets for the people who use the app, what they will notice rather than
  how it was done, each on one line. Starting the next version means
  replacing the section; earlier notes stay in the file at their tag
  (`git show v0.31.0:RELEASE_NOTES.md`). A release candidate shows the
  section of the version it leads to (`v0.32.0-rc.2` shows `## 0.32.0`), so
  it is written before the first candidate and completed as candidates
  follow. The heading is checked against the version, so a release cannot
  go out with the notes of the one before.
- **The changes** are listed by [git-cliff](https://git-cliff.org)
  (`cliff.toml`), grouped by conventional-commit type (Features, Fixes, …),
  version bumps left out: every commit since the stable release before,
  the candidates between included, for a candidate as for a stable release.
  A candidate before it may never have been released, and those released
  are removed once another is, so a list counted from one would hide the
  rest of the cycle. A link compares the two tags. git-cliff is a
  pinned devDependency, run through `npx` at that version, so the release
  job, which installs nothing, runs the same one.

`scripts/release-notes.mjs` produces both. Where they go:

- the update feeds (`latest.yml`, `latest-linux.yml`) carry what's new as
  electron-updater's `releaseNotes`, which the update banner shows under
  **What's new**, before downloading and before restarting;
- the release page starts with what's new, then the changes, then the
  downloads.

Preview a release's page from the repository's root:

```bash
node scripts/release-notes.mjs page v0.31.0
```

## Release Checklist

All changes must be committed and verified before tagging. The order matters.

**The single rule that cannot be bent: push the tag before `main`.** The tag
push is what creates the pipeline that builds and publishes the release. Push
`main` first and the tag push silently creates nothing — see step 8, and note
that step 7 pulls in the opposite direction and must give way.

0. **Confirm the hooks are installed** — `git config core.hooksPath` must
   print `.husky/_`. See Git Hooks above. Everything below assumes the
   pre-commit guards actually run.
1. **Make all code changes** and commit them.
   **Write what's new** in `RELEASE_NOTES.md` (see Release Notes above) and
   commit it with them: the bump below is refused without it.
2. **Bump version** in `package.json` and `package-lock.json` (direct edit,
   see above). Commit.
3. **Verify the build compiles:**
   ```bash
   npm run typecheck
   ```
4. **Verify the full suite is green** — 0 failed, 0 skipped:
   ```bash
   npm test
   npm run lint       # 0 errors
   ```
5. **Verify lockfile integrity:**
   ```bash
   npm ci --ignore-scripts --dry-run           # must not error
   # the same counts as at the last release tag (13 each at v0.32.6):
   # fewer means npm pruned them, see Version Bump above
   for p in @emnapi/core @emnapi/runtime; do
     echo "$p now=$(grep -c "$p" package-lock.json)" \
       "last=$(git show "$(git describe --tags --abbrev=0)":package-lock.json | grep -c "$p")"
   done
   ```
6. **Validate the CI config** if `.gitlab-ci.yml` changed:
   ```bash
   glab ci lint
   ```
7. **Prove the builds before spending a tag.** Tags are protected and cannot
   be deleted from the CLI, so never discover a build failure on a tag. Push
   to `main` first and run the manual build jobs, which use the same
   templates as the tagged ones:
   ```bash
   glab ci trigger build:linux:manual --branch main
   glab ci trigger build:windows:manual --branch main
   glab ci trigger build:windows:online:manual --branch main
   ```
   Skip only when nothing since the last green tag could affect packaging.
   Note `build:windows` (offline) bundles Node.js and Git Bash and is the
   heaviest job — it fails first when the runner is short on memory, so a
   green `build:windows:online` alone does not clear the release.

   **This step conflicts with step 8 and step 8 wins.** Proving the builds
   wants the release commit on `main`; step 8 requires the tag to be pushed
   before `main`. Both cannot hold for the same commit. Resolve it one of
   these ways, never by pushing `main` first and tagging afterwards:
   - Skip this step when the rule above allows it (the common case for a
     source-only change) and go straight to step 8.
   - Otherwise prove the builds on the commit *before* the version bump, then
     bump, tag, and push the tag first. The bump touches only version
     strings, so the packaging result carries over.
8. **Tag and push — the tag FIRST, before `main`:**
   ```bash
   git tag v<version>
   git push origin v<version>
   git push -o ci.skip origin main
   ```
   `-o ci.skip` on the `main` push: the tag pipeline already verifies this
   exact commit, and a `main` pipeline for it would run at the same time on
   the one shell runner. That happened on v0.25.0-rc.4 (pipeline #8049 next to
   release #8048): the two `verify` jobs overlapped, and a test that takes 2s
   alone took 35s and failed the release. Cancelling the duplicate is not
   enough — its job kept running for over two minutes after the cancel.
   This ordering is not cosmetic and not about CI noise. **Pushing the tag is
   what creates the tag pipeline, and that pipeline is what builds and
   publishes the release.** If `main` already carries the commit, the tag push
   creates no pipeline at all: the tag exists, nothing builds, and no release
   is produced. There is no error — `git push` reports `[new tag]` and the
   release is simply absent.
   This is how v0.19.2-rc.11 was lost. `main` was pushed first (to satisfy
   step 7), the tag was pushed afterwards, and `glab api
   "projects/<id>/pipelines?ref=v0.19.2-rc.11"` returned `[]`. Because tags
   are protected and cannot be deleted from the CLI, the version could not be
   reused — rc.11 was abandoned and rc.12 cut in its place. Pushing the tag
   first on rc.12 created its pipeline immediately.
   After pushing the tag, confirm the pipeline exists before going further:
   ```bash
   glab api "projects/${CI_PROJECT_ID}/pipelines?ref=v<version>"
   ```
   An empty array means no release is coming. Stop and fix it there rather
   than discovering it when the release is missing.
9. **Watch the pipeline to a terminal state** and confirm the release exists:
   ```bash
   glab ci status --branch v<version> --live
   glab release view v<version>
   ```

### If CI fails

Check whether it failed for a *reason in the code* before changing anything.
Jobs on this runner are OOM-killed under memory pressure, which looks like a
mysterious failure but is not one:

- `Killed`, or exit code `137` (SIGKILL), means the OOM killer.
- Read the job log from the top, not the bottom. The `verify` job runs
  `npm ci` before any check, so a kill during the install leaves a log whose
  last lines are `npm warn deprecated ...` then `Killed` — and **no**
  `added N packages` line and no check output at all. That is the install
  dying, not the code. A real failure shows the check's own output
  (`error TS...`, a failing test name, an ESLint rule).
- `before_script` prints `free -h` and the top RSS consumers on the runner —
  read those first. Jobs have been observed failing below ~1Gi available and
  passing above ~1.5Gi.
- **Do not trust the last error in a packaging job.** `build:windows` reports
  the heaviest step, and a kill during it used to surface three steps later as
  something unrelated. In v0.21.0-rc.1 the npm child died building `node-pty`,
  the failure did not propagate, packaging reported success with two of three
  external modules missing, and `electron-builder` then said:

  ```
  ENOENT: no such file or directory, copyfile
    '…/nsis-3.0.4.1/elevate.exe' -> '…/resources/elevate.exe'
  ```

  That reads as an NSIS download fault. It was not — the *destination*
  directory did not exist, because the package was half-built.
  `forge.config.ts` now fails at the point of the incomplete install instead,
  naming the missing modules, so this particular red herring cannot recur. Any
  similar "missing file under `out/`" is a symptom; look at the install above
  it.
- The runner is shared with other projects, and their pipelines are the usual
  cause. `resource_group` only serializes *this* project's jobs; it cannot
  hold off another project's. Read the `docker ps` output `before_script`
  prints, not just the RSS table: in v0.21.0-rc.1's pipeline the memory went
  to eight `amplea-bot_test_e2e_*` containers and a headless Chrome from
  another project's e2e run, which the process list alone did not make
  obvious. In pipeline 7414 the old `typecheck` job was
  killed while an unrelated project started a test backend and a buildx build
  seconds earlier — both visible in the `docker ps` output `before_script`
  prints, as containers "Up 4 seconds". Check that output for container names
  that aren't ours before suspecting the code.

Re-running the job alone often passes. That is contention, not a fix.

## What Happens After Tagging

Pushing a tag matching `v\d+\.\d+\.\d+` (or `v*-rc.*`) triggers the GitLab CI
pipeline (`.gitlab-ci.yml`):

### Test Stage
- `verify` — ESLint, then vue-tsc + tsc, then Vitest, in one `node:25`
  container after a single `npm ci`. All three run even if an earlier one
  fails, so one pipeline reports every problem; the job fails if any of them
  failed. None of them is allowed to fail. On a tag it also checks that
  `RELEASE_NOTES.md` has the release's notes, so a tag without them fails in
  minutes rather than at the release step.

  It is one job because `npm ci` is the memory peak on this runner and
  running it three times tripled the chance of being OOM-killed — see *If CI
  fails* above.

### Build Stage (parallel)
- `build:linux` — DEB + RPM packages via `electron-forge make` in a `node:25`
  container with `build-essential`, `python3`, `dpkg`, `fakeroot`, `rpm`
- `build:windows` — NSIS offline installer (bundles Node.js + Git) via
  the `WINE_BUILDER_IMAGE` image (a dated `electronuserland/builder`
  wine-mono release, pinned) with Node 25 installed at runtime
- `build:windows:online` — NSIS online installer (downloads Node.js + Git
  during install, smaller download)

### Release Stage (sequential)
1. `publish:packages` — uploads all artifacts to the GitLab Package Registry
   at `${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/releases/<version>/`.
   Generates `latest.yml` (SHA-512 hash + metadata) for electron-updater,
   with what's new from `RELEASE_NOTES.md` as its `releaseNotes`.
2. `create:release` — creates a GitLab Release: what's new, the changes
   since the release before by git-cliff (it clones the whole history,
   `GIT_DEPTH: 0`, to find them), then download links for all platforms and
   variants.

### Cleanup Stage
- `cleanup:old` — runs `scripts/cleanup-old-releases.sh` inside an alpine
  container with `curl` + `jq`. Policy depends on which tag triggered the
  pipeline (`CI_COMMIT_TAG`):
  - **RC pipeline** (`vX.Y.Z-rc.N`): keeps **only the just-shipped RC**
    and deletes every other RC. Stable releases and stable packages are
    not touched.
  - **Stable pipeline** (`vX.Y.Z`): deletes **every RC** (across all
    versions), then keeps the **last `KEEP_LAST_N` stable releases**
    (1: only the newest stable — auto-update needs nothing older, and each
    version holds ~2.3 GB of installers).
  - Anything else (manual run, unexpected tag): no-op.

  Both branches apply the same shape to the Releases API and the Package
  Registry. Marked `allow_failure: true` so a transient API issue won't
  fail the release pipeline.

### Auto-Updates
- `src/main/services/UpdateService.ts` queries the **Releases API**
  (`/api/v4/projects/.../releases`) to find the latest tag for the user's
  update channel, then points electron-updater at the Package Registry
  (`/api/v4/projects/.../packages/generic/releases/<version>/latest.yml`)
  to download the installer.
- Auto-updates always download the offline (full) installer.
- RC releases (`v*-rc.*`) only reach users whose update channel is set to "rc".
- Because the auto-updater reads from the Releases API and Package Registry
  (not job artifacts), the `cleanup:old` job can safely prune both — as long
  as at least one release survives, users can still update.

## Manual Builds

On the `main` branch (without a tag), Linux and Windows builds can be triggered
manually from the GitLab CI/CD Pipelines page. These do not produce release
artifacts.

## Troubleshooting

### CI fails with "Missing: @emnapi/core" or similar lockfile errors
The lockfile was corrupted by running `npm install` with a different npm
version. Fix: restore from the last known-good commit and edit version strings
directly (see Version Bump above).

### Cannot delete a tag
Tags are protected. Delete via GitLab web UI: Settings > Repository >
Protected Tags, or Tags page > delete button.

### Build fails in the Windows builder image
This container doesn't include Node.js by default. The CI script installs it
via `nodesource` at runtime. If the Node version changes, update the
`NODE_VERSION` variable in `.gitlab-ci.yml`.

The image is pinned (`WINE_BUILDER_IMAGE` in `.gitlab-ci.yml`) because the
bare `wine-mono` tag follows the newest release, so a runner that has lost
its cached copy would build with a different image than the last release
did. Adopt a new release by changing the pin.

### A package job passes, or fails with "packaging produced nothing"
Forge exits 0 when its packaging process is killed. Its CLI runs each
command (`package`, `make`) as a child process through commander 11, which
turns a death by signal into exit code 0 — commander 12 fixed it, but
`@electron-forge/cli` 7.11 still uses 11. On this runner the killer is the
OOM killer (the VM has had 5.7GiB with about 2GiB available when jobs
start). The log then just stops mid-step, with no error and no "Killed".

The jobs check their output, so this fails the job rather than shipping a
release without packages: `verify-package.mjs` reports the package
directory as missing, `build:linux` fails when no `.deb`/`.rpm` was
written, and `publish:packages` publishes nothing unless every package is
there. Retry the job once memory is free. Forcing commander 12 through npm
`overrides` is not an option: overrides reach Forge's whole dependency
tree, replacing the commander that `@electron/asar`, `postject` and
`terser` need.

v0.25.0-rc.4 (both Windows packages), rc.7 (Linux, published without its
packages) and rc.8 (Linux) failed this way.
