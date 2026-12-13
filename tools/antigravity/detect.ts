/**
 * Locate the Antigravity CLI and read its effective local policy.
 *
 * `agy` owns authentication and its own settings file. We never write to it
 * or inspect credential files; we only invoke `agy` itself and report its
 * current policy so the caller can warn when the approval gate would never be
 * consulted.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { AgyAuthStatus, AgyDetection, AgyPolicy } from "./types.js";

const DETECT_TIMEOUT_MS = 8000;

/** Permissions presets that make `session/request_permission` a no-op. */
const BYPASS_PERMISSIONS = new Set(["always-proceed"]);

/**
 * Whether `agy` will prompt for tool permissions (`request-review` or unset
 * default) rather than bypassing them (`always-proceed`).
 */
export function agyRequiresPermissionReview(policy?: AgyPolicy): boolean {
  return !BYPASS_PERMISSIONS.has(policy?.toolPermission ?? "");
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Default binary location used by the official Antigravity CLI installer. */
export function getDefaultAgyInstallPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(localAppData, "agy", "bin", "agy.exe");
  }
  return join(home, ".local", "bin", "agy");
}

function findAgyOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return undefined;
  const entries = rawPath.split(delimiter).filter(Boolean);
  const candidates =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim().toLowerCase())
          .filter(Boolean)
          .map((ext) => `agy${ext}`)
      : ["agy"];

  for (const dir of entries) {
    const cleanDir = dir.replace(/^"|"$/g, "");
    if (!cleanDir) continue;
    for (const name of candidates) {
      const candidate = join(cleanDir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

/** Whether `agy` is currently reachable via `PATH` without fallback resolution. */
export function isAgyOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  return Boolean(findAgyOnPath(env, platform));
}

/**
 * Resolve the executable to spawn for `agy`.
 *
 * Order:
 *  1. `PI_ANTIGRAVITY_AGY` override, when set
 *  2. `"agy"` when present on `PATH`
 *  3. The official installer's default location (`~/.local/bin/agy` or
 *     `%LOCALAPPDATA%\agy\bin\agy.exe`), so an in-session `/antigravity install`
 *     works immediately without restarting the shell
 *  4. `"agy"` fallback (lets normal ENOENT detection handle missing CLI)
 */
export function resolveAgyCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const override = env.PI_ANTIGRAVITY_AGY?.trim();
  if (override) return override;
  if (findAgyOnPath(env, platform)) return "agy";
  const defaultPath = getDefaultAgyInstallPath(platform, env, home);
  if (isExecutableFile(defaultPath, platform)) return defaultPath;
  return "agy";
}

function runCapture(
  command: string,
  args: string[],
  timeoutMs = DETECT_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish(null);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

function getAgySettingsPath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/** Read `agy`'s effective policy. Never modifies the file. */
export function readAgyPolicy(): AgyPolicy | undefined {
  const path = getAgySettingsPath();
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    return {
      toolPermission: typeof parsed.toolPermission === "string" ? parsed.toolPermission : undefined,
      agentMode: typeof parsed.agentMode === "string" ? parsed.agentMode : undefined,
      allowNonWorkspaceAccess:
        typeof parsed.allowNonWorkspaceAccess === "boolean" ? parsed.allowNonWorkspaceAccess : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Extract the version string from `agy --version` output. */
function parseVersion(output: string): string | undefined {
  const match = output.match(/(\d+\.\d+\.\d+)/);
  return match?.[1];
}

/**
 * Extract a clean single-line status message from `agy login --status` stdout,
 * stripping glog diagnostic lines and never reading stderr.
 */
function parseAuthStatusSummary(stdout: string): string | undefined {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[IWEF]\d{4}\s/.test(line));
  const summary = lines[0];
  if (!summary) return undefined;
  return summary.length > 160 ? `${summary.slice(0, 157)}...` : summary;
}

/**
 * Query authentication status through `agy login --status`.
 * Never inspects credential files or exposes raw stderr.
 */
export async function checkAgyAuthStatus(
  command: string = resolveAgyCommand(),
  signal?: AbortSignal
): Promise<AgyAuthStatus> {
  const result = await runCapture(command, ["login", "--status"], DETECT_TIMEOUT_MS, signal);
  if (result.code === null) {
    return { signedIn: false, supported: false };
  }
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    combined.includes("unknown flag") ||
    combined.includes("flag provided but not defined") ||
    combined.includes("usage of agy:") ||
    combined.includes("unknown command")
  ) {
    return { signedIn: false, supported: false };
  }
  if (result.code === 0) {
    return {
      signedIn: true,
      supported: true,
      summary: parseAuthStatusSummary(result.stdout),
    };
  }
  return {
    signedIn: false,
    supported: true,
    summary: parseAuthStatusSummary(result.stdout),
  };
}

/**
 * Detect the CLI, its capabilities, auth status, and the local policy that
 * governs whether approval requests reach us.
 */
export async function detectAgy(): Promise<AgyDetection> {
  const command = resolveAgyCommand();
  const detection: AgyDetection = {
    ok: false,
    command,
    supportsAcp: false,
    problems: [],
    warnings: [],
  };

  const version = await runCapture(command, ["--version"]);
  if (version.code !== 0 && !version.stdout && !version.stderr) {
    detection.problems.push(
      "Antigravity CLI ('agy') was not found. Run /antigravity setup (or /antigravity install) to install it."
    );
    return detection;
  }
  detection.version = parseVersion(version.stdout || version.stderr);

  const [acpHelp, auth] = await Promise.all([
    runCapture(command, ["acp", "--help"]),
    checkAgyAuthStatus(command),
  ]);

  const helpText = `${acpHelp.stdout}\n${acpHelp.stderr}`;
  detection.supportsAcp = acpHelp.code === 0 && helpText.includes("Agent Client Protocol");
  if (!detection.supportsAcp) {
    detection.warnings.push(
      "This Antigravity CLI does not advertise the ACP server; falling back to headless print mode."
    );
  }

  detection.auth = auth;
  if (auth.supported && !auth.signedIn) {
    detection.warnings.push(
      "Antigravity CLI is not signed in. Run /antigravity login to authenticate."
    );
  }

  detection.policy = readAgyPolicy();
  if (detection.policy) {
    if (BYPASS_PERMISSIONS.has(detection.policy.toolPermission ?? "")) {
      detection.warnings.push(
        `agy toolPermission is "${detection.policy.toolPermission}": Antigravity will run tools without asking, ` +
          "so no approval prompts will reach Pi. Set \"toolPermission\": \"request-review\" in " +
          "~/.gemini/antigravity-cli/settings.json to be asked."
      );
    }
    if (detection.policy.agentMode === "auto") {
      detection.warnings.push(
        'agy agentMode is "auto": workspace edits and sandboxed commands are auto-approved.'
      );
    }
    if (detection.policy.allowNonWorkspaceAccess === true) {
      detection.warnings.push(
        "agy allowNonWorkspaceAccess is enabled: Antigravity may read and write outside the workspace."
      );
    }
  }

  detection.ok = detection.problems.length === 0;
  return detection;
}
