import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parse } from "yaml";
import { PlanModeManager } from "../../ux/plan/manager.ts";
import { execGit } from "./git.ts";
import { publisherSetup } from "./npm-cli.ts";
import { confirmGitReview } from "./review-dialog.ts";

export const workflow = "npm-release.yml";
export const workflowPath = `.github/workflows/${workflow}`;
const managers = { "package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun" } as const;
type Lockfile = keyof typeof managers;

export function npmManifest(text: string): { name: string; version: string; packageManager?: string; scripts?: Record<string, unknown> } {
  const pkg = JSON.parse(text);
  if (typeof pkg?.name !== "string" || pkg.name.length > 214 || !/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/.test(pkg.name) ||
      typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(pkg.version)) {
    throw new Error("Expected a valid npm package name and version in the root package.json.");
  }
  if (pkg.private || pkg.workspaces || (pkg.publishConfig?.registry != null && !/^https:\/\/registry\.npmjs\.org\/?$/.test(pkg.publishConfig.registry))) {
    throw new Error("Release to npm supports one publishable root package on registry.npmjs.org, not private manifests, workspaces or custom registries.");
  }
  return pkg;
}

export async function localNpmProject(root: string, head: string) {
  const files = (await execGit(["ls-tree", "-z", head, "--", "package.json", ...Object.keys(managers)], root)).split("\0").filter(Boolean);
  if (files.some(file => !/^100(?:644|755) blob /.test(file))) throw new Error("Package and lock files must be regular files.");
  const names = files.map(file => file.split("\t")[1]);
  if (!names.includes("package.json")) throw new Error("Commit a package.json at the repository root first.");
  const manifest = npmManifest(await execGit(["show", `${head}:package.json`], root));
  const locks = (Object.keys(managers) as Lockfile[]).filter(file => names.includes(file));
  if (locks.length !== 1) throw new Error("Commit exactly one root lockfile for npm, pnpm, Yarn or Bun before setup or version bumping.");
  const lock = locks[0]!;
  const manager = managers[lock];
  const spec = manifest.packageManager;
  if (spec !== undefined && (typeof spec !== "string" || !spec.startsWith(`${manager}@`))) {
    throw new Error(`packageManager does not match ${lock}. Resolve the conflict before releasing.`);
  }
  return { ...manifest, lock, manager };
}

type Project = Awaited<ReturnType<typeof localNpmProject>>;

function projectSteps(project: Project): string {
  const { manager, scripts, packageManager } = project;
  const steps: string[] = [];
  const run = (command: string) => steps.push(`      - run: ${command}`);
  if (manager === "bun") {
    const match = packageManager?.match(/^bun@(\d+\.\d+\.\d+)(?:\+[\w.-]+)?$/);
    if (packageManager && !match) throw new Error("Pin packageManager to bun@X.Y.Z for workflow setup.");
    const version = match?.[1];
    steps.push(`      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2\n        with:\n          bun-version: '${version ?? "latest"}'`);
    run("bun install --frozen-lockfile");
  } else if (manager === "npm") {
    run("npm ci");
  } else {
    run(`corepack enable ${manager}`);
    if (manager === "pnpm") run("pnpm install --frozen-lockfile");
    else run("if [[ $(yarn --version) == 1.* ]]; then yarn install --frozen-lockfile; else yarn install --immutable; fi");
  }
  for (const script of ["typecheck", "build", "test"]) {
    const command = scripts?.[script];
    if (typeof command === "string" && command.trim() && !command.includes("Error: no test specified")) run(`${manager} run ${script}`);
  }
  return steps.join("\n");
}

export function workflowEnvironment(source: string, branch: string): string {
  const incompatible = new Error(`Incompatible ${workflowPath}. Keep workflow_dispatch with confirm_publish and expected_sha, the ${branch} branch and SHA guards, and separate pack and OIDC publish jobs. See docs/npm-releases.md. Nothing was overwritten.`);
  try {
    const doc = parse(source, { maxAliasCount: 20 });
    const inputs = doc.on.workflow_dispatch.inputs;
    const { pack, publish } = doc.jobs;
    const guard = pack.steps[0];
    const environment = publish.environment?.name ?? publish.environment ?? "";
    if (inputs.confirm_publish.type !== "boolean" || inputs.confirm_publish.default === true || inputs.expected_sha.type !== "string" ||
        pack.if !== `github.ref == 'refs/heads/${branch}'` || guard.env.CONFIRM_PUBLISH !== "${{ inputs.confirm_publish }}" ||
        guard.env.EXPECTED_SHA !== "${{ inputs.expected_sha }}" || !guard.run.includes('"$CONFIRM_PUBLISH" != true') ||
        !guard.run.includes('"$EXPECTED_SHA" != "$GITHUB_SHA"') || publish.needs !== "pack" || publish.permissions["id-token"] !== "write" ||
        !publish.steps.some((step: { run?: string }) => /^\s*npm publish\s/m.test(step.run ?? "")) ||
        typeof environment !== "string" || !/^[\w .-]{0,255}$/.test(environment)) throw incompatible;
    return environment;
  } catch { throw incompatible; }
}

export async function offerWorkflow(ctx: ExtensionCommandContext, root: string, repo: string, branch: string): Promise<void> {
  const project = await localNpmProject(root, "HEAD");
  const destination = join(root, workflowPath);
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw new Error(`${workflowPath} already exists locally. Review and merge it to origin/${branch}, then run /git release npm again. Nothing was overwritten.`);
  const base = (await readFile(new URL(`../../${workflowPath}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
  const commands = "      - run: npm ci\n      - run: npm run typecheck";
  if (!base.includes(commands)) throw new Error("The bundled npm workflow template is incompatible. Update Pi Enhanced.");
  const source = base.replaceAll("refs/heads/main", `refs/heads/${branch}`).replaceAll("main changed", `${branch} changed`)
    .replace("Reviewed main commit", `Reviewed ${branch} commit`).replace("current main", `current ${branch}`).replace(commands, projectSteps(project));
  workflowEnvironment(source, branch);
  if (!await confirmGitReview(ctx, "Create npm release workflow?", [
    `${repo} · ${project.name} · ${project.manager} (${project.lock}) · origin/${branch}`,
    `Create ${workflowPath} locally only. Review the install, checks and build before merging. No commit, push or publication.`, source,
  ], "Create workflow")) return;
  if (!ctx.isProjectTrusted() || PlanModeManager.getInstance().isEnabled()) throw new Error("Workflow creation needs a trusted project in Implement Mode.");
  let directory = root;
  for (const part of [".github", "workflows"]) {
    directory = join(directory, part);
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw new Error("Workflow directories must not be symbolic links.");
  }
  await writeFile(destination, source, { flag: "wx" });
  ctx.ui.notify(`Created ${workflowPath}. Review, commit and merge it to origin/${branch}. ${publisherSetup(project.name, repo, workflow, "")} Then run /git release npm again.`, "info");
}
