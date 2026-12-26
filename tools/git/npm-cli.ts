import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const registry = "https://registry.npmjs.org/";

export async function npmCommand(): Promise<string[]> {
  if (process.platform !== "win32") return ["npm"];
  // Node's shell-free process runner cannot launch npm.cmd on Windows.
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? "").split(path.delimiter)];
  for (const dir of dirs) {
    const base = dir.replace(/^"|"$/g, "");
    if (!path.isAbsolute(base)) continue;
    const cli = path.join(base, "node_modules", "npm", "bin", "npm-cli.js");
    if (await stat(cli).then(info => info.isFile(), () => false)) return [process.execPath, cli];
  }
  throw new Error("Could not find the npm CLI. Install Node.js with npm and make it available on PATH.");
}

async function registryQuery(name: string, query: string[]): Promise<string | undefined> {
  const [command, ...prefix] = await npmCommand();
  // Do not let a project's .npmrc redirect authenticated registry checks.
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-npm-check-"));
  try {
    const scope = name.startsWith("@") ? [`--${name.split("/")[0]}:registry=${registry}`] : [];
    const { stdout } = await execFileAsync(command!, [...prefix, ...query, "--json", `--registry=${registry}`, ...scope,
      "--fetch-retries=0", "--ignore-scripts", "--browser=false", "--prefer-online"], { cwd, timeout: 15_000 });
    return stdout.trim();
  } catch (error) {
    const { code, stderr } = error as { code?: string; stderr?: string };
    if (code === "ENOENT") throw new Error("Install Node.js with npm and make it available on PATH.");
    if (query[0] === "view" && /\bE404\b/.test(stderr ?? "")) return "";
    return undefined;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function npmVersions(name: string): Promise<string[] | undefined> {
  const text = await registryQuery(name, ["view", name, "versions"]);
  if (text === "") return [];
  if (!text) return undefined;
  try {
    const data = JSON.parse(text);
    if (typeof data === "string") return [data];
    if (Array.isArray(data) && data.every(item => typeof item === "string")) return data;
  } catch { /* Unrecognized output is not evidence of an unpublished package. */ }
  return undefined;
}

export function publisherSetup(name: string, repo: string, workflow: string, environment: string): string {
  return `On https://www.npmjs.com/package/${name} → Settings → Trusted publishing, allow npm publish for GitHub Actions: ${repo}, ${workflow}, environment: ${environment || "leave blank"}.`;
}

export async function checkPublisher(name: string, repo: string, workflow: string, environment: string): Promise<string> {
  const setup = publisherSetup(name, repo, workflow, environment);
  const unknown = `Trusted publisher unverified (npm 11.15+ and maintainer access required). ${setup}`;
  const text = await registryQuery(name, ["trust", "list", name]);
  if (!text) return unknown;
  let configs: unknown[];
  try {
    // npm 11 prints a separate JSON object per publisher.
    configs = text.split(/(?<=\})\s*(?=\{)/).flatMap(part => JSON.parse(part));
  } catch { return unknown; }
  let uncertain = false;
  for (const entry of configs) {
    const config = entry as { type?: string; repository?: string; file?: string; environment?: string; permissions?: unknown } | null;
    if (!config?.type) { uncertain = true; continue; }
    if (config.type !== "github") continue;
    if (typeof config.repository !== "string" || !config.file) { uncertain = true; continue; }
    if (config.repository.toLowerCase() !== repo.toLowerCase() || config.file !== workflow || (config.environment ?? "") !== environment) continue;
    if (!Array.isArray(config.permissions)) { uncertain = true; continue; }
    if (config.permissions.includes("createPackage")) return "npm lists this workflow as a trusted publisher with direct publication enabled.";
  }
  if (uncertain) return unknown;
  throw new Error(`No matching trusted publisher with direct publication enabled. ${setup}`);
}
