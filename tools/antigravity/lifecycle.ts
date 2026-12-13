/**
 * Antigravity CLI lifecycle helpers: install, update, login, logout, and guided setup.
 *
 * Compliance boundaries (Google Antigravity Additional Terms):
 *  - Only invokes Google's official installer scripts and the unmodified `agy`
 *    CLI subcommands (`update`, `login`, `logout`). Never bundles or modifies
 *    the binary.
 *  - Requires explicit user confirmation (with a link to the Terms of Service)
 *    before downloading or installing `agy`, because downloading/installing
 *    binds the user to the Agreement.
 *  - Never reads, copies, stores, or refreshes `~/.gemini/antigravity-cli/`
 *    credentials, and never implements OAuth or multi-account pooling.
 *  - Remains disabled inside Discord/WhatsApp multi-user gateway child processes.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isGatewayChildProcess } from "./catalog.js";
import {
  checkAgyAuthStatus,
  detectAgy,
  getDefaultAgyInstallPath,
  isAgyOnPath,
  resolveAgyCommand,
} from "./detect.js";
import { closePipeProcess } from "./pipe.js";

export const AGY_TERMS_URL = "https://antigravity.google/terms/";
export const AGY_INSTALL_SH_URL = "https://antigravity.google/cli/install.sh";
export const AGY_INSTALL_PS1_URL = "https://antigravity.google/cli/install.ps1";

const FETCH_TIMEOUT_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 15_000;

export interface LifecycleResult {
  ok: boolean;
  cancelled?: boolean;
  /** Whether CLI state or authentication may have changed (triggers model refresh). */
  changed?: boolean;
  message: string;
  level?: "info" | "warning" | "error";
}

interface ChildExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

/** Whether the current environment looks remote or headless (browser launch unlikely to work). */
export function shouldPreferNoBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return true;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME) {
    return true;
  }
  return false;
}

function spawnInherited(command: string, args: string[], cwd?: string): Promise<ChildExitResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: ChildExitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ code: null, signal: null, spawnError: code || error.message });
    });
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}

function runCaptured(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string; spawnError?: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string; spawnError?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ code: null, stdout, stderr, spawnError: "timeout" });
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ code: null, stdout, stderr, spawnError: code || error.message });
    });
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

/**
 * Hand the terminal cleanly to an interactive child process (`agy` or its
 * official installer) and restore Pi's TUI unconditionally when it exits.
 *
 * Matches Pi's own external-editor pattern (`tui.stop()` -> async `spawn` ->
 * `tui.start()` + `tui.requestRender(true)`).
 */
async function runInteractiveCommand(
  ctx: ExtensionCommandContext,
  command: string,
  args: string[],
  banner?: string
): Promise<ChildExitResult> {
  if (ctx.hasUI) {
    return ctx.ui.custom<ChildExitResult>(async (tui, _theme, _kb, done) => {
      tui.stop();
      let result: ChildExitResult;
      try {
        if (banner) process.stdout.write(`\n${banner}\n\n`);
        result = await spawnInherited(command, args, ctx.cwd);
      } finally {
        tui.start();
        tui.requestRender(true);
      }
      done(result);
      return { render: () => [], invalidate: () => {} };
    });
  }
  if (banner) console.log(banner);
  return spawnInherited(command, args, ctx.cwd);
}

function formatExitFailure(label: string, exit: ChildExitResult): string {
  if (exit.spawnError) return `${label} could not start (${exit.spawnError}).`;
  if (exit.signal) return `${label} was interrupted (${exit.signal}).`;
  return `${label} exited with code ${exit.code ?? "unknown"}.`;
}

async function fetchOfficialInstallerScript(url: string): Promise<{ script?: string; error?: string }> {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { error: `Failed to download official installer (HTTP ${response.status}).` };
    }
    const script = await response.text();
    if (!script.trim()) {
      return { error: "Official installer script response was empty." };
    }
    return { script };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { error: `Failed to download official installer: ${detail}` };
  }
}

function isOffline(): boolean {
  return process.env.PI_OFFLINE !== undefined;
}

export interface InstallOptions {
  /** Non-interactive confirmation flag (`--accept-terms`). */
  acceptTerms?: boolean;
  /** Optional custom target directory forwarded to the official installer (`--dir`). */
  customDir?: string;
}

/**
 * Download and install the official, unmodified `agy` CLI using Google's
 * official bootstrapper script, after explicit user confirmation of the Terms.
 */
export async function installAgyCli(
  ctx: ExtensionCommandContext,
  options: InstallOptions = {}
): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }
  if (isOffline()) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity: cannot install `agy` while PI_OFFLINE is set.",
    };
  }

  const existing = await detectAgy();
  if (existing.ok && !options.customDir) {
    return {
      ok: true,
      changed: false,
      level: "info",
      message:
        `Antigravity CLI is already installed (${existing.command}${existing.version ? ` ${existing.version}` : ""}). ` +
        "Run /antigravity update to update it.",
    };
  }

  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return {
      ok: false,
      level: "error",
      message: `Antigravity CLI does not provide an automated installer for platform "${platform}".`,
    };
  }

  const installerUrl = platform === "win32" ? AGY_INSTALL_PS1_URL : AGY_INSTALL_SH_URL;
  const targetHint = options.customDir || getDefaultAgyInstallPath(platform);

  // Mandatory consent gate: downloading/installing binds the user to the Agreement.
  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      "Install Google Antigravity CLI",
      `Download and run Google's official installer (${installerUrl}) to install \`agy\` at ${targetHint}.\n\n` +
        `By downloading and installing the Antigravity CLI, you agree to the Google Antigravity Additional Terms of Service:\n${AGY_TERMS_URL}`
    );
    if (!confirmed) {
      return {
        ok: false,
        cancelled: true,
        level: "info",
        message: "Antigravity: installation cancelled.",
      };
    }
  } else if (!options.acceptTerms) {
    return {
      ok: false,
      level: "warning",
      message:
        `Downloading and installing the Antigravity CLI binds you to the Google Antigravity Terms of Service (${AGY_TERMS_URL}).\n` +
        "Run `/antigravity install` interactively to confirm, or pass `/antigravity install --accept-terms`.",
    };
  }

  const downloaded = await fetchOfficialInstallerScript(installerUrl);
  if (!downloaded.script) {
    return {
      ok: false,
      level: "error",
      message: `Antigravity: ${downloaded.error}`,
    };
  }

  const tempDir = mkdtempSync(join(tmpdir(), "pi-agy-install-"));
  const scriptName = platform === "win32" ? "install.ps1" : "install.sh";
  const scriptPath = join(tempDir, scriptName);

  try {
    writeFileSync(scriptPath, downloaded.script, { encoding: "utf-8", mode: 0o700 });

    const banner = `Installing Google Antigravity CLI via ${installerUrl}...`;
    let exit: ChildExitResult;
    if (platform === "win32") {
      const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
      if (options.customDir) psArgs.push("-dir", options.customDir);
      exit = await runInteractiveCommand(ctx, "powershell.exe", psArgs, banner);
      if (exit.spawnError === "ENOENT") {
        exit = await runInteractiveCommand(ctx, "pwsh", psArgs, banner);
      }
    } else {
      const shArgs = [scriptPath];
      if (options.customDir) shArgs.push("--dir", options.customDir);
      exit = await runInteractiveCommand(ctx, "bash", shArgs, banner);
    }

    if (exit.code !== 0) {
      return {
        ok: false,
        level: "error",
        message: `Antigravity: ${formatExitFailure("official installer", exit)}`,
      };
    }
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }

  const after = await detectAgy();
  if (!after.ok) {
    const customHint = options.customDir
      ? ` Add ${options.customDir} to PATH or set PI_ANTIGRAVITY_AGY to its agy binary.`
      : " Restart your shell or verify `agy` is on PATH.";
    return {
      ok: false,
      changed: true,
      level: "warning",
      message: `Antigravity: installer finished, but \`agy\` was not detected yet.${customHint}`,
    };
  }

  const pathNote = !isAgyOnPath()
    ? ` Using ${after.command} directly in this session (new terminals will pick up PATH).`
    : "";
  const authNote =
    after.auth?.supported && !after.auth.signedIn
      ? " Run /antigravity login to sign in."
      : "";
  return {
    ok: true,
    changed: true,
    level: "info",
    message:
      `Antigravity: installed \`agy\`${after.version ? ` ${after.version}` : ""}.${pathNote}${authNote}`,
  };
}

/** Update the installed `agy` CLI using its built-in `agy update` command. */
export async function updateAgyCli(ctx: ExtensionCommandContext): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }
  if (isOffline()) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity: cannot update `agy` while PI_OFFLINE is set.",
    };
  }

  const before = await detectAgy();
  if (!before.ok) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed. Run /antigravity install (or /antigravity setup) first.",
    };
  }

  // Close any idle ACP process before updating the binary on disk.
  closePipeProcess();

  const command = resolveAgyCommand();
  const exit = await runInteractiveCommand(ctx, command, ["update"], `Running \`${command} update\`...`);
  if (exit.code !== 0) {
    return {
      ok: false,
      level: "error",
      message: `Antigravity: ${formatExitFailure("`agy update`", exit)}`,
    };
  }

  const after = await detectAgy();
  const versionDetail =
    before.version && after.version && before.version !== after.version
      ? `updated ${before.version} -> ${after.version}`
      : after.version
        ? `up to date (${after.version})`
        : "update complete";

  return {
    ok: true,
    changed: true,
    level: "info",
    message: `Antigravity: \`agy\` ${versionDetail}.`,
  };
}

export interface LoginOptions {
  /** Explicitly pass `--no-browser` to `agy login`. */
  noBrowser?: boolean;
}

/**
 * Authenticate the official `agy` CLI by handing the terminal to `agy login`.
 * Pi never reads, stores, or inspects Antigravity OAuth tokens.
 */
export async function loginAgyCli(
  ctx: ExtensionCommandContext,
  options: LoginOptions = {}
): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }
  if (isOffline()) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity: cannot sign in while PI_OFFLINE is set.",
    };
  }

  const detection = await detectAgy();
  if (!detection.ok) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed. Run /antigravity install (or /antigravity setup) first.",
    };
  }

  if (!ctx.hasUI && !process.stdin.isTTY) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity: sign-in requires an interactive terminal. Run `/antigravity login` in Pi or `agy login --no-browser` in a shell.",
    };
  }

  let useNoBrowser = Boolean(options.noBrowser);
  if (!options.noBrowser && ctx.hasUI && shouldPreferNoBrowser()) {
    const noBrowserLabel = "Sign in without browser (paste authorization code) (Recommended)";
    const browserLabel = "Sign in with browser";
    const choice = await ctx.ui.select("Antigravity sign-in method", [noBrowserLabel, browserLabel]);
    if (choice === undefined) {
      return {
        ok: false,
        cancelled: true,
        level: "info",
        message: "Antigravity: sign-in cancelled.",
      };
    }
    useNoBrowser = choice === noBrowserLabel;
  }

  // Ensure any existing ACP process restarts with the new auth state.
  closePipeProcess();

  const command = resolveAgyCommand();
  const loginArgs = useNoBrowser ? ["login", "--no-browser"] : ["login"];
  const banner = `Running \`${command} ${loginArgs.join(" ")}\` (Pi will resume when sign-in completes)...`;
  const exit = await runInteractiveCommand(ctx, command, loginArgs, banner);

  if (exit.code !== 0) {
    return {
      ok: false,
      level: "error",
      message: `Antigravity: ${formatExitFailure("`agy login`", exit)}`,
    };
  }

  const status = await checkAgyAuthStatus(command);
  if (status.supported && !status.signedIn) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity: `agy login` exited, but CLI still reports not signed in.",
    };
  }

  return {
    ok: true,
    changed: true,
    level: "info",
    message: status.summary
      ? `Antigravity: ${status.summary}`
      : "Antigravity: signed in via `agy login`.",
  };
}

/** Sign out via `agy logout` and clear cached credentials owned by `agy`. */
export async function logoutAgyCli(ctx: ExtensionCommandContext): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }

  const detection = await detectAgy();
  if (!detection.ok) {
    return {
      ok: false,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed.",
    };
  }

  if (ctx.hasUI) {
    const confirmed = await ctx.ui.confirm(
      "Sign out of Antigravity",
      "Run `agy logout` to sign out and clear saved Antigravity CLI credentials?"
    );
    if (!confirmed) {
      return {
        ok: false,
        cancelled: true,
        level: "info",
        message: "Antigravity: sign-out cancelled.",
      };
    }
  }

  closePipeProcess();

  const command = resolveAgyCommand();
  const result = await runCaptured(command, ["logout"], LOGOUT_TIMEOUT_MS);
  if (result.code !== 0) {
    const reason = result.spawnError
      ? `could not start (${result.spawnError})`
      : `exited with code ${result.code ?? "unknown"}`;
    return {
      ok: false,
      level: "error",
      message: `Antigravity: \`agy logout\` ${reason}.`,
    };
  }

  return {
    ok: true,
    changed: true,
    level: "info",
    message: "Antigravity: signed out via `agy logout` and cleared cached virtual models.",
  };
}

export interface SetupOptions {
  acceptTerms?: boolean;
  noBrowser?: boolean;
  customDir?: string;
}

/**
 * Guided setup flow: install `agy` if missing (with ToS consent), sign in if
 * unauthenticated, and return ready so the caller refreshes virtual models.
 */
export async function setupAgyCli(
  ctx: ExtensionCommandContext,
  options: SetupOptions = {}
): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }

  let changed = false;
  let detection = await detectAgy();

  if (!detection.ok) {
    const installed = await installAgyCli(ctx, {
      acceptTerms: options.acceptTerms,
      customDir: options.customDir,
    });
    if (!installed.ok) return installed;
    changed = true;
    detection = await detectAgy();
    if (!detection.ok) {
      return {
        ok: false,
        changed,
        level: "warning",
        message: installed.message,
      };
    }
  }

  const auth = detection.auth ?? (await checkAgyAuthStatus(detection.command));
  if (!auth.signedIn) {
    if (!auth.supported && ctx.hasUI) {
      const shouldLogin = await ctx.ui.confirm(
        "Sign in to Antigravity",
        "Could not verify Antigravity sign-in status. Run `agy login` now?"
      );
      if (shouldLogin) {
        const loggedIn = await loginAgyCli(ctx, { noBrowser: options.noBrowser });
        if (!loggedIn.ok) return { ...loggedIn, changed: changed || loggedIn.changed };
        changed = true;
      }
    } else if (auth.supported) {
      const loggedIn = await loginAgyCli(ctx, { noBrowser: options.noBrowser });
      if (!loggedIn.ok) return { ...loggedIn, changed: changed || loggedIn.changed };
      changed = true;
    }
  }

  const finalStatus = await checkAgyAuthStatus(detection.command);
  const versionTag = detection.version ? ` ${detection.version}` : "";
  const authSummary = finalStatus.summary ? ` (${finalStatus.summary})` : "";
  return {
    ok: true,
    changed: true,
    level: "info",
    message: `Antigravity setup ready: \`agy\`${versionTag}${authSummary}.`,
  };
}
