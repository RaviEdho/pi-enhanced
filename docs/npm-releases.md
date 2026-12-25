# npm releases

Pushing to `main` does **not** publish to npm. Run `/git release npm` and review the exact commit. **Publish to npm** is the final confirmation: GitHub Actions publishes directly after checks pass, without a Git tag, GitHub Release, or separate npm approval.

Already using the staging workflow? Merge the updated `npm-release.yml` into `main`, [enable direct publishing on npm](#configure-trusted-publishing), and load the updated extension. Older clients that offer **Stage current version** cannot authorize direct publication.

## First release from your terminal (new packages only)

Commit the changes you want to ship and push them with `git push origin main`, or merge a PR into `main`. Start from a clean local checkout of the exact commit on `origin/main`. Use Node 24, npm 11.15 or newer, and an npm account with 2FA enabled.

**1. Check the package before staging.**

```bash
npm ci
npm run typecheck
npm audit
npm pack --dry-run --ignore-scripts
```

Stop if a check fails. Review the version and file list from `npm pack`; investigate any audit findings before approving a release. Deprecation and pending install-script notices are not audit findings. Don't approve dependency hooks just to silence a warning.

**2. Stage the package.**

```bash
npm login
npm stage publish --ignore-scripts
npm stage list pi-enhanced
```

The first staging can create a public `0.0.0-stage` placeholder, but the staged version and contents are not live. This step starts locally because the package must exist before you can configure its trusted publisher.

**3. Review, approve, and verify.** Review the version and contents under **Staged Packages** on npmjs.com, or replace `STAGE_ID` below with the ID from `npm stage list`. Approval requires 2FA.

```bash
npm stage view STAGE_ID
npm stage approve STAGE_ID
npm view pi-enhanced version
```

`npm view` should report the version you just approved.

## Configure Trusted Publishing

After the first release, add or edit the GitHub Actions trusted publisher under **Settings → Trusted publishing** for [`pi-enhanced`](https://www.npmjs.com/package/pi-enhanced):

| Field | Value |
| --- | --- |
| Organization or user | `RaviEdho` |
| Repository | `pi-enhanced` |
| Workflow filename | `npm-release.yml` |
| Environment | Leave blank |
| Allowed actions | Enable direct publishing (`npm publish`); leave dist-tag management disabled |

Anyone who can dispatch the trusted workflow can now publish. Restrict repository write access and protect `main` and workflow changes. [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) uses GitHub Actions OIDC, not a stored npm token.

Configure it when the next release is ready: npm expires unvalidated trust configurations after two days. After verifying the workflow works, set **Publishing access** to **Require two-factor authentication and disallow tokens**.

## Subsequent releases

1. Run `/git release npm` or select **Release to npm** from the `/git` menu. The version picker shows the local committed version and previews **Patch**, **Minor**, and **Major**, just like `/git release ship`. From a clean working tree, choose a bump to review the changes in `package.json` and `package-lock.json`. Use **PgUp/PgDn** or the mouse wheel to scroll; **↑/↓** selects a pinned action. Choose **Commit only** or **Commit & Push** for `chore(release): v<version>`. The push option is available when the branch tracks a remote branch. The review shows the destination, and an ordinary push can include earlier unpushed commits. No Git tag is created. Outside Pi, the equivalent preparation is `npm version patch --no-git-tag-version --ignore-scripts` followed by a manual commit.
2. If the bump is pushed directly to `origin/main` and is still its tip, Pi continues to the publication review. If the version is already on `main`, or the bump reaches it later (for example, after a PR merge), run `/git release npm` and choose **Publish current version** without bumping again. If the push fails, check the upstream and push the existing commit instead of bumping again.

   With the [GitHub CLI](https://cli.github.com/) signed in, verify the package name, version, and exact commit before choosing **Publish to npm**. **Publish current version** uses the current `origin/main` tip, including any newer changes, and ignores local changes. Follow the Actions link in Pi’s notification. If `main` changes between review and dispatch, the run fails before packaging; choose **Publish current version** again and review the new commit.

   To start the workflow without Pi:

   ```bash
   gh workflow run npm-release.yml --ref main -f confirm_publish=true -f expected_sha=REVIEWED_SHA
   gh run list --workflow npm-release.yml --limit 5
   gh run watch RUN_ID --exit-status
   ```

   Replace `REVIEWED_SHA` with the full commit SHA and `RUN_ID` with the ID of the new run. Alternatively, use **Actions → Publish npm release → Run workflow** on `main` and check the direct publication box. Pi always supplies `expected_sha`; leaving it blank in Actions uses `main` as of dispatch. The workflow checks the confirmation and SHA before type-checking, packing, and publishing the tarball.

3. Check the Actions run, then verify the published version with `npm view pi-enhanced version`. A dispatch notification alone does not mean the package is live.

Users can install the published version with `pi install npm:pi-enhanced`.

## Use this workflow in another repository

`/git release npm` supports GitHub.com repositories with a GitHub `origin`, a root `package.json` on `main`, and this [release workflow](https://github.com/RaviEdho/pi-enhanced/blob/main/.github/workflows/npm-release.yml) merged to `main`. If you adapt the workflow, keep its filename, the `confirm_publish` and `expected_sha` checks before packaging, and the `npm publish` step. Configure a trusted publisher with direct publishing enabled for that repository on npm.
