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
 *
 * All interactive TUI flows (`install`, `update`, `login`) run their official
 * subprocesses over piped stdio inside Pi's native TUI dialogs so Pi never
 * suspends the terminal (`tui.stop()`) or flashes an external shell.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { isGatewayChildProcess } from "./catalog.js";
import {
  checkAgyAuthStatus,
  detectAgy,
  getDefaultAgyInstallPath,
  isAgyOnPath,
  resolveAgyCommand,
} from "./detect.js";
import {
  AgyFlowHost,
  AgyLoginDialog,
  AgyProgressDialog,
  confirmAgyPrompt,
  createAgyInputView,
  createAgySelectorView,
  extractInstallerError,
  formatInstallPromptBody,
  parseLoginOutput,
  parseProgressLine,
  type AgyConfirmContent,
  type AgyFlowView,
  type AgyProgressDialogOptions,
} from "./lifecycle-ui.js";
import { closePipeProcess } from "./pipe.js";
import { getActiveAgyProfileName, getAgyCliEnv, updateAgyProfileEmail } from "./profiles.js";
import type { AgyAuthStatus, AgyDetection } from "./types.js";

export const AGY_TERMS_URL = "https://antigravity.google/terms/";
export const AGY_INSTALL_SH_URL = "https://antigravity.google/cli/install.sh";
export const AGY_INSTALL_PS1_URL = "https://antigravity.google/cli/install.ps1";

const FETCH_TIMEOUT_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 15_000;
const MAX_CAPTURED_BYTES = 32_768;
const KILL_GRACE_MS = 1_500;
const LIFECYCLE_STATUS_KEY = "antigravity-lifecycle";

export interface LifecycleResult {
  ok: boolean;
  cancelled?: boolean;
  /** Whether CLI state or authentication may have changed (triggers model refresh). */
  changed?: boolean;
  /** Verified auth status summary from `agy login --status`, when available. */
  authSummary?: string;
  /** Latest verified CLI detection snapshot produced during this lifecycle flow. */
  detection?: AgyDetection;
  message: string;
  level?: "info" | "warning" | "error";
}

export interface PostAuthStep {
  /** Progress label shown inside the login/setup dialog while the step runs. */
  message: string;
  /** Optional progress sink used on non-TUI hosts (e.g. `/login` `interaction.notify`). */
  onNonTuiProgress?: (message: string) => void;
  /** Async post-auth task (e.g. discovering virtual models). */
  run: (signal: AbortSignal) => Promise<void>;
}

interface ChildExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
  cancelled?: boolean;
  stderr?: string;
}

interface LoginProcessResult extends ChildExitResult {
  submittedCode?: boolean;
  authStatus?: AgyAuthStatus;
  afterAuthRan?: boolean;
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

export function canUseCustomTui(ctx: ExtensionContext): boolean {
  return ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui.custom === "function";
}

function appendBounded(current: string, chunk: string, limit = MAX_CAPTURED_BYTES): string {
  if (current.length >= limit) return current;
  const remaining = limit - current.length;
  return chunk.length <= remaining ? current + chunk : current + chunk.slice(0, remaining);
}

/** Gracefully stop a child process, escalating to SIGKILL if it does not exit promptly. */
function terminateChild(
  child: ChildProcess,
  preferredSignal: NodeJS.Signals = process.platform === "win32" ? "SIGTERM" : "SIGINT"
): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      child.kill();
    } else {
      child.kill(preferredSignal);
    }
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, KILL_GRACE_MS);
  timer.unref?.();
  child.once("close", () => clearTimeout(timer));
}

function spawnInherited(
  command: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv
): Promise<ChildExitResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: ChildExitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: "inherit",
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ code: null, signal: null, spawnError: code || error.message });
    });
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}

function spawnPipedCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
    captureStderr?: boolean;
  } = {}
): Promise<ChildExitResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ code: null, signal: null, cancelled: true });
      return;
    }

    let settled = false;
    let cancelled = false;
    let stdoutLineBuf = "";
    let stderr = "";

    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const onAbort = () => {
      cancelled = true;
      terminateChild(child, "SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (result: ChildExitResult) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (stdoutLineBuf.trim()) {
        options.onStdoutLine?.(stdoutLineBuf);
        stdoutLineBuf = "";
      }
      resolve({
        ...result,
        cancelled: result.cancelled || cancelled,
        stderr: options.captureStderr ? stderr : undefined,
      });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutLineBuf += chunk;
      const parts = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = parts.pop() ?? "";
      for (const line of parts) {
        options.onStdoutLine?.(line);
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (options.captureStderr) {
        stderr = appendBounded(stderr, chunk);
      }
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
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  cancelled?: boolean;
}> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", cancelled: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const onAbort = () => {
      terminateChild(child);
      finish({ code: null, stdout, stderr, cancelled: true });
    };
    const finish = (result: {
      code: number | null;
      stdout: string;
      stderr: string;
      spawnError?: string;
      cancelled?: boolean;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ code: null, stdout, stderr, spawnError: "timeout" });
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
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ code: null, stdout, stderr, spawnError: code || error.message });
    });
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

export interface ProgressHooks {
  setStep: (message: string) => void;
  addCompleted: (message: string) => void;
  signal: AbortSignal;
}

interface TuiFlowLoginOptions {
  afterAuth?: PostAuthStep;
  completedSteps?: string[];
  profileName?: string;
}

/**
 * Multi-step TUI dialog session backed by a single `ctx.ui.custom` `AgyFlowHost`.
 *
 * Every stage (menu -> confirm -> progress -> selector -> login -> post-auth
 * discovery -> menu) swaps views inside the same mounted component, keeping
 * the user continuously in the TUI dialog without ever closing back to the
 * editor between steps.
 */
export interface TuiFlowSession {
  readonly tui: TUI;
  readonly theme: Theme;
  readonly keybindings: KeybindingsManager;
  readonly aborted: boolean;
  showView<R>(createView: (done: (value: R) => void) => AgyFlowView, cancelValue: R): Promise<R>;
  confirm(content: AgyConfirmContent): Promise<boolean>;
  select(
    title: string,
    options: string[],
    renderDescription?: (theme: Theme) => string
  ): Promise<string | undefined>;
  input(
    title: string,
    placeholder: string,
    options?: {
      description?: string;
      validate?: (value: string) => string | undefined;
    }
  ): Promise<string | undefined>;
  runProgress<R>(
    title: string,
    initialMessage: string,
    task: (hooks: ProgressHooks) => Promise<R>,
    dialogOptions?: AgyProgressDialogOptions
  ): Promise<R>;
  runLogin(
    command: string,
    loginArgs: string[],
    expectManual: boolean,
    options?: TuiFlowLoginOptions
  ): Promise<LoginProcessResult>;
}

export interface TuiFlowOptions {
  signal?: AbortSignal;
  blocked?: NonNullable<Parameters<ExtensionContext["ui"]["custom"]>[1]>["blocked"];
}

function withUpdatedAuth(detection: AgyDetection, auth: AgyAuthStatus): AgyDetection {
  const warnings = detection.warnings.filter(
    (warning) => !warning.toLowerCase().includes("not signed in")
  );
  if (auth.supported && !auth.signedIn) {
    warnings.push("Antigravity CLI is not signed in. Run /antigravity login to authenticate.");
  }
  return {
    ...detection,
    auth,
    warnings,
  };
}

/**
 * Run a multi-step interactive lifecycle flow inside one persistent TUI dialog.
 */
export async function runInTuiFlow<T>(
  ctx: ExtensionContext,
  runner: (flow: TuiFlowSession) => Promise<T>,
  options: TuiFlowOptions = {}
): Promise<T> {
  const outcome = await ctx.ui.custom<{ ok: true; value: T } | { ok: false; error: unknown }>(
    (tui, theme, keybindings, done) => {
      let finished = false;
      let flowAborted = Boolean(options.signal?.aborted);
      let activeAbort: (() => void) | undefined;

      const triggerFlowAbort = () => {
        if (flowAborted || finished) return;
        flowAborted = true;
        activeAbort?.();
      };

      const onExternalAbort = () => triggerFlowAbort();
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });

      const cleanupSignal = () => {
        options.signal?.removeEventListener("abort", onExternalAbort);
      };

      const host = new AgyFlowHost(tui, () => {
        if (!finished) {
          triggerFlowAbort();
        }
      });

      const showView = <R>(
        createView: (resolveView: (value: R) => void) => AgyFlowView,
        cancelValue: R
      ): Promise<R> => {
        if (flowAborted) {
          return Promise.resolve(cancelValue);
        }
        return new Promise<R>((resolve) => {
          let settled = false;
          const finish = (value: R) => {
            if (settled) return;
            settled = true;
            if (activeAbort === cancel) activeAbort = undefined;
            resolve(value);
          };
          const cancel = () => finish(cancelValue);
          activeAbort = cancel;
          const view = createView(finish);
          host.setView(view);
        });
      };

      const runSelectorStep = <R>(
        title: string,
        choices: string[],
        mapChoice: (choice: string) => R,
        cancelValue: R,
        description?: string
      ): Promise<R> =>
        showView(
          (finish) =>
            createAgySelectorView(
              tui,
              title,
              choices,
              (choice) => finish(mapChoice(choice)),
              () => finish(cancelValue),
              { description, keybindings }
            ),
          cancelValue
        );

      const flow: TuiFlowSession = {
        tui,
        theme,
        keybindings,
        get aborted() {
          return flowAborted;
        },
        showView,
        confirm(content) {
          const description = content.renderBody
            ? content.renderBody(theme)
            : theme.fg("muted", content.plainBody);
          return runSelectorStep(
            content.title,
            ["Yes", "No"],
            (choice) => choice === "Yes",
            false,
            description
          );
        },
        select(title, choices, renderDescription) {
          const description = renderDescription ? renderDescription(theme) : undefined;
          return runSelectorStep(title, choices, (choice) => choice, undefined, description);
        },
        input(title, placeholder, inputOptions) {
          return showView<string | undefined>(
            (finish) =>
              createAgyInputView(
                tui,
                theme,
                title,
                placeholder,
                (value) => {
                  const err = inputOptions?.validate?.(value);
                  if (err) return err;
                  finish(value);
                  return undefined;
                },
                () => finish(undefined),
                { description: inputOptions?.description, keybindings }
              ),
            undefined
          );
        },
        async runProgress(title, initialMessage, task, dialogOptions) {
          const controller = new AbortController();
          if (flowAborted) {
            controller.abort();
          }
          let stepFinished = false;
          const abortStep = () => {
            if (!stepFinished) controller.abort();
          };
          activeAbort = abortStep;
          const dialog = new AgyProgressDialog(
            tui,
            theme,
            title,
            initialMessage,
            abortStep,
            keybindings,
            abortStep,
            dialogOptions
          );
          host.setView(dialog);
          try {
            return await task({
              setStep: (message) => dialog.setStep(message),
              addCompleted: (message) => dialog.addCompleted(message),
              signal: controller.signal,
            });
          } finally {
            stepFinished = true;
            if (activeAbort === abortStep) activeAbort = undefined;
          }
        },
        runLogin(command, loginArgs, expectManual, loginOpts = {}) {
          if (flowAborted) {
            return Promise.resolve({ code: null, signal: null, cancelled: true });
          }
          return new Promise<LoginProcessResult>((resolve) => {
            let settled = false;
            let cancelled = false;
            let submittedCode = false;
            let phase: "login" | "verifying" | "post-auth" = "login";
            let postAuthController: AbortController | undefined;
            let stdoutBuf = "";

            const child = spawn(command, loginArgs, {
              cwd: ctx.cwd,
              env: getAgyCliEnv(loginOpts.profileName),
              stdio: ["pipe", "pipe", "pipe"],
            });

            const finish = (result: LoginProcessResult) => {
              if (settled) return;
              settled = true;
              if (activeAbort === abortLogin) activeAbort = undefined;
              resolve({
                ...result,
                cancelled: result.cancelled || cancelled,
                submittedCode,
              });
            };

            const cancelFromUser = () => {
              if (settled) return;
              if (phase === "post-auth") {
                postAuthController?.abort();
                return;
              }
              cancelled = true;
              if (phase === "login") {
                terminateChild(child, "SIGINT");
              } else {
                // User cancelled during post-exit status verification; settle immediately.
                finish({ code: null, signal: null, cancelled: true });
              }
            };

            const abortLogin = () => {
              if (settled) return;
              if (phase === "post-auth") {
                postAuthController?.abort();
                return;
              }
              cancelled = true;
              if (phase === "login") {
                terminateChild(child, "SIGINT");
              } else {
                finish({ code: null, signal: null, cancelled: true });
              }
            };

            activeAbort = abortLogin;

            const dialog = new AgyLoginDialog(
              tui,
              theme,
              (code) => {
                if (settled || cancelled || phase !== "login") return;
                submittedCode = true;
                try {
                  child.stdin?.write(`${code}\n`);
                  child.stdin?.end();
                } catch {
                  // Process may have exited already; close handler will settle.
                }
              },
              cancelFromUser,
              keybindings,
              abortLogin,
              { completedSteps: loginOpts.completedSteps }
            );
            host.setView(dialog);

            child.stdout?.setEncoding("utf8");
            child.stdout?.on("data", (chunk: string) => {
              if (settled || cancelled || phase !== "login") return;
              stdoutBuf = appendBounded(stdoutBuf, chunk);
              const signals = parseLoginOutput(stdoutBuf);
              if (signals.requestsCode || (expectManual && signals.url)) {
                dialog.showManualPrompt(signals.url, signals.manualFallbackNote);
              } else if (signals.url) {
                dialog.showBrowserWaiting(signals.url);
              }
            });

            // Drain stderr without retaining or logging it (may contain identity material).
            child.stderr?.resume();

            child.stdin?.on("error", () => {
              // Ignore EPIPE if child closed stdin early.
            });

            child.on("error", (error) => {
              const code = (error as NodeJS.ErrnoException).code;
              finish({ code: null, signal: null, spawnError: code || error.message });
            });

            child.on("close", (code, signal) => {
              if (settled) return;
              if (cancelled || code !== 0) {
                finish({ code, signal });
                return;
              }

              // Keep the login dialog open across auth verification and post-auth setup
              // (such as model discovery) so there is no editor flash or footer status.
              phase = "verifying";
              dialog.showSubmitting("Completing Antigravity sign-in...");

              void (async () => {
                const authStatus = await checkAgyAuthStatus(command, undefined, loginOpts.profileName);
                if (settled || cancelled) return;
                if (authStatus.supported && !authStatus.signedIn) {
                  finish({ code, signal, authStatus, afterAuthRan: false });
                  return;
                }

                if (!loginOpts.afterAuth) {
                  finish({ code, signal, authStatus, afterAuthRan: false });
                  return;
                }

                phase = "post-auth";
                postAuthController = new AbortController();
                dialog.showPostAuth(loginOpts.afterAuth.message);
                try {
                  await loginOpts.afterAuth.run(postAuthController.signal);
                } catch {
                  // Post-auth tasks (e.g. model discovery) must not fail a completed sign-in.
                }
                finish({ code, signal, authStatus, afterAuthRan: true });
              })();
            });
          });
        },
      };

      void runner(flow).then(
        (value) => {
          finished = true;
          cleanupSignal();
          done({ ok: true, value });
        },
        (error) => {
          finished = true;
          cleanupSignal();
          triggerFlowAbort();
          done({ ok: false, error });
        }
      );

      return host;
    },
    options.blocked ? { blocked: options.blocked } : undefined
  );

  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * Run a background install/update task inside Pi's bordered progress dialog
 * without ever suspending the TUI, with status-bar / headless fallbacks.
 */
async function runWithProgress<T>(
  ctx: ExtensionContext,
  title: string,
  initialMessage: string,
  task: (hooks: ProgressHooks) => Promise<T>,
  dialogOptions?: AgyProgressDialogOptions
): Promise<T> {
  if (canUseCustomTui(ctx)) {
    return runInTuiFlow(ctx, (flow) => flow.runProgress(title, initialMessage, task, dialogOptions));
  }

  const controller = new AbortController();
  if (ctx.hasUI) {
    ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, initialMessage);
  }
  try {
    return await task({
      setStep: (message) => {
        if (ctx.hasUI) ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, message);
      },
      addCompleted: (message) => {
        if (ctx.hasUI) ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, message);
      },
      signal: controller.signal,
    });
  } finally {
    if (ctx.hasUI) {
      ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, undefined);
    }
  }
}

function formatExitFailure(label: string, exit: ChildExitResult): string {
  if (exit.spawnError) return `${label} could not start (${exit.spawnError}).`;
  if (exit.signal) return `${label} was interrupted (${exit.signal}).`;
  return `${label} exited with code ${exit.code ?? "unknown"}.`;
}

async function fetchOfficialInstallerScript(
  url: string,
  signal?: AbortSignal
): Promise<{ script?: string; error?: string; cancelled?: boolean }> {
  try {
    const fetchSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
      : AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetch(url, {
      redirect: "follow",
      signal: fetchSignal,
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
    if (signal?.aborted) {
      return { cancelled: true };
    }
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
  /** Optional pre-computed detection result to avoid duplicate `detectAgy()` calls. */
  initialDetection?: AgyDetection;
  /** Optional existing TUI flow session so install stays inside the caller's dialog. */
  flow?: TuiFlowSession;
  /** Optional external abort signal (e.g. from `/login`). */
  signal?: AbortSignal;
}

interface InstallCoreOutcome {
  result: LifecycleResult;
  detection?: AgyDetection;
  installedLabel?: string;
}

async function runInstallCore(
  ctx: ExtensionContext,
  options: InstallOptions,
  existing: AgyDetection,
  flow?: TuiFlowSession
): Promise<InstallCoreOutcome> {
  if (existing.ok && !options.customDir) {
    return {
      detection: existing,
      result: {
        ok: true,
        changed: false,
        detection: existing,
        level: "info",
        message:
          `Antigravity CLI is already installed (${existing.command}${existing.version ? ` ${existing.version}` : ""}). ` +
          "Run /antigravity update to update it.",
      },
    };
  }

  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return {
      result: {
        ok: false,
        level: "error",
        message: `Antigravity CLI does not provide an automated installer for platform "${platform}".`,
      },
    };
  }

  const installerUrl = platform === "win32" ? AGY_INSTALL_PS1_URL : AGY_INSTALL_SH_URL;
  const targetHint = options.customDir || getDefaultAgyInstallPath(platform);

  // Mandatory consent gate: downloading/installing binds the user to the Agreement.
  if (ctx.hasUI) {
    const confirmContent: AgyConfirmContent = {
      title: "Install Google Antigravity CLI",
      plainBody: formatInstallPromptBody(installerUrl, targetHint, AGY_TERMS_URL),
      renderBody: (theme) => formatInstallPromptBody(installerUrl, targetHint, AGY_TERMS_URL, theme),
    };
    const confirmed = flow
      ? await flow.confirm(confirmContent)
      : await confirmAgyPrompt(ctx, confirmContent);
    if (!confirmed) {
      return {
        result: {
          ok: false,
          cancelled: true,
          level: "info",
          message: "Antigravity: installation cancelled.",
        },
      };
    }
  } else if (!options.acceptTerms) {
    return {
      result: {
        ok: false,
        level: "warning",
        message:
          `Downloading and installing the Antigravity CLI binds you to the Google Antigravity Terms of Service (${AGY_TERMS_URL}).\n` +
          "Run `/antigravity install` interactively to confirm, or pass `/antigravity install --accept-terms`.",
      },
    };
  }

  type InstallStepResult =
    | { status: "ok"; detection: AgyDetection }
    | { status: "cancelled"; changed: boolean; detection?: AgyDetection }
    | { status: "error"; message: string };

  const runInstallTask = async (hooks: ProgressHooks): Promise<InstallStepResult> => {
    const downloaded = await fetchOfficialInstallerScript(installerUrl, hooks.signal);
    if (downloaded.cancelled || hooks.signal.aborted) {
      return { status: "cancelled", changed: false };
    }
    if (!downloaded.script) {
      return { status: "error", message: `Antigravity: ${downloaded.error}` };
    }

    hooks.addCompleted("Downloaded official installer");
    hooks.setStep("Starting official installer...");

    const tempDir = mkdtempSync(join(tmpdir(), "pi-agy-install-"));
    const scriptName = platform === "win32" ? "install.ps1" : "install.sh";
    const scriptPath = join(tempDir, scriptName);

    try {
      writeFileSync(scriptPath, downloaded.script, { encoding: "utf-8", mode: 0o700 });

      const onStdoutLine = (line: string) => {
        const parsed = parseProgressLine(line);
        if (parsed.kind === "done") hooks.addCompleted(parsed.text);
        else if (parsed.kind === "step") hooks.setStep(parsed.text);
      };

      let exit: ChildExitResult;
      if (platform === "win32") {
        const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
        if (options.customDir) psArgs.push("-dir", options.customDir);
        exit = await spawnPipedCommand("powershell.exe", psArgs, {
          cwd: ctx.cwd,
          signal: hooks.signal,
          onStdoutLine,
          captureStderr: true,
        });
        if (exit.spawnError === "ENOENT" && !hooks.signal.aborted) {
          exit = await spawnPipedCommand("pwsh", psArgs, {
            cwd: ctx.cwd,
            signal: hooks.signal,
            onStdoutLine,
            captureStderr: true,
          });
        }
      } else {
        const shArgs = [scriptPath];
        if (options.customDir) shArgs.push("--dir", options.customDir);
        exit = await spawnPipedCommand("bash", shArgs, {
          cwd: ctx.cwd,
          signal: hooks.signal,
          onStdoutLine,
          captureStderr: true,
        });
      }

      if (exit.cancelled || hooks.signal.aborted) {
        return { status: "cancelled", changed: false };
      }
      if (exit.code !== 0) {
        const detail = exit.stderr ? extractInstallerError(exit.stderr) : undefined;
        return {
          status: "error",
          message: detail
            ? `Antigravity: official installer failed — ${detail}`
            : `Antigravity: ${formatExitFailure("official installer", exit)}`,
        };
      }

      // Verify installation while keeping the progress dialog open so the user
      // is never dropped out to the editor before the next step begins.
      hooks.setStep("Verifying installation...");
      const after = await detectAgy();
      if (hooks.signal.aborted) {
        return { status: "cancelled", changed: true, detection: after.ok ? after : undefined };
      }
      return { status: "ok", detection: after };
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  };

  const installOutcome = flow
    ? await flow.runProgress(
        "Install Google Antigravity CLI",
        "Downloading official installer...",
        runInstallTask
      )
    : await runWithProgress(
        ctx,
        "Install Google Antigravity CLI",
        "Downloading official installer...",
        runInstallTask
      );

  if (installOutcome.status === "cancelled") {
    return {
      detection: installOutcome.detection,
      result: {
        ok: false,
        cancelled: true,
        changed: installOutcome.changed,
        detection: installOutcome.detection,
        level: "info",
        message: "Antigravity: installation cancelled.",
      },
    };
  }
  if (installOutcome.status === "error") {
    return {
      result: {
        ok: false,
        level: "error",
        message: installOutcome.message,
      },
    };
  }

  const after = installOutcome.detection;
  if (!after.ok) {
    const customHint = options.customDir
      ? ` Add ${options.customDir} to PATH or set PI_ANTIGRAVITY_AGY to its agy binary.`
      : " Restart your shell or verify `agy` is on PATH.";
    return {
      detection: after,
      result: {
        ok: false,
        changed: true,
        detection: after,
        level: "warning",
        message: `Antigravity: installer finished, but \`agy\` was not detected yet.${customHint}`,
      },
    };
  }

  const pathNote = !isAgyOnPath()
    ? ` Using ${after.command} directly in this session (new terminals will pick up PATH).`
    : "";
  const authNote =
    after.auth?.supported && !after.auth.signedIn
      ? " Run /antigravity login to sign in."
      : "";
  const installedLabel = after.version
    ? `Installed Antigravity CLI (${after.version})`
    : "Installed Antigravity CLI";
  return {
    detection: after,
    installedLabel,
    result: {
      ok: true,
      changed: true,
      detection: after,
      level: "info",
      message:
        `Antigravity: installed \`agy\`${after.version ? ` ${after.version}` : ""}.${pathNote}${authNote}`,
    },
  };
}

/**
 * Download and install the official, unmodified `agy` CLI using Google's
 * official bootstrapper script, after explicit user confirmation of the Terms.
 * Runs piped inside Pi's TUI progress dialog (no terminal handoff).
 */
export async function installAgyCli(
  ctx: ExtensionContext,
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

  const existing = options.initialDetection ?? (await detectAgy());
  if (existing.ok && !options.customDir) {
    return {
      ok: true,
      changed: false,
      detection: existing,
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

  if (options.flow) {
    const outcome = await runInstallCore(ctx, options, existing, options.flow);
    return outcome.result;
  }

  if (canUseCustomTui(ctx)) {
    const outcome = await runInTuiFlow(
      ctx,
      (flow) => runInstallCore(ctx, options, existing, flow),
      {
        signal: options.signal,
        blocked: { kind: "permission", message: "Install Google Antigravity CLI" },
      }
    );
    return outcome.result;
  }

  const outcome = await runInstallCore(ctx, options, existing, undefined);
  return outcome.result;
}

export interface UpdateOptions {
  /** Optional pre-computed detection result to avoid duplicate `detectAgy()` calls. */
  initialDetection?: AgyDetection;
  /** Optional post-update step (e.g. model discovery) run inside the same progress dialog. */
  afterUpdate?: PostAuthStep;
  /** Optional existing TUI flow session so update stays inside the caller's dialog. */
  flow?: TuiFlowSession;
  /** Optional external abort signal. */
  signal?: AbortSignal;
}

async function runUpdateCore(
  ctx: ExtensionContext,
  options: UpdateOptions,
  flow?: TuiFlowSession
): Promise<LifecycleResult> {
  const before =
    options.initialDetection ??
    (flow
      ? await flow.runProgress("Update Antigravity CLI", "Checking Antigravity CLI...", async () => detectAgy())
      : await detectAgy());
  if (flow?.aborted || options.signal?.aborted) {
    return {
      ok: false,
      cancelled: true,
      level: "info",
      message: "Antigravity: update cancelled.",
    };
  }
  if (!before.ok) {
    return {
      ok: false,
      detection: before,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed. Run /antigravity install (or /antigravity setup) first.",
    };
  }

  // Close any idle ACP process before updating the binary on disk.
  closePipeProcess();

  const command = before.command || resolveAgyCommand();

  type UpdateTaskResult =
    | { status: "ok"; detection: AgyDetection; versionDetail: string }
    | { status: "cancelled"; changed: boolean; detection?: AgyDetection }
    | { status: "error"; exit: ChildExitResult };

  const runUpdateTask = async (hooks: ProgressHooks): Promise<UpdateTaskResult> => {
    const exit = await spawnPipedCommand(command, ["update"], {
      cwd: ctx.cwd,
      signal: hooks.signal,
      onStdoutLine: (line) => {
        const parsed = parseProgressLine(line);
        if (parsed.kind === "done") hooks.addCompleted(parsed.text);
        else if (parsed.kind === "step") hooks.setStep(parsed.text);
      },
      // Never capture or display raw `agy` stderr.
      captureStderr: false,
    });

    if (exit.cancelled || hooks.signal.aborted) {
      return { status: "cancelled", changed: false };
    }
    if (exit.code !== 0) {
      return { status: "error", exit };
    }

    hooks.setStep("Verifying update...");
    const after = await detectAgy();
    if (hooks.signal.aborted) {
      return { status: "cancelled", changed: true, detection: after.ok ? after : undefined };
    }

    const versionDetail =
      before.version && after.version && before.version !== after.version
        ? `updated ${before.version} -> ${after.version}`
        : after.version
          ? `up to date (${after.version})`
          : "update complete";

    if (options.afterUpdate) {
      hooks.addCompleted(`agy ${versionDetail}`);
      hooks.setStep(options.afterUpdate.message);
      try {
        await options.afterUpdate.run(hooks.signal);
      } catch {
        // Post-update tasks (e.g. model discovery) must not fail a completed update.
      }
    }

    return { status: "ok", detection: after, versionDetail };
  };

  const outcome = flow
    ? await flow.runProgress("Update Antigravity CLI", "Checking for updates...", runUpdateTask)
    : await runWithProgress(ctx, "Update Antigravity CLI", "Checking for updates...", runUpdateTask);

  if (outcome.status === "cancelled") {
    return {
      ok: false,
      cancelled: true,
      changed: outcome.changed,
      detection: outcome.detection ?? before,
      level: "info",
      message: "Antigravity: update cancelled.",
    };
  }
  if (outcome.status === "error") {
    return {
      ok: false,
      detection: before,
      level: "error",
      message: `Antigravity: ${formatExitFailure("`agy update`", outcome.exit)}`,
    };
  }

  return {
    ok: true,
    changed: true,
    detection: outcome.detection,
    level: "info",
    message: `Antigravity: \`agy\` ${outcome.versionDetail}.`,
  };
}

/** Update the installed `agy` CLI using its built-in `agy update` command inside Pi's TUI. */
export async function updateAgyCli(
  ctx: ExtensionContext,
  options: UpdateOptions = {}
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
      message: "Antigravity: cannot update `agy` while PI_OFFLINE is set.",
    };
  }

  if (options.flow) {
    return runUpdateCore(ctx, options, options.flow);
  }
  if (canUseCustomTui(ctx)) {
    return runInTuiFlow(ctx, (flow) => runUpdateCore(ctx, options, flow), {
      signal: options.signal,
    });
  }
  return runUpdateCore(ctx, options, undefined);
}

/**
 * Run a post-authentication setup step (e.g. model discovery) inside the active
 * TUI flow (or a standalone bordered dialog / non-TUI progress fallback) when
 * `runLogin` did not already run it. Never fails the completed sign-in.
 */
async function runPostAuthStep(
  ctx: ExtensionContext,
  step: PostAuthStep,
  title = "Login to Google Antigravity",
  flow?: TuiFlowSession,
  completedSteps: string[] = []
): Promise<void> {
  const runTask = async (hooks: ProgressHooks) => {
    for (const item of completedSteps) {
      hooks.addCompleted(item);
    }
    hooks.addCompleted("Signed in to Antigravity");
    try {
      await step.run(hooks.signal);
    } catch {
      // Post-auth tasks (e.g. model discovery) must not fail a completed sign-in.
    }
  };
  const dialogOptions: AgyProgressDialogOptions = {
    cancelLabel: "to skip",
    cancellingMessage: "Finishing sign-in...",
  };

  if (flow) {
    await flow.runProgress(title, step.message, runTask, dialogOptions);
    return;
  }
  if (canUseCustomTui(ctx)) {
    await runWithProgress(ctx, title, step.message, runTask, dialogOptions);
    return;
  }

  const controller = new AbortController();
  if (step.onNonTuiProgress) {
    step.onNonTuiProgress(step.message);
  } else if (ctx.hasUI) {
    ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, step.message);
  }
  try {
    await step.run(controller.signal);
  } catch {
    // Post-auth tasks (e.g. model discovery) must not fail a completed sign-in.
  } finally {
    if (!step.onNonTuiProgress && ctx.hasUI) {
      ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, undefined);
    }
  }
}

/**
 * Fallback piped login for non-TUI UI hosts (e.g., RPC hosts without `ctx.ui.custom`).
 */
async function runGenericUiLogin(
  ctx: ExtensionContext,
  command: string,
  loginArgs: string[],
  expectManual: boolean,
  profileName?: string
): Promise<LoginProcessResult> {
  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let submittedCode = false;
    let promptStarted = false;
    let notifiedUrl = false;
    let stdoutBuf = "";

    const child = spawn(command, loginArgs, {
      cwd: ctx.cwd,
      env: getAgyCliEnv(profileName),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (result: LoginProcessResult) => {
      if (settled) return;
      settled = true;
      ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, undefined);
      resolve({
        ...result,
        cancelled: result.cancelled || cancelled,
        submittedCode,
      });
    };

    ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, "Starting Antigravity sign-in...");

    const triggerManualInput = (url?: string) => {
      if (promptStarted || settled) return;
      promptStarted = true;
      const promptTitle = url
        ? `Open ${url} in a browser, then paste the authorization code (or full callback URL):`
        : "Paste the Antigravity authorization code (or full callback URL):";
      void ctx.ui
        .input(promptTitle, "Authorization code or callback URL")
        .then((value) => {
          if (settled) return;
          const trimmed = value?.trim();
          if (!trimmed) {
            cancelled = true;
            terminateChild(child, "SIGINT");
            return;
          }
          submittedCode = true;
          ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, "Completing Antigravity sign-in...");
          try {
            child.stdin?.write(`${trimmed}\n`);
            child.stdin?.end();
          } catch {
            // ignore
          }
        })
        .catch(() => {
          if (!settled) {
            cancelled = true;
            terminateChild(child, "SIGINT");
          }
        });
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled || cancelled) return;
      stdoutBuf = appendBounded(stdoutBuf, chunk);
      const signals = parseLoginOutput(stdoutBuf);
      if (signals.requestsCode || (expectManual && signals.url)) {
        triggerManualInput(signals.url);
      } else if (signals.url && !notifiedUrl) {
        notifiedUrl = true;
        ctx.ui.notify(
          `Complete Antigravity sign-in in your browser:\n${signals.url}`,
          "info"
        );
        ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, "Waiting for Antigravity browser sign-in...");
      }
    });

    child.stderr?.resume();
    child.stdin?.on("error", () => {
      // ignore EPIPE
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ code: null, signal: null, spawnError: code || error.message });
    });
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}

export interface LoginOptions {
  /** Explicitly pass `--no-browser` to `agy login`. */
  noBrowser?: boolean;
  /** Optional post-authentication step run inside the login dialog before it closes. */
  afterAuth?: PostAuthStep;
  /** Optional pre-computed detection result to avoid duplicate `detectAgy()` calls. */
  initialDetection?: AgyDetection;
  /** Optional existing TUI flow session so login stays inside the caller's dialog. */
  flow?: TuiFlowSession;
  /** Optional external abort signal (e.g. from `/login`). */
  signal?: AbortSignal;
  /** Target Antigravity profile name (defaults to the active profile). */
  profileName?: string;
}

async function runLoginCore(
  ctx: ExtensionContext,
  options: LoginOptions,
  detection: AgyDetection,
  flow?: TuiFlowSession,
  completedSteps: string[] = []
): Promise<LifecycleResult> {
  if (!ctx.hasUI && !process.stdin.isTTY) {
    return {
      ok: false,
      detection,
      level: "warning",
      message: "Antigravity: sign-in requires an interactive terminal. Run `/antigravity login` in Pi or `agy login --no-browser` in a shell.",
    };
  }

  let useNoBrowser = Boolean(options.noBrowser);
  if (!options.noBrowser && ctx.hasUI && shouldPreferNoBrowser()) {
    const noBrowserLabel = "Sign in without browser (paste authorization code) (Recommended)";
    const browserLabel = "Sign in with browser";
    const choice = flow
      ? await flow.select(
          "Antigravity sign-in method",
          [noBrowserLabel, browserLabel],
          completedSteps.length > 0
            ? (theme) =>
                completedSteps
                  .map((step) => `${theme.fg("success", "✓")} ${theme.fg("muted", step)}`)
                  .join("\n")
            : undefined
        )
      : await ctx.ui.select("Antigravity sign-in method", [noBrowserLabel, browserLabel]);
    if (choice === undefined) {
      return {
        ok: false,
        cancelled: true,
        detection,
        level: "info",
        message: "Antigravity: sign-in cancelled.",
      };
    }
    useNoBrowser = choice === noBrowserLabel;
  }

  // Ensure any existing ACP process restarts with the new auth state.
  closePipeProcess();

  const targetProfile = options.profileName ?? getActiveAgyProfileName();
  const command = detection.command || resolveAgyCommand();
  const loginArgs = useNoBrowser ? ["login", "--no-browser"] : ["login"];

  let exit: LoginProcessResult;
  if (flow) {
    exit = await flow.runLogin(command, loginArgs, useNoBrowser, {
      afterAuth: options.afterAuth,
      completedSteps,
      profileName: targetProfile,
    });
  } else if (ctx.hasUI) {
    exit = await runGenericUiLogin(ctx, command, loginArgs, useNoBrowser, targetProfile);
  } else {
    exit = await spawnInherited(command, loginArgs, ctx.cwd, getAgyCliEnv(targetProfile));
  }

  if (exit.cancelled) {
    return {
      ok: false,
      cancelled: true,
      detection,
      level: "info",
      message: "Antigravity: sign-in cancelled.",
    };
  }

  if (exit.code !== 0) {
    const message =
      exit.submittedCode && exit.code !== null
        ? `Antigravity: \`agy login\` could not complete sign-in (exited with code ${exit.code}). Check the authorization code and try again.`
        : `Antigravity: ${formatExitFailure("`agy login`", exit)}`;
    return {
      ok: false,
      detection,
      level: "error",
      message,
    };
  }

  const status = exit.authStatus ?? (await checkAgyAuthStatus(command, undefined, targetProfile));
  const updatedDetection = withUpdatedAuth(detection, status);
  if (status.supported && !status.signedIn) {
    return {
      ok: false,
      detection: updatedDetection,
      level: "warning",
      message: "Antigravity: `agy login` exited, but CLI still reports not signed in.",
    };
  }

  if (options.afterAuth && !exit.afterAuthRan) {
    await runPostAuthStep(
      ctx,
      options.afterAuth,
      "Login to Google Antigravity",
      flow,
      completedSteps
    );
  }

  return {
    ok: true,
    changed: true,
    authSummary: status.summary,
    detection: updatedDetection,
    level: "info",
    message: status.summary
      ? `Antigravity: ${status.summary}`
      : "Antigravity: signed in via `agy login`.",
  };
}

/**
 * Authenticate the official `agy` CLI by driving `agy login` over piped stdio
 * inside Pi's native login dialog (no terminal handoff). Pi never reads,
 * stores, or inspects Antigravity OAuth tokens.
 */
export async function loginAgyCli(
  ctx: ExtensionContext,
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

  const targetProfile = options.profileName ?? getActiveAgyProfileName();
  const detection = options.initialDetection ?? (await detectAgy(targetProfile));
  if (!detection.ok) {
    return {
      ok: false,
      detection,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed. Run /antigravity install (or /antigravity setup) first.",
    };
  }

  if (!ctx.hasUI && !process.stdin.isTTY) {
    return {
      ok: false,
      detection,
      level: "warning",
      message: "Antigravity: sign-in requires an interactive terminal. Run `/antigravity login` in Pi or `agy login --no-browser` in a shell.",
    };
  }

  if (options.flow) {
    return runLoginCore(ctx, options, detection, options.flow);
  }

  if (canUseCustomTui(ctx)) {
    return runInTuiFlow(
      ctx,
      (flow) => runLoginCore(ctx, options, detection, flow),
      {
        signal: options.signal,
        blocked: { kind: "auth", message: "Login to Google Antigravity" },
      }
    );
  }

  return runLoginCore(ctx, options, detection, undefined);
}

export type LogoutFailureKind =
  | "keyring-unavailable"
  | "unsupported"
  | "permission-denied"
  | "unknown";

export interface ClassifiedLogoutFailure {
  kind: LogoutFailureKind;
  /** Safe, non-sensitive summary without raw stderr, paths, or identity material. */
  detail?: string;
}

/**
 * Classify known `agy logout` failure causes from its output without echoing
 * raw stderr, file paths, or identity material.
 */
export function classifyLogoutFailure(stdout: string, stderr: string): ClassifiedLogoutFailure {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  if (combined.includes("org.freedesktop.secrets")) {
    return {
      kind: "keyring-unavailable",
      detail: "system keyring (org.freedesktop.secrets) is unavailable",
    };
  }
  if (
    combined.includes("secret service") ||
    combined.includes("failed keyring removetoken") ||
    combined.includes("keyring") ||
    combined.includes("keychain")
  ) {
    return {
      kind: "keyring-unavailable",
      detail: "system keyring is unavailable",
    };
  }
  if (combined.includes("unknown command") || combined.includes("usage of agy:")) {
    return {
      kind: "unsupported",
      detail: "this version of `agy` does not support `logout`",
    };
  }
  if (
    combined.includes("permission denied") ||
    combined.includes("eacces") ||
    combined.includes("eperm")
  ) {
    return {
      kind: "permission-denied",
      detail: "permission denied while clearing saved credentials",
    };
  }
  return { kind: "unknown" };
}

export interface LogoutOptions {
  /** Skip the interactive confirmation prompt (e.g. when already chosen in `/logout`). */
  skipConfirm?: boolean;
  /** Optional pre-computed detection result to avoid duplicate `detectAgy()` calls. */
  initialDetection?: AgyDetection;
  /** Optional existing TUI flow session so sign-out stays inside the caller's dialog. */
  flow?: TuiFlowSession;
  /** Optional external abort signal (e.g. from `/logout`). */
  signal?: AbortSignal;
  /** Target Antigravity profile name (defaults to the active profile). */
  profileName?: string;
}

async function runLogoutCore(
  ctx: ExtensionContext,
  options: LogoutOptions,
  flow?: TuiFlowSession
): Promise<LifecycleResult> {
  const targetProfile = options.profileName ?? getActiveAgyProfileName();
  const detectWithSignal = (signal?: AbortSignal): Promise<AgyDetection | undefined> =>
    new Promise<AgyDetection | undefined>((resolve) => {
      if (signal?.aborted) {
        resolve(undefined);
        return;
      }
      const onAbort = () => resolve(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      detectAgy(targetProfile).then(
        (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(undefined);
        }
      );
    });

  const detection =
    options.initialDetection ??
    (flow
      ? await flow.runProgress("Sign out of Antigravity", "Checking Antigravity CLI...", (hooks) => {
          const combined =
            options.signal ? AbortSignal.any([hooks.signal, options.signal]) : hooks.signal;
          return detectWithSignal(combined);
        })
      : await detectWithSignal(options.signal));

  if (options.signal?.aborted || flow?.aborted || !detection) {
    return {
      ok: false,
      cancelled: true,
      level: "info",
      message: "Antigravity: sign-out cancelled.",
    };
  }
  if (!detection.ok) {
    return {
      ok: false,
      detection,
      level: "warning",
      message: "Antigravity CLI ('agy') is not installed.",
    };
  }

  if (ctx.hasUI && !options.skipConfirm) {
    const confirmContent: AgyConfirmContent = {
      title: "Sign out of Antigravity",
      plainBody: "Run `agy logout` to sign out and clear saved Antigravity CLI credentials?",
    };
    const confirmed = flow
      ? await flow.confirm(confirmContent)
      : await confirmAgyPrompt(ctx, confirmContent);
    if (!confirmed) {
      return {
        ok: false,
        cancelled: true,
        detection,
        level: "info",
        message: "Antigravity: sign-out cancelled.",
      };
    }
  }

  if (options.signal?.aborted || flow?.aborted) {
    return {
      ok: false,
      cancelled: true,
      detection,
      level: "info",
      message: "Antigravity: sign-out cancelled.",
    };
  }

  closePipeProcess();

  const command = detection.command || resolveAgyCommand();

  const executeLogout = async (signal?: AbortSignal) => {
    const combinedSignal =
      signal && options.signal
        ? AbortSignal.any([signal, options.signal])
        : (signal ?? options.signal);
    const result = await runCaptured(
      command,
      ["logout"],
      LOGOUT_TIMEOUT_MS,
      combinedSignal,
      getAgyCliEnv(targetProfile)
    );
    if (result.cancelled || combinedSignal?.aborted) {
      return { cancelled: true as const };
    }
    if (result.code !== 0 && !result.spawnError) {
      const postAuth = await checkAgyAuthStatus(command, combinedSignal, targetProfile);
      if (combinedSignal?.aborted) {
        return { cancelled: true as const };
      }
      return { cancelled: false as const, result, postAuth };
    }
    return { cancelled: false as const, result, postAuth: undefined };
  };

  const execOutcome = flow
    ? await flow.runProgress("Sign out of Antigravity", "Signing out of Antigravity...", (hooks) =>
        executeLogout(hooks.signal)
      )
    : await executeLogout(options.signal);

  if (execOutcome.cancelled) {
    return {
      ok: false,
      cancelled: true,
      detection,
      level: "info",
      message: "Antigravity: sign-out cancelled.",
    };
  }

  const { result, postAuth } = execOutcome;
  if (result.code !== 0) {
    if (result.spawnError) {
      return {
        ok: false,
        detection,
        level: "error",
        message: `Antigravity: \`agy logout\` could not start (${result.spawnError}).`,
      };
    }

    const failure = classifyLogoutFailure(result.stdout, result.stderr);
    const updatedDetection = postAuth?.supported ? withUpdatedAuth(detection, postAuth) : detection;
    const wasSignedIn = Boolean(detection.auth?.supported && detection.auth.signedIn);
    const confirmedSignedOut = Boolean(postAuth?.supported && !postAuth.signedIn);

    // On headless Linux without a Secret Service daemon (`org.freedesktop.secrets`),
    // `agy logout` deletes the file-backed credentials and still exits with code 1
    // because keyring `RemoveToken` fails. When `agy login --status` confirms the
    // CLI is now signed out, treat logout as succeeded so cached models are cleared.
    if (confirmedSignedOut && (wasSignedIn || failure.kind === "keyring-unavailable")) {
      const message =
        failure.kind === "keyring-unavailable"
          ? wasSignedIn
            ? "Antigravity: signed out via `agy logout` and cleared cached virtual models (system keyring unavailable; file credentials cleared)."
            : "Antigravity: already signed out; cleared cached virtual models."
          : "Antigravity: signed out via `agy logout` and cleared cached virtual models.";
      return {
        ok: true,
        changed: true,
        detection: updatedDetection,
        level: "info",
        message,
      };
    }

    const exitLabel = `exited with code ${result.code ?? "unknown"}`;
    const message = failure.detail
      ? `Antigravity: \`agy logout\` failed: ${failure.detail} (${exitLabel}).`
      : `Antigravity: \`agy logout\` ${exitLabel}.`;
    return {
      ok: false,
      detection: updatedDetection,
      level: "error",
      message,
    };
  }

  updateAgyProfileEmail(targetProfile, undefined);
  const signedOutDetection = detection.auth?.supported
    ? withUpdatedAuth(detection, { supported: true, signedIn: false })
    : detection;
  return {
    ok: true,
    changed: true,
    detection: signedOutDetection,
    level: "info",
    message: "Antigravity: signed out via `agy logout` and cleared cached virtual models.",
  };
}

/** Sign out via `agy logout` and clear cached credentials owned by `agy`. */
export async function logoutAgyCli(
  ctx: ExtensionContext,
  options: LogoutOptions = {}
): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      cancelled: true,
      level: "info",
      message: "Antigravity: sign-out cancelled.",
    };
  }

  if (options.flow) {
    return runLogoutCore(ctx, options, options.flow);
  }
  if (!options.skipConfirm && canUseCustomTui(ctx)) {
    return runInTuiFlow(ctx, (flow) => runLogoutCore(ctx, options, flow), {
      signal: options.signal,
      blocked: { kind: "permission", message: "Sign out of Antigravity" },
    });
  }
  return runLogoutCore(ctx, options, undefined);
}

export interface SetupOptions {
  acceptTerms?: boolean;
  noBrowser?: boolean;
  customDir?: string;
  /** Optional post-authentication step run inside the login/setup dialog before it closes. */
  afterAuth?: PostAuthStep;
  /** Optional pre-computed detection result to avoid duplicate `detectAgy()` calls. */
  initialDetection?: AgyDetection;
  /** Optional existing TUI flow session so setup stays inside the caller's dialog. */
  flow?: TuiFlowSession;
  /** Optional external abort signal (e.g. from `/login`). */
  signal?: AbortSignal;
}

/**
 * Guided setup flow: install `agy` if missing (with ToS consent), sign in if
 * unauthenticated, and return ready so the caller refreshes virtual models.
 *
 * In TUI mode, the entire flow (install consent -> download/install -> verify ->
 * sign-in method -> `agy login` -> auth verification -> post-auth discovery)
 * runs continuously inside a single persistent TUI dialog without ever
 * dropping the user back to the editor between steps.
 */
export async function setupAgyCli(
  ctx: ExtensionContext,
  options: SetupOptions = {}
): Promise<LifecycleResult> {
  if (isGatewayChildProcess()) {
    return {
      ok: false,
      level: "error",
      message: "Antigravity is disabled in Discord/WhatsApp gateway sessions.",
    };
  }

  if (options.initialDetection && !options.initialDetection.ok) {
    if (isOffline()) {
      return {
        ok: false,
        level: "warning",
        message: "Antigravity: cannot install `agy` while PI_OFFLINE is set.",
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
  }

  const runSetupBody = async (flow?: TuiFlowSession): Promise<LifecycleResult> => {
    let changed = false;
    let afterAuthRan = false;
    let authSummary: string | undefined;
    let installedLabel: string | undefined;
    let detection = options.initialDetection;

    if (!detection) {
      detection = flow
        ? await flow.runProgress("Antigravity Setup", "Checking Antigravity CLI...", async () => detectAgy())
        : await detectAgy();
      if (flow?.aborted) {
        return {
          ok: false,
          cancelled: true,
          level: "info",
          message: "Antigravity: setup cancelled.",
        };
      }
    }

    if (!detection.ok) {
      if (isOffline()) {
        return {
          ok: false,
          level: "warning",
          message: "Antigravity: cannot install `agy` while PI_OFFLINE is set.",
        };
      }
      const installOutcome = await runInstallCore(
        ctx,
        {
          acceptTerms: options.acceptTerms,
          customDir: options.customDir,
          initialDetection: detection,
          signal: options.signal,
        },
        detection,
        flow
      );
      if (!installOutcome.result.ok) {
        return installOutcome.result;
      }
      changed = true;
      detection = installOutcome.detection ?? detection;
      installedLabel = installOutcome.installedLabel;
      if (!detection.ok) {
        return {
          ok: false,
          changed,
          detection,
          level: "warning",
          message: installOutcome.result.message,
        };
      }
    }

    const auth = detection.auth ?? (await checkAgyAuthStatus(detection.command));
    authSummary = auth.summary;
    const completedSteps = installedLabel ? [installedLabel] : [];

    if (!auth.signedIn) {
      if (isOffline()) {
        return {
          ok: false,
          changed,
          detection,
          level: "warning",
          message: "Antigravity: cannot sign in while PI_OFFLINE is set.",
        };
      }

      let shouldRunLogin = auth.supported;
      if (!auth.supported && ctx.hasUI) {
        const confirmContent: AgyConfirmContent = {
          title: "Sign in to Antigravity",
          plainBody: "Could not verify Antigravity sign-in status. Run `agy login` now?",
          renderBody: installedLabel
            ? (theme) =>
                `${theme.fg("success", "✓")} ${theme.fg("muted", installedLabel)}\n\n` +
                theme.fg("muted", "Could not verify Antigravity sign-in status. Run `agy login` now?")
            : undefined,
        };
        shouldRunLogin = flow
          ? await flow.confirm(confirmContent)
          : await confirmAgyPrompt(ctx, confirmContent);
      }

      if (shouldRunLogin) {
        const loggedIn = await runLoginCore(
          ctx,
          {
            noBrowser: options.noBrowser,
            afterAuth: options.afterAuth,
            signal: options.signal,
          },
          detection,
          flow,
          completedSteps
        );
        if (!loggedIn.ok) {
          return {
            ...loggedIn,
            changed: changed || loggedIn.changed,
            detection: loggedIn.detection ?? detection,
          };
        }
        changed = true;
        afterAuthRan = true;
        authSummary = loggedIn.authSummary ?? authSummary;
        detection = loggedIn.detection ?? detection;
      }
    }

    if (options.afterAuth && !afterAuthRan) {
      await runPostAuthStep(
        ctx,
        options.afterAuth,
        "Login to Google Antigravity",
        flow,
        completedSteps
      );
    }

    const versionTag = detection.version ? ` ${detection.version}` : "";
    const formattedAuthSummary = authSummary ? ` (${authSummary})` : "";
    return {
      ok: true,
      changed: true,
      authSummary,
      detection,
      level: "info",
      message: `Antigravity setup ready: \`agy\`${versionTag}${formattedAuthSummary}.`,
    };
  };

  if (options.flow) {
    return runSetupBody(options.flow);
  }

  if (canUseCustomTui(ctx)) {
    return runInTuiFlow(ctx, (flow) => runSetupBody(flow), {
      signal: options.signal,
      blocked: { kind: "auth", message: "Antigravity setup" },
    });
  }

  return runSetupBody(undefined);
}
