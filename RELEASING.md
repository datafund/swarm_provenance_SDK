# Releasing @datafund/swarm-provenance

A version tag `vX.Y.Z` on `main` publishes the package
[`@datafund/swarm-provenance`](https://www.npmjs.com/package/@datafund/swarm-provenance) to npm
through `.github/workflows/publish.yml`, after a maintainer approves it.

No npm token is stored anywhere. npm trusts the workflow file `publish.yml` in this repository
(trusted publishing with GitHub OIDC), and the package is published with provenance.

Merging to `main` does not publish anything.

## Release steps

1. **Choose the version.** Use `MAJOR.MINOR.PATCH`. Look at what changed since the last tag:

   ```bash
   git fetch --tags
   git log --oneline "$(git describe --tags --abbrev=0 origin/main)"..origin/development
   ```

2. **Set the version on `development`.** In a pull request into `development`:

   - Change `"version"` in `package.json`. Commit message: `chore: bump version to X.Y.Z`.
   - Rename the `## Unreleased` heading in `CHANGELOG.md` to `## X.Y.Z`, or add the version's
     entry: what changed for users, with issue numbers, and any open release-gate items. Check
     every entry against the code at the head of `development` and at the previous tag
     (`git show vX.Y.Z:<path>`).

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

   Only maintainers can create `v*` tags (tag ruleset "Release tags").

6. **Approve the npm publish.** In GitHub, open Actions > Publish to npm > the run for the tag.
   The `ci`, `secret-scan` and "Build and check" jobs run first. Then the `publish` job waits for
   a required reviewer of the `npm` environment. Select "Review deployments", select `npm`, and
   approve.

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
- `secret-scan`: the gitleaks scan from `secret-scan.yml`. For a tag on `main` there are no new
  commits to scan, because every push to `main` is scanned when it happens. A commit that is not
  on `main` is scanned.
- "Build and check":
  - the tagged commit must be on `main` (the tip of `main` or an ancestor of it);
  - the tag must equal `v` + the `package.json` version;
  - type check, lint, tests, build and `npm pack --dry-run` on Node 24.

The `publish` job then waits for approval, builds, and publishes with
`npm publish --access public --provenance`. If the version is already on npm (for example, on a
re-run after a successful publish), it skips the publish with a notice and does not fail.

The check that the tag is on `main` guards against mistakes, not against a person with write
access: a tag on another branch with an edited `publish.yml` would skip the check. The release
gates are the `npm` environment's required reviewer and the tag ruleset.

## When something fails

| Symptom | Cause and fix |
|---|---|
| "is not on main. Only tags on main are published." | The tag points at a commit that is not on `main`. A maintainer deletes the tag; then tag `origin/main` (step 5). |
| "does not match the package.json version" | `version` in `package.json` differs from the tag. A maintainer deletes the tag; fix the version through steps 2 to 4, then tag again. |
| The `publish` job waits and does not start | Nobody approved it. See step 6. |
| The `publish` job is rejected by the environment's deployment rule | The `npm` environment allows deployments only from tags that match `v*.*.*`. Use a tag of that form. |
| The publish step fails with an authentication error (`E404`, `ENEEDAUTH` or a trusted-publishing message) | The npm trusted-publisher settings do not match this workflow. See "One-time setup". Renaming `publish.yml` or the repository, or a different environment name in the npm settings, breaks publishing. |
| "Version X.Y.Z is already on npm. Skipped the publish." | That version was published before. npm never accepts the same version twice. To release a change, raise the version and release again. |
| "not yet visible on npm registry after 60s" (warning) | The registry is slow to show the new version. Check again after a few minutes with `npm view`. |
| `ci` or `secret-scan` fails | Fix the cause through a pull request to `development` and then `main`, raise the version if it was already published, and tag the new merge commit. If the failure was flaky, re-run the failed jobs. |

## One-time setup

Recorded so it can be checked or redone:

1. **GitHub environment** (Settings > Environments): `npm`, with a required reviewer, and
   deployments allowed only from tags that match `v*.*.*`.
2. **Tag ruleset** (Settings > Rules > Rulesets): "Release tags" on `refs/tags/v*`. Only
   maintainers can create, update or delete `v*` tags.
3. **npm trusted publisher** (npmjs.com, package settings for `@datafund/swarm-provenance`,
   Trusted publisher): GitHub Actions, organization or user `datafund`, repository
   `swarm_provenance_SDK`, workflow file `publish.yml`.

   Check the optional **Environment** field there:

   - Setting it to `npm` is recommended. npm then accepts an OIDC publish only from a job that
     runs in the `npm` environment, so the approval step cannot be bypassed by a job without it.
   - If it is empty, npm accepts a publish from any job of `publish.yml`. Publishing works.
   - If it names a different environment (for example `production`), every publish from this
     workflow fails with an authentication error, because the `publish` job runs in `npm`.
     Change the field to `npm` or clear it.

Three settings in `publish.yml` are needed for trusted publishing: Node 24 (npm 11.5 or later),
no `registry-url` in `actions/setup-node` (with it, npm sends a token instead of the OIDC
token), and `npm publish`, not `pnpm publish`. The `publish` job needs `id-token: write`; no other
job has it.
