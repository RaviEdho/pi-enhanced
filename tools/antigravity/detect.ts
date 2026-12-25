/**
 * Locate the Antigravity CLI and read its effective local policy.
 *
 * `agy` owns authentication and its own settings file. We never write to it
 * or inspect credential files; we only invoke `agy` itself and report its
 * current policy so the caller can warn when the approval gate would never be
 * consulted.
 */

import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import type { AntigravityToolPermission } from "../../ux/settings/types.ts";
import {
  getActiveAgyProfile,
  getActiveAgyProfileName,
  getAgyCliEnv,
  getAgyGeminiDir,
  parseAgyEmailFromAuthSummary,
  updateAgyProfileEmail,
} from "./profiles.ts";
import type { AgyAuthStatus, AgyDetection, AgyPolicy } from "./types.ts";

const DETECT_TIMEOUT_MS = 8000;
const PI_CLI_DIR_PREFIX = "pi-enhanced-";

/** Permissions presets that make `session/request_permission` a no-op. */
const BYPASS_PERMISSIONS = new Set(["always-proceed"]);

let cachedSupportsCliDirName: { command: string; supported: boolean } | undefined;
let cachedSupportsGeminiDir: { command: string; supported: boolean } | undefined;
let cachedSupportsSettingsFlag: { command: string; supported: boolean } | undefined;

/** Read Pi's configured default Antigravity tool permission (`request-review`, `always-proceed`, or `strict`). */
export function getConfiguredAgyToolPermission(): AntigravityToolPermission {
  return EnhancedSettingsStore.getInstance().get("antigravity.toolPermission");
}

/**
 * Whether `agy` will prompt for tool permissions (`request-review`, `strict`,
 * or unset default) rather than bypassing them (`always-proceed`).
 */
export function agyRequiresPermissionReview(policyOrPermission?: AgyPolicy | string): boolean {
  const permission =
    typeof policyOrPermission === "string"
      ? policyOrPermission
      : policyOrPermission?.toolPermission ?? "";
  return !BYPASS_PERMISSIONS.has(permission);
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

function findExecutableOnPath(
  commandName: string,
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
          .map((ext) => `${commandName}${ext}`)
      : [commandName];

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

function findAgyOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  return findExecutableOnPath("agy", env, platform);
}

/** Whether `agy` is currently reachable via `PATH` without fallback resolution. */
export function isAgyOnPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  return Boolean(findAgyOnPath(env, platform));
}

/** Whether an `agy` executable is available via override, `PATH`, or the official install location. */
export function isAgyInstalled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): boolean {
  const override = env.PI_ANTIGRAVITY_AGY?.trim();
  if (override) {
    if (override.includes("/") || override.includes("\\")) return isExecutableFile(override, platform);
    return Boolean(findExecutableOnPath(override, env, platform));
  }
  if (findAgyOnPath(env, platform)) return true;
  return isExecutableFile(getDefaultAgyInstallPath(platform, env, home), platform);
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
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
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

function getAgyAppDataDir(profileName?: string): string {
  return join(getAgyGeminiDir(profileName), "antigravity-cli");
}

function getAgySettingsPath(profileName?: string): string {
  return join(getAgyAppDataDir(profileName), "settings.json");
}

function readRawAgySettings(profileName?: string): Record<string, unknown> | undefined {
  const path = getAgySettingsPath(profileName);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Read `agy`'s effective local policy from the active (or given) profile's `settings.json`. Never modifies the file. */
export function readAgyPolicy(profileName?: string): AgyPolicy | undefined {
  const parsed = readRawAgySettings(profileName);
  if (!parsed) return undefined;
  return {
    toolPermission: typeof parsed.toolPermission === "string" ? parsed.toolPermission : undefined,
    agentMode: typeof parsed.agentMode === "string" ? parsed.agentMode : undefined,
    allowNonWorkspaceAccess:
      typeof parsed.allowNonWorkspaceAccess === "boolean" ? parsed.allowNonWorkspaceAccess : undefined,
  };
}

/**
 * Prepare a Pi-managed CLI settings subdirectory under `~/.gemini/antigravity-cli/`
 * for `agy acp --cli_dir_name`.
 *
 * Mirrors the user's non-`toolPermission` keys from `~/.gemini/antigravity-cli/settings.json`
 * (read-only) so allow/ask/deny rules, sandbox settings, and provider config stay intact,
 * while enforcing Pi's configured `toolPermission` without modifying `agy`'s own settings file.
 */
export function prepareAgyCliDir(toolPermission: AntigravityToolPermission): string | undefined {
  const cliDirName = `${PI_CLI_DIR_PREFIX}${toolPermission}`;
  const cliDirPath = join(getAgyAppDataDir(), cliDirName);
  const targetPath = join(cliDirPath, "settings.json");
  const base = readRawAgySettings();
  const merged: Record<string, unknown> = {
    ...(base ?? {}),
    toolPermission,
  };
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;

  try {
    if (existsSync(targetPath)) {
      try {
        if (readFileSync(targetPath, "utf-8") === serialized) {
          return cliDirName;
        }
      } catch {
        // Rewrite if existing file cannot be read.
      }
    }
    mkdirSync(cliDirPath, { recursive: true, mode: 0o700 });
    const tmpPath = join(cliDirPath, `.settings.${process.pid}.${Date.now()}.tmp`);
    try {
      writeFileSync(tmpPath, serialized, { encoding: "utf-8", mode: 0o600 });
      renameSync(tmpPath, targetPath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      writeFileSync(targetPath, serialized, { encoding: "utf-8", mode: 0o600 });
    }
    return cliDirName;
  } catch {
    return undefined;
  }
}

/** Return cached `--cli_dir_name` support from an earlier probe, if available. */
export function getCachedAgySupportsCliDirName(command: string = resolveAgyCommand()): boolean | undefined {
  return cachedSupportsCliDirName?.command === command ? cachedSupportsCliDirName.supported : undefined;
}

/** Check whether `agy acp` advertises `--cli_dir_name` (cached per resolved command). */
export async function supportsAgyCliDirName(command: string = resolveAgyCommand()): Promise<boolean> {
  if (cachedSupportsCliDirName?.command === command) {
    return cachedSupportsCliDirName.supported;
  }
  const acpHelp = await runCapture(command, ["acp", "--help"]);
  const helpText = `${acpHelp.stdout}\n${acpHelp.stderr}`;
  const supported = acpHelp.code === 0 && helpText.includes("--cli_dir_name");
  cachedSupportsCliDirName = { command, supported };
  cachedSupportsGeminiDir = { command, supported: acpHelp.code === 0 && helpText.includes("--gemini-dir") };
  return supported;
}

/** Check whether `agy acp` advertises `--gemini-dir` (cached per resolved command). */
export async function supportsAgyGeminiDir(command: string = resolveAgyCommand()): Promise<boolean> {
  if (cachedSupportsGeminiDir?.command === command) {
    return cachedSupportsGeminiDir.supported;
  }
  const acpHelp = await runCapture(command, ["acp", "--help"]);
  const helpText = `${acpHelp.stdout}\n${acpHelp.stderr}`;
  const supported = acpHelp.code === 0 && helpText.includes("--gemini-dir");
  cachedSupportsGeminiDir = { command, supported };
  cachedSupportsCliDirName = { command, supported: acpHelp.code === 0 && helpText.includes("--cli_dir_name") };
  return supported;
}

/** Check whether `agy` advertises `--settings` for headless print mode (cached per resolved command). */
export async function supportsAgySettingsFlag(command: string = resolveAgyCommand()): Promise<boolean> {
  if (cachedSupportsSettingsFlag?.command === command) {
    return cachedSupportsSettingsFlag.supported;
  }
  const help = await runCapture(command, ["--help"]);
  const helpText = `${help.stdout}\n${help.stderr}`;
  const supported = help.code === 0 && helpText.includes("--settings");
  cachedSupportsSettingsFlag = { command, supported };
  return supported;
}

export interface AcpLaunchConfig {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve `agy acp` arguments and spawn environment for the active profile and
 * configured `toolPermission`.
 *
 * Non-default profiles use `--gemini-dir <profile>/.gemini` while keeping real
 * `HOME` intact so agent tools (`git`, `ssh`, `npm`) keep working normally.
 * Falls back to `HOME` isolation only on older `agy` builds lacking `--gemini-dir`.
 */
export async function resolveAcpLaunchConfig(
  toolPermission?: AntigravityToolPermission,
  command: string = resolveAgyCommand()
): Promise<AcpLaunchConfig> {
  const args = ["acp"];
  let env: NodeJS.ProcessEnv | undefined;
  const activeProfile = getActiveAgyProfile();

  if (!activeProfile.isDefault) {
    mkdirSync(activeProfile.geminiDir, { recursive: true, mode: 0o700 });
    if (await supportsAgyGeminiDir(command)) {
      args.push("--gemini-dir", activeProfile.geminiDir);
    } else {
      env = getAgyCliEnv(activeProfile.name);
    }
  }

  if (toolPermission !== undefined) {
    if (await supportsAgyCliDirName(command)) {
      const cliDirName = prepareAgyCliDir(toolPermission);
      if (cliDirName) args.push("--cli_dir_name", cliDirName);
    }
  }

  return { command, args, env };
}

/** Build `agy acp` spawn arguments honoring Pi's configured `toolPermission` when supported. */
export async function resolveAcpArgsForToolPermission(
  toolPermission: AntigravityToolPermission = getConfiguredAgyToolPermission(),
  command: string = resolveAgyCommand()
): Promise<string[]> {
  return (await resolveAcpLaunchConfig(toolPermission, command)).args;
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
  signal?: AbortSignal,
  profileName?: string
): Promise<AgyAuthStatus> {
  const targetProfile = profileName ?? getActiveAgyProfileName();
  const result = await runCapture(
    command,
    ["login", "--status"],
    DETECT_TIMEOUT_MS,
    signal,
    getAgyCliEnv(targetProfile)
  );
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
  const summary = parseAuthStatusSummary(result.stdout);
  if (result.code === 0) {
    const email = parseAgyEmailFromAuthSummary(summary);
    if (email) updateAgyProfileEmail(targetProfile, email);
    return {
      signedIn: true,
      supported: true,
      summary,
    };
  }
  updateAgyProfileEmail(targetProfile, undefined);
  return {
    signedIn: false,
    supported: true,
    summary,
  };
}

/**
 * Detect the CLI, its capabilities, auth status, and the local policy that
 * governs whether approval requests reach us.
 */
export async function detectAgy(profileName?: string): Promise<AgyDetection> {
  const targetProfile = profileName ?? getActiveAgyProfileName();
  const command = resolveAgyCommand();
  const detection: AgyDetection = {
    ok: false,
    command,
    profile: targetProfile,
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
    checkAgyAuthStatus(command, undefined, targetProfile),
  ]);

  const helpText = `${acpHelp.stdout}\n${acpHelp.stderr}`;
  detection.supportsAcp = acpHelp.code === 0 && helpText.includes("Agent Client Protocol");
  detection.supportsCliDirName = acpHelp.code === 0 && helpText.includes("--cli_dir_name");
  detection.supportsGeminiDir = acpHelp.code === 0 && helpText.includes("--gemini-dir");
  cachedSupportsCliDirName = { command, supported: detection.supportsCliDirName };
  cachedSupportsGeminiDir = { command, supported: detection.supportsGeminiDir };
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

  detection.policy = readAgyPolicy(targetProfile);
  const configuredToolPermission = getConfiguredAgyToolPermission();
  detection.configuredToolPermission = configuredToolPermission;
  const globalToolPermission = detection.policy?.toolPermission ?? "request-review";
  const effectiveToolPermission = detection.supportsCliDirName
    ? configuredToolPermission
    : globalToolPermission;
  detection.effectiveToolPermission = effectiveToolPermission;

  if (detection.supportsAcp && !detection.supportsCliDirName && configuredToolPermission !== globalToolPermission) {
    detection.warnings.push(
      `Installed agy does not support --cli_dir_name; Pi's antigravity.toolPermission ("${configuredToolPermission}") ` +
        `cannot override ~/.gemini/antigravity-cli/settings.json ("${globalToolPermission}").`
    );
  }

  if (BYPASS_PERMISSIONS.has(effectiveToolPermission)) {
    if (detection.supportsCliDirName) {
      detection.warnings.push(
        `Antigravity tool permission is "${effectiveToolPermission}": Antigravity will run tools without asking, ` +
          'so no approval prompts will reach Pi. Set antigravity.toolPermission to "request-review" or "strict" ' +
          "in /settings-enhanced (or /antigravity permission) to be asked."
      );
    } else {
      detection.warnings.push(
        `agy toolPermission is "${effectiveToolPermission}": Antigravity will run tools without asking, ` +
          'so no approval prompts will reach Pi. Set "toolPermission": "request-review" in ' +
          "~/.gemini/antigravity-cli/settings.json to be asked."
      );
    }
  }

  if (detection.policy) {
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
