# Releasing @datafund/swarm-provenance

A version tag `vX.Y.Z` on `main` publishes the package
[`@datafund/swarm-provenance`](https://www.npmjs.com/package/@datafund/swarm-provenance) to npm
through `.github/workflows/publish.yml`, after a required reviewer of the GitHub environment `npm`
approves it.

No npm token is stored anywhere. npm trusts the workflow file `publish.yml` in this repository
(trusted publishing with GitHub OIDC), and the package is published with provenance.

Merging to `main` does not publish anything.

## Release steps

1. **Choose the version.** Use `MAJOR.MINOR.PATCH`. Look at what changed since the last tag:

   ```bash
   git fetch --tags
   git log --oneline "$(git describe --tags --abbrev=0 --match 'v*.*.*' origin/main)"..origin/development
   ```

2. **Set the version on `development`.** In a pull request into `development`:

   - Change `"version"` in `package.json`. Commit message: `chore: bump version to X.Y.Z`.
   - Rename the `## Unreleased` heading in `CHANGELOG.md` to `## X.Y.Z`, or add the version's
     entry: what changed for users, with issue numbers, and any open release-gate items. Check
     every entry against the code at the head of `development` and at the previous tag
     (`git show vX.Y.Z:<path>`).
   - Search the docs for "unreleased":

     ```bash
     git grep -n -i unreleased -- README.md AGENTS.md docs skills CLAUDE.md
     ```

     For each hit that describes a change in this release, remove "unreleased" (for example,
     "new in X.Y.Z (unreleased)" becomes "new in X.Y.Z"). The README, `AGENTS.md` and the skill
     are in the npm package, so they must not mark a released feature as unreleased.

3. **Check before the release pull request.**

   - CI passes on the head of `development`.
   - `pnpm test` passes in a `node:18` container. CI tests Node 18, and a local run on a newer
     Node can pass while Node 18 fails:

     ```bash
     docker run --rm -v "$PWD:/repo:ro" node:18 bash -c "corepack enable; cp -r /repo /tmp/w && cd /tmp/w && rm -rf node_modules && pnpm install --frozen-lockfile && pnpm test"
     ```

   - The version is not on npm yet (`npm view @datafund/swarm-provenance versions`), and its tag
     does not exist (`git ls-remote --tags origin vX.Y.Z`).

4. **Merge `development` into `main`.** Open a pull request from `development` to `main` and merge
   it with a merge commit when the checks pass.

5. **Tag the merge commit on `main` and push the tag.** The tag is the version with a leading `v`:

   ```bash
   git fetch origin
   git tag vX.Y.Z origin/main
   git push origin vX.Y.Z
   ```

   Only repository admins can create, update or delete `v*` tags (tag ruleset "Release tags").

   Push one release tag at a time, and wait until its run has finished. GitHub keeps at most one
   pending job in the `npm-publish` concurrency group: if a second publish job joins while one is
   pending, the pending one is cancelled. Re-run a cancelled run from the Actions page.

6. **Approve the npm publish.** In GitHub, open Actions > Publish to npm > the run for the tag.
   The `ci`, `secret-scan` and "Build and check" jobs run first. Then the `publish` job waits for
   a required reviewer of the `npm` environment.

   Before approving, open the `secret-scan` job and its run summary. If it reports "Scan rules
   changed since vX.Y.Z" (a warning and a summary line), review every change to
   `.gitleaks.toml` and `.gitleaksignore` since the previous release tag, for example with
   `git diff vX.Y.Z vA.B.C -- .gitleaks.toml .gitleaksignore`. Approve only if each new
   allowlist entry or ignored fingerprint is a known false positive or a rotated secret. The
   release scan uses these new rules for the commits it scans (see "What a tag release checks").

   Then select "Review deployments", select `npm`, and approve.

7. **Check the result.**

   ```bash
   npm view @datafund/swarm-provenance version                    # shows X.Y.Z
   npm view @datafund/swarm-provenance@X.Y.Z dist.attestations    # shows the provenance
   ```

8. **Write the GitHub release** (optional): Releases > Draft a new release, choose the tag,
   generate the notes.

9. **Deprecate an old version** (only if it must not be used any more), with a maintainer's npm
   login: `npm deprecate @datafund/swarm-provenance@X.Y.Z "<reason and the version to upgrade to>"`.
   The workflow never deprecates.

## Dry run

To check a release build without publishing: Actions > Publish to npm > Run workflow, choose the
branch (normally `main` or `development`), and run. The run executes the `ci` matrix, the secret
scan (of the whole history of that branch) and the "Build and check" job. "Build and check" runs
type check, lint, tests and build on Node 24, and `npm pack --dry-run`, which lists the files the
package would contain. The `publish` job does not run: it runs only for a pushed tag. A manual run
never requests the `npm` environment or an OIDC token.

## What a tag release checks

Before the `publish` job can start:

- `ci`: the full `ci.yml` matrix (Node 18.x and 20.x, the tested `@x402` versions, actionlint).
- `secret-scan`: the gitleaks scan from `secret-scan.yml`.
  - Range: the commits since the previous release tag (the nearest `v*.*.*` tag reachable from
    the parent of the tagged commit), or the whole history if there is no previous release tag.
    So the publish does not rely on the result of the scans of earlier pushes to `main`.
  - Rules (`.gitleaks.toml`, `.gitleaksignore`): those of the tagged commit, if it is on `main`.
    So a rule change merged to `main` since the previous tag applies, and a finding can be fixed
    on `main` and released. If the tagged commit is not on `main`, the rules of the previous
    release tag, or the built-in rules if there is none. The rules are never read from the tagged
    commit or its own commits in that case. The previous tag is not checked to be on `main`, but
    "Build and check" refuses to publish a tag that is not on `main` anyway.
  - Trade-off: for pull requests and pushes, the rules come from a commit outside the scanned
    range (a manual run uses the ref's own rules, but it never gates a publish). For a release
    tag on `main`, they come from inside it: a rule change in the range applies to the same
    range. So a commit that adds a secret together with an allowlist entry or ignored fingerprint
    for it passes the release scan, although the scans of its pull request and of its push to
    `main` fail. The controls are the approver, who must review every
    rule change the scan reports (step 6), and required status checks on `main` (#266), which
    would stop such a commit from being merged. Setting up #266 is recommended before the first
    tag release.
  - The scan assumes that the commits up to the previous tag were scanned and found clean. For
    `v0.7.1`, the current baseline: its commits were scanned when they were pushed to `main`, and
    a full-history scan of `v0.7.1` with its own rules (gitleaks 8.30.1, 312 commits) finds no
    leaks. For a later tag, it holds if its release scan passed. So delete a tag whose scan
    failed or whose release was rejected (see "When something fails").
- "Build and check":
  - the tagged commit must be on `main` (the tip of `main` or an ancestor of it);
  - the tag must equal `v` + the `package.json` version;
  - type check, lint, tests, build and `npm pack --dry-run` on Node 24.

The `publish` job then waits for approval, builds, and publishes with
`npm publish --access public --provenance`. If the version is already on npm (for example, on a
re-run after a successful publish), it skips the publish with a notice and does not fail.

The check that the tag is on `main` guards against mistakes, not against a person with write
access: a tag on another branch with an edited `publish.yml` would skip the check. The release
gates are the `npm` environment's required reviewer, the npm trusted-publisher Environment
setting (see "One-time setup"), and the tag ruleset.

If a `v*` tag is deleted and GitHub starts a run for that push, every job is skipped
(`if: github.event.deleted != true`).

## When something fails

| Symptom | Cause and fix |
|---|---|
| "is not on main. Only tags on main are published." | The tag points at a commit that is not on `main`. A repository admin deletes the tag; then tag `origin/main` (step 5). |
| "does not match the package.json version" | `version` in `package.json` differs from the tag. A repository admin deletes the tag; fix the version through steps 2 to 4, then tag again. |
| The `publish` job waits and does not start | Nobody approved it. See step 6. |
| The approval was rejected, or it expired (GitHub stops a job that waits for approval for more than 30 days) | Nothing was published. Re-run the run from the Actions page (possible up to 30 days after the run) and approve it. Otherwise a repository admin deletes the tag (`git push origin :refs/tags/vX.Y.Z`) and, if the release should go ahead, pushes it again (step 5), which starts a new run. If the release is not going ahead, the tag must stay deleted: the secret scan of the next release starts at the nearest `v*.*.*` tag, so a tag that was never released would hide its commits from that scan. |
| The `publish` job was cancelled by another publish job | A second release tag was pushed while this one waited (one pending job per concurrency group). Re-run the cancelled run. |
| The `publish` job is rejected by the environment's deployment rule | The `npm` environment allows deployments only from tags that match `v*.*.*`. Use a tag of that form. |
| The publish step fails with an authentication error (`E404`, `ENEEDAUTH` or a trusted-publishing message) | The npm trusted-publisher settings do not match this workflow. See "One-time setup". Renaming `publish.yml` or the repository, or a different environment name in the npm settings, breaks publishing. |
| "Version X.Y.Z is already on npm. Skipped the publish." | That version was published before. npm never accepts the same version twice. To release a change, raise the version and release again. |
| "not yet visible on npm registry after 60s" (warning) | The registry is slow to show the new version. Check again after a few minutes with `npm view`. |
| `ci` fails | If the failure was flaky, re-run the failed jobs. Otherwise a repository admin deletes the tag (`git push origin :refs/tags/vX.Y.Z`), the cause is fixed through a pull request to `development` and then `main`, and the new merge commit is tagged. |
| `secret-scan` fails | A repository admin first deletes the tag (`git push origin :refs/tags/vX.Y.Z`). This is required: the scan of the next release starts at the nearest `v*.*.*` tag, so a tag left in place would make the next scan skip the commits that failed. Then fix the finding through a pull request to `development` and then `main`. For a real secret: rotate it, remove it, and add the finding's fingerprint to `.gitleaksignore` (the commit stays in the history, so the next scan still sees it). For a false positive: add an allowlist entry to `.gitleaks.toml` or the fingerprint to `.gitleaksignore`. Then tag the new merge commit. The release scan reads the rules from the tagged commit, so the fix applies as soon as the tagged commit contains it. |

## One-time setup

Recorded so it can be checked or redone:

1. **GitHub environment** (Settings > Environments): `npm`, with a required reviewer, and
   deployments allowed only from tags that match `v*.*.*`.
2. **Tag ruleset** (Settings > Rules > Rulesets): "Release tags" on `refs/tags/v*`, restricting
   creation, update and deletion. The only bypass actor is the repository role Admin, so only
   repository admins can create, update or delete `v*` tags.
3. **npm trusted publisher** (npmjs.com, package settings for `@datafund/swarm-provenance`,
   Trusted publisher): GitHub Actions, organization or user `datafund`, repository
   `swarm_provenance_SDK`, workflow file `publish.yml`.

   The **Environment** field there **must be set to `npm`**. Check it before the first tag
   release, and after any change to the trusted publisher. This repository cannot read the
   setting, so nothing checks it automatically.

   Why it is required: npm checks the repository and the workflow file name, and the environment
   only if this field names one. Without it, anyone who can push a branch could edit
   `publish.yml` on that branch, start it with "Run workflow" (`workflow_dispatch`), and publish
   from a job without the `npm` environment, so without approval and without a release tag. With
   the field set to `npm`, npm accepts a publish only from a job in the `npm` environment, which
   needs a reviewer's approval and allows only `v*.*.*` tags.

   If the field names a different environment (for example `production`), every publish from
   this workflow fails with an authentication error, because the `publish` job runs in `npm`.

Three settings in `publish.yml` are needed for trusted publishing: Node 24 (npm 11.5 or later),
no `registry-url` in `actions/setup-node` (with it, npm sends a token instead of the OIDC
token), and `npm publish`, not `pnpm publish`. The `publish` job needs `id-token: write`; no other
job has it.
