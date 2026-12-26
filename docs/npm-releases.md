# npm releases

Run `/git release npm` in Pi’s terminal UI, or choose **Release to npm** from `/git`. The same command sets up a repository or releases an existing package. It needs a trusted project in Implement Mode. Opening the Git menu makes no network requests.

**Publish to npm** is the final confirmation. GitHub Actions publishes the reviewed commit as soon as checks pass. There is no separate npm approval. Pushing a commit alone does not start this workflow. No Git tag or GitHub Release is required.

## Set up a repository

1. Configure a GitHub.com `origin` over HTTPS or SSH and push the default branch. Install the [GitHub CLI](https://cli.github.com/) and run `gh auth login --hostname github.com`. The account needs repository read access and permission to dispatch Actions. Pi discovers the default branch from GitHub; this repository uses `main`.
2. Commit a publishable root `package.json` and exactly one lockfile. This flow targets a single package on `registry.npmjs.org`, not workspaces, `private: true` manifests or alternate registries. Install Node.js with npm locally even if the project uses another manager.
3. Run `/git release npm`. If `.github/workflows/npm-release.yml` is missing on the default branch, Pi previews a workflow based on **local HEAD**. Choose **Create workflow** to write only that file, or Esc to cancel. Review it, then commit and merge it yourself. Pi never replaces an existing file. If the file exists locally but not on GitHub, check its branch and merge status.
4. [Configure the package on npm](#configure-trusted-publishing). Run `/git release npm` again to release.

| Committed lockfile | Generated install step |
| --- | --- |
| `package-lock.json` or `npm-shrinkwrap.json` | `npm ci` |
| `pnpm-lock.yaml` | Corepack and `pnpm install --frozen-lockfile` |
| `yarn.lock` | Corepack and Yarn Classic `--frozen-lockfile` or modern Yarn `--immutable` |
| `bun.lock` or `bun.lockb` | `setup-bun` and `bun install --frozen-lockfile` |

Keep `packageManager` consistent with the lockfile. Pin the manager version for reproducible builds. The generated workflow uses Node 24 and adds `typecheck`, `build`, and `test` when defined, skipping npm’s placeholder test. Check that these scripts run non-interactively. All managers use `npm pack --ignore-scripts` and `npm publish --ignore-scripts` for the tarball. If your package needs `prepare`, `prepack`, generated files or other custom steps, add them explicitly in the **pack** job. Review the file list with `npm pack --dry-run --ignore-scripts` before releasing.

## Configure Trusted Publishing

For a **new package only**, publish the first version separately. npm requires an existing package to configure trust. A missing result may also mean a wrong name or insufficient access; check those first. From a clean checkout of the reviewed commit, install dependencies, build, run the project’s checks, and inspect the tarball. For `pi-enhanced` use Node 24 and npm 11.15+:

```bash
npm ci
npm run typecheck
npm audit
npm pack --dry-run --ignore-scripts
```

Stop if a check fails. Review audit findings and the file list. To bootstrap with staging and 2FA, use `npm login`, `npm stage publish --ignore-scripts`, and `npm stage list PACKAGE`. Inspect `npm stage view STAGE_ID`, then approve the reviewed stage with `npm stage approve STAGE_ID`. This manual first release is not part of `/git release npm`.

For an existing package, open **Settings → Trusted publishing** on npmjs.com and add or edit the GitHub Actions publisher. For [pi-enhanced](https://www.npmjs.com/package/pi-enhanced), use:

| Field | Value |
| --- | --- |
| Organization or user | `RaviEdho` |
| Repository | `pi-enhanced` |
| Workflow filename | `npm-release.yml` |
| Environment | Leave blank unless the publish job specifies one |
| Allowed actions | Enable direct publishing (`npm publish`); dist-tag management is unnecessary |

Substitute your own owner and repository for other projects. Protect workflow changes and restrict repository write access: anyone able to dispatch the trusted workflow can publish. [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) uses GitHub-hosted runners and OIDC, not a stored npm token. Configure trust when ready to release because unvalidated configurations expire after two days. After verifying it works, set **Publishing access** to **Require two-factor authentication and disallow tokens**.

## Publish an update

1. Pi checks the remote workflow, package and published versions. It tries the read-only [`npm trust list`](https://docs.npmjs.com/cli/v11/commands/npm-trust/) command with local npm credentials. This requires npm 11.15+, package write access and account 2FA. A known mismatched or stage-only publisher stops the release. If permissions or registry data cannot be verified, check the settings manually before confirming. Pi never signs in, edits trust or approves a package for you.
2. Choose **Patch**, **Minor** or **Major** to preview a bump from the local committed version. Start with a clean tree. Pi updates `package.json` and, for npm, the matching v2+ lockfile. Other managers’ lockfiles are left alone. Review the diff and choose **Commit only** or **Commit & Push** for `chore(release): v<version>`. Push requires a tracking branch and can include earlier unpushed commits.
3. A push directly to the default branch continues to publication review only if that commit is still the remote tip. After a PR merge, or if the desired version is already on the default branch, choose **Publish current version** instead of bumping again. This uses the remote tip, including any newer changes, and ignores local changes. If a push fails, push the existing commit rather than bumping again.
4. Verify the package, version, repository, branch and SHA before selecting **Publish to npm**. The workflow refuses a different SHA. Pi follows the exact GitHub Actions run for up to five minutes. Esc stops monitoring, **not the remote run**. If no run ID is returned, monitoring stops or the run fails, use the Actions link and check npm before retrying. After success Pi checks whether the exact version appears on npm; a successful dispatch alone is not proof of publication.

Verify with `npm view PACKAGE@VERSION version`. Users can install this package with `pi install npm:pi-enhanced`.

## Existing workflows and manual dispatch

The [bundled workflow](https://github.com/RaviEdho/pi-enhanced/blob/main/.github/workflows/npm-release.yml) is the compatibility reference. Keep the filename, `workflow_dispatch` inputs `confirm_publish` (boolean) and `expected_sha` (string), the default branch and first-step confirmation/SHA guards, and separate `pack` and `publish` jobs. Only the publish job should have `id-token: write`. Pi checks this structure at the reviewed remote SHA; it cannot prove arbitrary workflow code is safe. Review custom changes. A renamed default branch needs a matching workflow guard. If migrating from staging, update the workflow and Pi Enhanced together and enable direct publishing on npm. Old clients cannot confirm direct publication.

To dispatch without Pi, replace `main` with the default branch, `REVIEWED_SHA` with the full reviewed commit SHA and `RUN_ID` with the returned run ID:

```bash
gh workflow run npm-release.yml --ref main -f confirm_publish=true -f expected_sha=REVIEWED_SHA
gh run list --workflow npm-release.yml --limit 5
gh run watch RUN_ID --exit-status
```

Alternatively, use **Actions → Publish npm release → Run workflow** and check the direct publication box. Pi always supplies `expected_sha`; leaving it blank in Actions uses the selected branch tip at dispatch.
