/**
 * Locate the Antigravity CLI and read its effective local policy.
 *
 * `agy` owns authentication and its own settings file. We never write to it;
 * we only report what it currently says so the caller can warn when the
 * approval gate we offer would never be consulted.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgyDetection, AgyPolicy } from "./types.js";

const AGY_COMMAND = process.env.PI_ANTIGRAVITY_AGY || "agy";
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

function runCapture(
  command: string,
  args: string[],
  timeoutMs = DETECT_TIMEOUT_MS
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
 * Detect the CLI, its capabilities, and the local policy that governs whether
 * approval requests reach us.
 */
export async function detectAgy(): Promise<AgyDetection> {
  const detection: AgyDetection = {
    ok: false,
    command: AGY_COMMAND,
    supportsAcp: false,
    problems: [],
    warnings: [],
  };

  const version = await runCapture(AGY_COMMAND, ["--version"]);
  if (version.code !== 0 && !version.stdout && !version.stderr) {
    detection.problems.push(
      "Antigravity CLI ('agy') was not found. Install it and run `agy` once to sign in."
    );
    return detection;
  }
  detection.version = parseVersion(version.stdout || version.stderr);

  const acpHelp = await runCapture(AGY_COMMAND, ["acp", "--help"]);
  const helpText = `${acpHelp.stdout}\n${acpHelp.stderr}`;
  detection.supportsAcp = acpHelp.code === 0 && helpText.includes("Agent Client Protocol");
  if (!detection.supportsAcp) {
    detection.warnings.push(
      "This Antigravity CLI does not advertise the ACP server; falling back to headless print mode."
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
