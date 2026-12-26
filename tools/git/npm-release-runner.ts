import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { PlanModeManager } from "../../ux/plan/manager.ts";
import { execGit, isGitRepository } from "./git.ts";
import { checkPublisher, npmVersions, publisherSetup } from "./npm-cli.ts";
import { npmManifest, offerWorkflow, workflow, workflowEnvironment, workflowPath } from "./npm-project.ts";
import { startGitProgress } from "./progress.ts";
import { nextReleaseVersion, selectReleaseVersion } from "./release-version-selector.ts";
import { confirmGitReview } from "./review-dialog.ts";

const execFileAsync = promisify(execFile);
const PUBLISH_CURRENT = "Publish current version";
class MissingWorkflowError extends Error {}

function githubRepository(remote: string): string | undefined {
  const url = URL.parse(remote.replace(/^git@github\.com:/i, "ssh://git@github.com/"));
  if (!url || url.hostname !== "github.com" || !["https:", "ssh:"].includes(url.protocol) || url.search || url.hash) {
    return undefined;
  }
  const path = url.pathname.replace(/\.git\/?$/, "");
  return /^\/([A-Za-z0-9-]+\/(?!\.{1,2}\/?$)[A-Za-z0-9_.-]+)\/?$/.exec(path)?.[1];
}

function githubApi(cwd: string, repo: string) {
  return async (path: string, args: string[] = [], signal?: AbortSignal): Promise<string> => {
    try {
      const { stdout } = await execFileAsync("gh", [
        "api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10", `repos/${repo}${path}`, ...args,
      ], { cwd, signal, timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" } });
      return stdout.trim();
    } catch (error) {
      const { code, stderr } = error as { code?: string; stderr?: string };
      if (code === "ENOENT") throw new Error("Install GitHub CLI from https://cli.github.com/ and run gh auth login --hostname github.com.");
      // Never forward child-process stderr or command environment to the UI.
      const status = stderr?.match(/\(HTTP (\d{3})\)/)?.[1];
      if (status === "404" && path.startsWith(`/contents/${workflowPath}?`)) throw new MissingWorkflowError();
      if (status === "422") throw new Error(`GitHub rejected the request. Check the branch and ${workflow} dispatch inputs expected_sha and confirm_publish.`);
      if (status === "401" || status === "403" || status === "404") {
        throw new Error(`GitHub returned HTTP ${status}. Check gh auth status, repository contents and Actions permissions for ${repo}.`);
      }
      throw new Error("Could not contact GitHub. Check your connection and run gh auth login --hostname github.com if signed out.");
    }
  };
}

type Api = ReturnType<typeof githubApi>;

async function remoteRelease(api: Api, branch: string, expectedSha?: string) {
  const { sha, message } = JSON.parse(await api(`/commits/${encodeURIComponent(branch)}`, ["--jq", "{sha, message: .commit.message}"])) ?? {};
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Could not resolve the commit SHA for ${branch}.`);
  if (expectedSha && sha !== expectedSha) {
    throw new Error(`The pushed version commit is not the tip of origin/${branch}. Nothing was dispatched. Review ${PUBLISH_CURRENT} when ready.`);
  }
  const raw = ["-H", "Accept: application/vnd.github.raw+json"];
  let source: string;
  try { source = await api(`/contents/${workflowPath}?ref=${sha}`, raw); }
  catch (error) { if (error instanceof MissingWorkflowError) return; throw error; }
  const environment = workflowEnvironment(source, branch);
  const [manifest, state] = await Promise.all([
    api(`/contents/package.json?ref=${sha}`, raw), api(`/actions/workflows/${workflow}`, ["--jq", ".state"]),
  ]);
  if (state !== "active") throw new Error(`Enable ${workflow} in GitHub Actions before publishing.`);
  const firstLine = typeof message === "string" ? message.trim().split(/[\r\n\u2028\u2029]/, 1)[0] ?? "" : "";
  const subject = [...stripVTControlCharacters(firstLine).replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()];
  const title = subject.length > 140 ? `${subject.slice(0, 139).join("")}…` : subject.join("");
  const { name, version } = npmManifest(manifest);
  return { name, version, sha, title, environment };
}

type Release = NonNullable<Awaited<ReturnType<typeof remoteRelease>>>;

async function monitor(ctx: ExtensionCommandContext, api: Api, repo: string, runId: number, release: Release): Promise<void> {
  const url = `https://github.com/${repo}/actions/runs/${runId}`;
  const label = `${release.name}@${release.version}`;
  ctx.ui.notify(`Requested direct publication of ${label}. Stopping monitoring does not cancel GitHub Actions.\n${url}`, "info");
  const progress = startGitProgress(ctx, "git-npm-run", `Waiting for ${workflow}…`, { cancelMessage: "Stopping monitoring…" });
  try {
    while (progress.elapsedMs() < 300_000) {
      const run = JSON.parse(await api(`/actions/runs/${runId}`, ["--jq", "{head_sha,status,conclusion}"], progress.signal));
      if (run.head_sha !== release.sha) {
        ctx.ui.notify(`Run SHA differs from the reviewed commit. Check the run before retrying.\n${url}`, "warning");
        return;
      }
      if (run.status === "completed") {
        if (run.conclusion !== "success") {
          const result = ["failure", "cancelled", "timed_out", "skipped", "action_required"].includes(run.conclusion) ? run.conclusion : "not successful";
          ctx.ui.notify(`npm release ${label}: ${result}. Check the failed step and npm before retrying.\n${url}`, "error");
          return;
        }
        progress.update(`Verifying ${label} on npm…`);
        const verified = (await npmVersions(release.name).catch(() => undefined))?.includes(release.version);
        ctx.ui.notify(verified ? `Published ${label}. Verified on npm.\n${url}` : `Actions succeeded, but ${label} is not yet verified. Check npm view ${label} version before retrying.\n${url}`, verified ? "info" : "warning");
        return;
      }
      progress.update(`${workflow}: ${run.status === "in_progress" ? "running" : "waiting"}…`);
      await sleep(5000, undefined, { signal: progress.signal });
    }
  } catch { /* Losing the monitor does not imply the release failed. */ }
  finally { progress.close(); }
  ctx.ui.notify(`Monitoring stopped. Check the run before retrying.\n${url}`, "warning");
}

export async function handleNpmReleaseCommand(ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui.notify("Releasing to npm requires confirmation in Pi's terminal UI.", "warning");
    return;
  }
  const plan = PlanModeManager.getInstance();
  const requireAccess = () => {
    if (plan.isEnabled()) throw new Error("Cannot publish to npm in Plan Mode. Switch with /implement first.");
    if (!ctx.isProjectTrusted()) throw new Error("Trust this project before setting up or publishing to npm.");
  };
  let retryHint = "";
  try {
    requireAccess();
    if (!(await isGitRepository(ctx.cwd))) throw new Error("Run /git release npm inside a Git repository with a GitHub origin.");
    const root = await realpath((await execGit(["rev-parse", "--show-toplevel"], ctx.cwd)).trimEnd());
    const remote = await execGit(["remote", "get-url", "origin"], root).catch(() => "");
    const repo = githubRepository(remote.trim());
    if (!repo) throw new Error("Configure origin to point to a GitHub.com repository over HTTPS or SSH.");
    const api = githubApi(root, repo);
    ctx.ui.setWorkingMessage?.(`Checking ${repo} and its npm workflow…`);
    const branch = await api("", ["--jq", ".default_branch"]);
    if (!/^[\w][\w./-]*$/.test(branch) || branch.includes("..")) throw new Error("Could not resolve a supported GitHub default branch.");
    let release = await remoteRelease(api, branch);
    if (!release) {
      ctx.ui.setWorkingMessage?.();
      await offerWorkflow(ctx, root, repo, branch);
      return;
    }
    const { name, environment } = release;
    ctx.ui.setWorkingMessage?.(`Checking ${name} on npm…`);
    const versions = await npmVersions(name);
    if (versions?.length === 0) {
      ctx.ui.notify(`npm could not find ${name}. Check the name and npm login/access. For a new package, review npm pack --dry-run and publish the first version manually with 2FA. ${publisherSetup(name, repo, workflow, environment)} Then rerun /git release npm.`, "warning");
      return;
    }
    const trust = await checkPublisher(name, repo, workflow, environment);
    const current = await execGit(["show", "HEAD:package.json"], root).then(text => npmManifest(text).version).catch(() => undefined);
    ctx.ui.setWorkingMessage?.();
    const choice = await selectReleaseVersion(ctx, current, PUBLISH_CURRENT);
    if (!choice) return;
    const version = choice === PUBLISH_CURRENT ? release.version : current && nextReleaseVersion(current, choice);
    if (!version) throw new Error("A bump requires a committed root package.json with a valid version.");
    if (versions?.includes(version)) throw new Error(`${name}@${version} is already on npm. Choose a new version.`);
    if (choice !== PUBLISH_CURRENT) {
      requireAccess();
      const { prepareNpmVersion } = await import("./npm-version-runner.ts");
      const pushed = await prepareNpmVersion(ctx, choice, branch, name, version);
      if (!pushed) return;
      ctx.ui.setWorkingMessage?.(`Checking ${repo}:${branch} after push…`);
      release = await remoteRelease(api, branch, pushed);
      ctx.ui.setWorkingMessage?.();
      if (!release || release.name !== name || release.version !== version || release.environment !== environment) {
        throw new Error("The pushed release differs from preflight. Review the remote version and workflow before publishing.");
      }
    }
    const label = `${name}@${version}`;
    const confirmed = await confirmGitReview(ctx, "Publish directly to npm?", [
      `${label} from ${repo}:${branch}`, `Commit: ${release.title || "(no subject)"}`, `SHA: ${release.sha}`,
      "Only the remote commit is included. Local and unpushed changes are not included.",
      trust, ...(!versions ? ["Registry lookup unavailable. Check the package and version manually before publishing."] : []),
      "GitHub Actions will publish this version as soon as checks pass. There is no separate npm approval.",
    ], "Publish to npm");
    if (!confirmed) return;
    requireAccess();
    const page = `https://github.com/${repo}/actions/workflows/${workflow}`;
    retryHint = `\nCheck ${page} before retrying.`;
    ctx.ui.setWorkingMessage?.(`Starting ${workflow} for ${label}…`);
    const response = await api(`/actions/workflows/${workflow}/dispatches`, [
      "--method", "POST", "-f", `ref=${branch}`, "-f", `inputs[expected_sha]=${release.sha}`, "-f", "inputs[confirm_publish]=true",
    ]);
    ctx.ui.setWorkingMessage?.();
    let runId: unknown;
    try { runId = JSON.parse(response)?.workflow_run_id; } catch { /* A successful dispatch may not return run details. */ }
    if (typeof runId === "number" && Number.isSafeInteger(runId) && runId > 0) await monitor(ctx, api, repo, runId, release);
    else ctx.ui.notify(`Requested publication of ${label}. No run ID returned. Check ${page} before retrying.`, "warning");
  } catch (error) {
    const message = error instanceof SyntaxError ? "Could not read release metadata."
      : error instanceof Error ? error.message : "Unexpected error.";
    ctx.ui.notify(`npm release: ${message}${retryHint}`, "error");
  } finally {
    ctx.ui.setWorkingMessage?.();
  }
}
