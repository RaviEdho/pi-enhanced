/**
 * Antigravity subsystem registration.
 *
 * Provides:
 *  - pipe mode: selecting an Antigravity model makes Pi a thin UI over the
 *    Antigravity agent loop (see pipe.ts)
 *  - subagent delegation: setting `subagent.model` to an Antigravity model in
 *    `/settings-enhanced` routes `subagent` / `/subagent` through `agy`
 *
 * Pipe mode is inert — and says so — when the `agy` CLI is missing or not
 * signed in.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PlanModeManager } from "../../ux/plan/manager.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import {
  ANTIGRAVITY_TOOL_PERMISSIONS,
  parseAntigravityToolPermission,
  type AntigravityToolPermission,
} from "../../ux/settings/types.ts";
import {
  clearAntigravityUsageState,
  refreshAntigravityUsageNow,
} from "../../ux/usage/antigravity.ts";
import { EXTERNAL_AUTH_CHANGED } from "../../ux/usage/external-stats.ts";
import {
  registerModelCatalog,
  loadCachedModels,
  clearCachedModels,
  discoverAndCacheModels,
  catalogsEqual,
  isGatewayChildProcess,
  AGY_PROVIDER_ID,
} from "./catalog.ts";
import { detectAgy } from "./detect.ts";
import {
  showAntigravityDialog,
  type AntigravityDialogAction,
  type AntigravityDialogNotice,
} from "./dialog.ts";
import { registerPipeRenderer } from "./entry-renderer.ts";
import {
  canUseCustomTui,
  installAgyCli,
  loginAgyCli,
  logoutAgyCli,
  runInTuiFlow,
  setupAgyCli,
  updateAgyCli,
  type TuiFlowSession,
} from "./lifecycle.ts";
import { confirmAgyPrompt } from "./lifecycle-ui.ts";
import { createAgyLoginHook } from "./login-hook.ts";
import {
  getAgyPluginStatus,
  installAgyPlugin,
  syncGlobalAgyPlugin,
  uninstallAgyPlugin,
  type AgyPluginFeatures,
} from "./plugin-sync.ts";
import {
  attachSession,
  closePipeProcess,
  detachSession,
  hasCompactableHistory,
  isPipeArmed,
  isPipeRunning,
  pendingSessionFork,
  pendingSessionResume,
  registerPipeMode,
  rejectIfPipeBusy,
  runPipeCompact,
  syncPipeProfileChange,
  syncPipeSession,
  type SyncPipeSessionResult,
} from "./pipe.ts";
import {
  createAgyProfile,
  DEFAULT_AGY_PROFILE_NAME,
  deleteAgyProfile,
  getActiveAgyProfileName,
  getAgyProfile,
  listAgyProfiles,
  normalizeAgyProfileName,
  setActiveAgyProfile,
  type AgyProfileInfo,
} from "./profiles.ts";
import {
  activeBinding,
  ensurePiSessionPersisted,
  formatAgySession,
  isForkedSession,
  listAgySessions,
  looksLikeSessionId,
  type AgySessionSummary,
} from "./session-bindings.ts";
import type { AgyModelEntry } from "./catalog.ts";
import type { AgyDetection } from "./types.ts";

const LOGIN_USAGE_WAIT_MS = 5_000;

function waitAtMost(promise: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
    void promise.then(done, done);
  });
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else console.log(message);
}

function formatSyncNotice(
  result: SyncPipeSessionResult,
  context: "resume" | "sync",
  sessionId?: string
): AntigravityDialogNotice | undefined {
  const id = result.sessionId ?? sessionId ?? "";
  if (result.status === "cancelled") return undefined;
  if (result.status === "busy") {
    return {
      text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
      level: "warning",
    };
  }
  if (result.status === "no-session") {
    return {
      text: "Antigravity: no bound session to sync. Send a turn first or use /antigravity resume.",
      level: "warning",
    };
  }
  if (result.status === "synced") {
    const count = result.appended ?? 0;
    const turns = `${count} ${count === 1 ? "turn" : "turns"}`;
    return {
      text:
        context === "resume"
          ? `Antigravity: attached to session ${id} and synced ${turns} (per-turn tokens/cost/timing unavailable via ACP).`
          : `Antigravity: synced ${turns} run outside Pi (per-turn tokens/cost/timing unavailable via ACP).`,
      level: "success",
    };
  }
  if (result.status === "up-to-date") {
    return {
      text:
        context === "resume"
          ? (result.totalReplayed ?? 0) > 0
            ? `Antigravity: attached to session ${id} (transcript already up to date).`
            : `Antigravity: the next turn continues session ${id}.`
          : `Antigravity: session ${id} is already up to date.`,
      level: "info",
    };
  }
  if (result.status === "diverged") {
    return {
      text:
        context === "resume"
          ? `Antigravity: attached to session ${id}, but its history diverged from this transcript so earlier turns were not duplicated.`
          : `Antigravity: session ${id} diverged from this transcript; nothing was duplicated. Run /antigravity resume in a fresh session to view its full history.`,
      level: "warning",
    };
  }
  if (result.status === "gone") {
    return {
      text: `Antigravity: session ${id} is no longer available (${result.error ?? "not found"}).`,
      level: "warning",
    };
  }
  return {
    text:
      context === "resume"
        ? `Antigravity: attached to session ${id} (could not backfill history: ${result.error ?? "unavailable"}).`
        : `Antigravity: could not sync session ${id} (${result.error ?? "unavailable"}).`,
    level: "warning",
  };
}

async function runSync(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  flow?: TuiFlowSession,
  options: { sessionId?: string; context?: "resume" | "sync" } = {}
): Promise<AntigravityDialogNotice | undefined> {
  const mode = options.context ?? "sync";
  if (!isPipeArmed()) {
    return {
      text: "Antigravity: select an Antigravity model in /model first, then /antigravity sync.",
      level: "warning",
    };
  }
  if (isPipeRunning()) {
    return {
      text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
      level: "warning",
    };
  }
  const target = options.sessionId ?? pendingSessionResume();
  if (!target) {
    return {
      text: "Antigravity: no bound session to sync. Send a turn first or use /antigravity resume.",
      level: "warning",
    };
  }

  let syncCancelled = false;
  const result = flow
    ? await flow.runProgress(
        mode === "resume" ? "Sync Antigravity Session" : "Sync Antigravity Session",
        "Loading session history via ACP...",
        async (hooks) => {
          const outcome = await syncPipeSession(pi, ctx, {
            sessionId: target,
            signal: hooks.signal,
          });
          syncCancelled = hooks.signal.aborted;
          return outcome;
        }
      )
    : await syncPipeSession(pi, ctx, { sessionId: target });

  if (syncCancelled || flow?.aborted) return undefined;
  return formatSyncNotice(result, mode, target);
}

/**
 * Attach pipe mode to an existing Antigravity session.
 *
 * Without an argument this opens a picker over the sessions `agy` remembers for
 * this workspace. With one, it accepts a full Antigravity session id (or a
 * unique prefix of one), which is also what a binding recorded in another Pi
 * session looks like.
 */
async function runResume(
  pi: ExtensionAPI,
  args: string | undefined,
  ctx: ExtensionCommandContext,
  flow?: TuiFlowSession
): Promise<AntigravityDialogNotice | undefined> {
  const requested = args?.trim();

  if (!isPipeArmed()) {
    return {
      text: "Antigravity: select an Antigravity model in /model first, then /antigravity resume.",
      level: "warning",
    };
  }

  if (requested) {
    if (looksLikeSessionId(requested)) {
      attachSession(pi, ctx, requested);
      return await runSync(pi, ctx, flow, { sessionId: requested, context: "resume" });
    }
    const candidates = (await listAgySessions(ctx.cwd)).filter((session) =>
      session.sessionId.toLowerCase().startsWith(requested.toLowerCase())
    );
    if (candidates.length === 1) {
      const targetId = candidates[0]!.sessionId;
      attachSession(pi, ctx, targetId, candidates[0]!.title);
      return await runSync(pi, ctx, flow, { sessionId: targetId, context: "resume" });
    }
    return {
      text:
        candidates.length === 0
          ? `Antigravity: no session matches "${requested}".`
          : `Antigravity: "${requested}" matches ${candidates.length} sessions. Pass a longer id.`,
      level: "warning",
    };
  }

  let listCancelled = false;
  const sessions = flow
    ? await flow.runProgress(
        "Resume Antigravity Session",
        "Loading Antigravity sessions...",
        async (hooks) => {
          const found = await listAgySessions(ctx.cwd, hooks.signal);
          listCancelled = hooks.signal.aborted;
          return found;
        }
      )
    : await listAgySessions(ctx.cwd);
  if (listCancelled || flow?.aborted) return undefined;
  if (sessions.length === 0) {
    return {
      text: "Antigravity: no sessions reported for this workspace, so there is nothing to resume.",
      level: "warning",
    };
  }

  if (!ctx.hasUI) {
    // No selector outside the TUI: print the ids so they can be passed back in.
    const boundId = pendingSessionResume();
    const lines = sessions.map((session) =>
      formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: boundId })
    );
    const ids = sessions.map((session) => `  ${session.sessionId}`);
    return {
      text:
        `Antigravity sessions:\n${lines.map((line, index) => `${line}\n${ids[index]}`).join("\n")}\n\n` +
        "Attach one with /antigravity resume <session-id>.",
      level: "info",
    };
  }

  const bound = pendingSessionResume();
  const labels = sessions.map((session) => formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: bound }));
  const selected = flow
    ? await flow.select("Resume an Antigravity session", labels)
    : await ctx.ui.select("Resume an Antigravity session", labels);
  if (selected === undefined) return undefined;

  const index = labels.indexOf(selected);
  const session: AgySessionSummary | undefined = sessions[index];
  if (!session) return undefined;

  const target = session.sessionId;
  if (target === bound) {
    return await runSync(pi, ctx, flow, { sessionId: target, context: "sync" });
  }
  attachSession(pi, ctx, target, session.title);
  return await runSync(pi, ctx, flow, { sessionId: target, context: "resume" });
}

async function handleResume(pi: ExtensionAPI, args: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const result = await runResume(pi, args, ctx);
  if (!result) return;
  notify(ctx, result.text, result.level === "success" ? "info" : (result.level ?? "info"));
}

async function handleSync(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const result = await runSync(pi, ctx);
  if (!result) return;
  notify(ctx, result.text, result.level === "success" ? "info" : (result.level ?? "info"));
}

async function handleFork(ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) {
    notify(
      ctx,
      "Antigravity: /antigravity fork requires interactive mode; use `pi --fork <session-id>` on the CLI.",
      "warning"
    );
    return;
  }
  const leafId = ctx.sessionManager.getLeafId();
  const hasBinding = Boolean(activeBinding(ctx) || pendingSessionResume() || pendingSessionFork());
  if (!leafId || !hasBinding) {
    notify(
      ctx,
      "Antigravity: no Antigravity session to fork yet. Send a turn first or use /antigravity resume.",
      "warning"
    );
    return;
  }
  ensurePiSessionPersisted(ctx);
  try {
    await ctx.fork(leafId, {
      position: "at",
      withSession: async (nextCtx) => {
        notify(
          nextCtx,
          "Antigravity: forked Pi session; the next turn branches Antigravity via session/fork.",
          "info"
        );
      },
    });
  } catch (error) {
    notify(
      ctx,
      `Antigravity: could not fork session (${error instanceof Error ? error.message : String(error)}).`,
      "error"
    );
  }
}

function formatDetectionReport(
  detection: Awaited<ReturnType<typeof detectAgy>>,
  models: AgyModelEntry[]
): string[] {
  const lines: string[] = [];
  lines.push(`CLI: ${detection.command}${detection.version ? ` (${detection.version})` : ""}`);
  lines.push(`ACP: ${detection.supportsAcp ? "available" : "unavailable (headless fallback)"}`);
  const profiles = listAgyProfiles();
  const activeProfile = detection.profile ?? getActiveAgyProfileName();
  if (profiles.length > 1 || activeProfile !== DEFAULT_AGY_PROFILE_NAME) {
    lines.push(`Account: ${activeProfile} (${profiles.length} profile${profiles.length === 1 ? "" : "s"})`);
  }
  if (detection.auth?.supported) {
    lines.push(
      `Auth: ${
        detection.auth.signedIn
          ? (detection.auth.summary ?? "signed in")
          : "not signed in (run /antigravity login)"
      }`
    );
  }
  const effectivePermission =
    detection.effectiveToolPermission ?? EnhancedSettingsStore.getInstance().get("antigravity.toolPermission");
  const configuredPermission =
    detection.configuredToolPermission ?? EnhancedSettingsStore.getInstance().get("antigravity.toolPermission");
  lines.push(
    `Tool permission: ${effectivePermission}` +
      (detection.supportsCliDirName
        ? " (Pi antigravity.toolPermission)"
        : ` (agy settings.json; Pi setting: ${configuredPermission})`)
  );
  if (detection.policy) {
    lines.push(
      `agy Policy: agentMode=${detection.policy.agentMode ?? "(default)"}, ` +
        `allowNonWorkspaceAccess=${detection.policy.allowNonWorkspaceAccess ?? false}` +
        (detection.supportsCliDirName
          ? ""
          : `, toolPermission=${detection.policy.toolPermission ?? "(default)"}`)
    );
  } else {
    lines.push("agy Policy: ~/.gemini/antigravity-cli/settings.json not found (agy defaults apply)");
  }
  lines.push(`Models: ${models.length > 0 ? `${models.length} selectable via /model` : "none discovered"}`);
  lines.push(`Pipe mode: ${isPipeArmed() ? "armed (Antigravity models selected)" : "off"}`);
  lines.push(
    `Execution mode: ${PlanModeManager.getInstance().isEnabled() ? "plan (ACP modeId: plan)" : "implement"}`
  );
  if (detection.problems.length > 0) {
    lines.push("");
    lines.push("Problems:");
    for (const problem of detection.problems) lines.push(`  ${problem}`);
  }
  if (detection.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of detection.warnings) lines.push(`  ${warning}`);
  }
  return lines;
}

const ANTIGRAVITY_SUBCOMMANDS = [
  { value: "status", label: "status", description: "Print Antigravity CLI and session status" },
  { value: "account", label: "account", description: "Switch, add, list, or remove isolated Antigravity profiles" },
  { value: "setup", label: "setup", description: "Install (if needed), sign in, and refresh models" },
  { value: "install", label: "install", description: "Download and install the official agy CLI" },
  { value: "update", label: "update", description: "Update the agy CLI via `agy update`" },
  { value: "login", label: "login", description: "Sign in via `agy login` and sync plugin (supports --no-browser)" },
  { value: "logout", label: "logout", description: "Sign out via `agy logout`, clear cached models, and remove plugin" },
  { value: "refresh", label: "refresh", description: "Re-discover Antigravity models" },
  { value: "permission", label: "permission", description: "Configure default agy tool permission (request-review, always-proceed, strict)" },
  { value: "plugin", label: "plugin", description: "Manage global agy Compressor/Scout plugin" },
  { value: "compact", label: "compact", description: "Compact the active Antigravity session" },
  { value: "resume", label: "resume", description: "Attach pipe mode to an Antigravity session and sync history" },
  { value: "sync", label: "sync", description: "Pull turns run outside Pi via ACP session/load" },
  { value: "fork", label: "fork", description: "Fork the current Antigravity session" },
  { value: "detach", label: "detach", description: "Detach from the bound Antigravity session" },
  { value: "sessions", label: "sessions", description: "List Antigravity sessions for this workspace" },
] as const;

interface ParsedLifecycleFlags {
  acceptTerms: boolean;
  noBrowser: boolean;
  customDir?: string;
  error?: string;
}

function parseLifecycleFlags(
  tokens: string[],
  allowed: { acceptTerms?: boolean; noBrowser?: boolean; dir?: boolean }
): ParsedLifecycleFlags {
  const parsed: ParsedLifecycleFlags = { acceptTerms: false, noBrowser: false };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (allowed.acceptTerms && token === "--accept-terms") {
      parsed.acceptTerms = true;
      continue;
    }
    if (allowed.noBrowser && token === "--no-browser") {
      parsed.noBrowser = true;
      continue;
    }
    if (allowed.dir && (token === "--dir" || token === "-d")) {
      const value = tokens[i + 1];
      if (!value || value.startsWith("-")) {
        parsed.error = "Missing path after --dir.";
        return parsed;
      }
      parsed.customDir = value;
      i += 1;
      continue;
    }
    if (allowed.dir && token.startsWith("--dir=")) {
      const value = token.slice("--dir=".length).trim();
      if (!value) {
        parsed.error = "Missing path after --dir=.";
        return parsed;
      }
      parsed.customDir = value;
      continue;
    }
    parsed.error = `Unknown option "${token}".`;
    return parsed;
  }
  return parsed;
}

function readPluginFeatures(store: EnhancedSettingsStore): AgyPluginFeatures {
  return {
    scoutInterceptShell: store.get("scout.interceptShell"),
    compressorEnabled: store.get("compressor.enabled"),
    nonhumanEnabled: store.get("prompt.nonhuman"),
  };
}

const TOOL_PERMISSION_DESCRIPTIONS: Record<AntigravityToolPermission, string> = {
  "request-review": "Ask before writes, commands, web, and MCP tools",
  "always-proceed": "Run commands, web, and MCP tools without asking",
  strict: "Ask before every tool action, including file reads",
};

async function selectToolPermission(
  ctx: ExtensionCommandContext,
  current: AntigravityToolPermission,
  flow?: TuiFlowSession
): Promise<AntigravityToolPermission | undefined> {
  const labels = ANTIGRAVITY_TOOL_PERMISSIONS.map((value) => {
    const suffix = value === current ? " (current)" : "";
    return `${value} — ${TOOL_PERMISSION_DESCRIPTIONS[value]}${suffix}`;
  });
  const selected = flow
    ? await flow.select("Antigravity Tool Permission", labels)
    : await ctx.ui.select("Antigravity Tool Permission", labels);
  if (!selected) return undefined;
  const index = labels.indexOf(selected);
  return ANTIGRAVITY_TOOL_PERMISSIONS[index];
}

function formatPermissionAppliedNote(): string {
  if (isPipeRunning()) return " Applies after the current turn finishes.";
  if (isPipeArmed()) return " Applies on the next turn.";
  return "";
}

function handlePluginCommand(subcommand: string | undefined, ctx: ExtensionCommandContext): void {
  const action = (subcommand ?? "status").trim().toLowerCase();
  const store = EnhancedSettingsStore.getInstance();
  const features = readPluginFeatures(store);

  if (action === "install" || action === "reinstall" || action === "enable" || action === "sync") {
    store.refresh();
    const targetDir = installAgyPlugin({ scope: "global", features: readPluginFeatures(store) });
    notify(
      ctx,
      action === "reinstall"
        ? `Antigravity: reinstalled pi-enhanced plugin at ${targetDir}.`
        : `Antigravity: installed and synced pi-enhanced plugin to ${targetDir}.`,
      "info"
    );
    return;
  }

  if (action === "uninstall" || action === "disable" || action === "remove") {
    const { removed, targetDir } = uninstallAgyPlugin({ scope: "global" });
    notify(
      ctx,
      removed
        ? `Antigravity: removed pi-enhanced plugin from ${targetDir}.`
        : `Antigravity: no plugin found at ${targetDir}.`,
      "info"
    );
    return;
  }

  if (action === "status" || action === "") {
    const status = getAgyPluginStatus("global", ctx.cwd, features);
    const stateLabel = status.synced
      ? "synced"
      : status.installed
        ? "installed (needs re-sync)"
        : "not installed";
    notify(
      ctx,
      `Antigravity plugin: ${stateLabel}\n` +
        `Target: ${status.targetDir}\n` +
        `Auto-managed on Antigravity login/logout.\n` +
        `Commands: /antigravity plugin install | reinstall | uninstall | status`,
      "info"
    );
    return;
  }

  notify(ctx, "Usage: /antigravity plugin [install | reinstall | uninstall | status]", "warning");
}

export function registerAntigravity(pi: ExtensionAPI): void {
  // Google Antigravity Additional Terms §6(c) prohibit sharing individual
  // entitlements across multiple users. Never register Antigravity virtual
  // models, pipe mode, or commands inside Discord/WhatsApp gateway children.
  if (isGatewayChildProcess()) return;

  registerPipeRenderer(pi);
  registerPipeMode(pi);

  const settingsStore = EnhancedSettingsStore.getInstance();
  const syncIfInstalled = () => {
    try {
      const features = readPluginFeatures(settingsStore);
      const status = getAgyPluginStatus("global", currentCwd, features);
      if (status.installed && !status.synced) {
        installAgyPlugin({ scope: "global", features });
      }
    } catch {
      // Never block Pi startup or session lifecycle on plugin sync failures.
    }
  };

  let registered: AgyModelEntry[] = [];
  let currentCwd = process.cwd();
  let lastDiscoveredAt = 0;
  let restoreRefreshHook: (() => void) | undefined;

  const syncDiscoveredModels = async (
    cwd: string,
    signal?: AbortSignal
  ): Promise<AgyModelEntry[]> => {
    const discovered = await discoverAndCacheModels(cwd, signal);
    if (discovered && !signal?.aborted) {
      lastDiscoveredAt = Date.now();
      registered = registerModelCatalog(pi, discovered, registered);
      loginHook.setSignedIn(true);
      return discovered;
    }
    return registered;
  };

  const syncPluginAfterLogin = (): boolean => {
    try {
      settingsStore.refresh();
      const features = readPluginFeatures(settingsStore);
      syncGlobalAgyPlugin(true, features);
      return getAgyPluginStatus("global", currentCwd, features).synced;
    } catch {
      // Never fail or block a completed sign-in on plugin sync errors.
      return false;
    }
  };

  const removePluginAfterLogout = (): boolean => {
    try {
      return uninstallAgyPlugin({ scope: "global" }).removed;
    } catch {
      // Never fail or block logout cleanup on plugin removal errors.
      return false;
    }
  };

  const triggerUsageRefresh = (signal?: AbortSignal): Promise<void> => {
    clearAntigravityUsageState();
    pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: true });
    return refreshAntigravityUsageNow(signal)
      .catch(() => undefined)
      .finally(() => {
        pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: true });
      })
      .then(() => undefined);
  };

  const syncModelsAndUsage = async (
    cwd: string,
    signal?: AbortSignal
  ): Promise<AgyModelEntry[]> => {
    const usageRefresh = triggerUsageRefresh(signal);
    const [models] = await Promise.all([
      syncDiscoveredModels(cwd, signal),
      waitAtMost(usageRefresh, LOGIN_USAGE_WAIT_MS, signal),
    ]);
    return models;
  };

  const completeAfterLogin = async (
    cwd: string,
    signal?: AbortSignal
  ): Promise<{ models: AgyModelEntry[]; pluginSynced: boolean }> => {
    loginHook.setSignedIn(true);
    const pluginSynced = syncPluginAfterLogin();
    const models = await syncModelsAndUsage(cwd, signal);
    return { models, pluginSynced };
  };

  const createPostLoginStep = (
    cwd: string,
    onCompleted: (result: { models: AgyModelEntry[]; pluginSynced: boolean }) => void
  ) => ({
    message: "Syncing plugin and discovering Antigravity models...",
    run: async (signal: AbortSignal) => {
      onCompleted(await completeAfterLogin(cwd, signal));
    },
  });

  const clearAfterLogout = (): { pluginRemoved: boolean } => {
    lastDiscoveredAt = 0;
    loginHook.setSignedIn(false);
    clearCachedModels();
    registered = registerModelCatalog(pi, [], registered);
    const pluginRemoved = removePluginAfterLogout();
    clearAntigravityUsageState({ signedOut: true });
    pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: false });
    return { pluginRemoved };
  };

  const loginHook = createAgyLoginHook({
    hasModels: () => registered.length > 0,
    onLoginSuccess: (ctx, signal) => completeAfterLogin(ctx.cwd, signal),
    onLogoutSuccess: () => {
      clearAfterLogout();
    },
  });

  const installModelRefreshHook = (ctx: ExtensionContext) => {
    if (restoreRefreshHook) return;
    const modelRegistry = ctx.modelRegistry as unknown as {
      runtime?: {
        refresh?: (options?: {
          allowNetwork?: boolean;
          providers?: readonly string[];
          signal?: AbortSignal;
        }) => Promise<unknown>;
        modelNetworkEnabled?: boolean;
      };
    };
    const runtime = modelRegistry?.runtime;
    if (!runtime || typeof runtime.refresh !== "function") return;

    const nativeRefresh = runtime.refresh;
    const hookedRefresh = async (
      options: { allowNetwork?: boolean; providers?: readonly string[]; signal?: AbortSignal } = {}
    ) => {
      const allowNetwork =
        (options.allowNetwork ?? runtime.modelNetworkEnabled ?? true) &&
        process.env.PI_OFFLINE === undefined;
      const includesAgy = !options.providers || options.providers.includes(AGY_PROVIDER_ID);
      const recentlyDiscovered = Date.now() - lastDiscoveredAt < 5_000;

      if (!allowNetwork || !includesAgy || recentlyDiscovered || options.signal?.aborted) {
        return nativeRefresh.call(runtime, options);
      }

      // Run after nativeRefresh settles so updating virtual models never triggers
      // a background `allowNetwork: false` refresh that aborts other providers.
      const [result, discovered] = await Promise.all([
        nativeRefresh.call(runtime, options),
        discoverAndCacheModels(currentCwd, options.signal).catch(() => undefined),
      ]);

      if (discovered && !options.signal?.aborted) {
        lastDiscoveredAt = Date.now();
        loginHook.setSignedIn(true);
        if (!catalogsEqual(registered, discovered)) {
          registered = registerModelCatalog(pi, discovered, registered);
        }
      }
      return result;
    };

    runtime.refresh = hookedRefresh;
    restoreRefreshHook = () => {
      if (runtime.refresh === hookedRefresh) {
        runtime.refresh = nativeRefresh;
      }
    };
  };

  pi.on("session_start", (_event, ctx) => {
    currentCwd = ctx.cwd;
    syncIfInstalled();
    installModelRefreshHook(ctx);
    loginHook.attach(ctx);
  });

  const unsubscribeSettings = settingsStore.onChange((settings, changedKey) => {
    if (
      changedKey &&
      changedKey !== "scout.interceptShell" &&
      changedKey !== "compressor.enabled" &&
      changedKey !== "prompt.nonhuman"
    ) {
      return;
    }
    try {
      const features = {
        scoutInterceptShell: settings["scout.interceptShell"],
        compressorEnabled: settings["compressor.enabled"],
        nonhumanEnabled: settings["prompt.nonhuman"],
      };
      const status = getAgyPluginStatus("global", currentCwd, features);
      if (status.installed && !status.synced) {
        installAgyPlugin({ scope: "global", features });
      }
    } catch {
      // Best-effort background sync; explicit /antigravity plugin surfaces errors.
    }
  });

  pi.on("session_shutdown", () => {
    unsubscribeSettings();
    restoreRefreshHook?.();
    restoreRefreshHook = undefined;
    loginHook.restore();
  });

  // Register cached models immediately so /model is populated at startup.
  // Live discovery runs whenever Pi refreshes model catalogs (such as opening /model)
  // or via `/antigravity refresh`.
  try {
    registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
  } catch {
    // A catalog failure must not break extension loading.
  }

  pi.registerCommand("antigravity", {
    description:
      "Open Antigravity dialog (or install & sign in when agy is missing); subcommands: status, account, setup, install, update, login, logout, refresh, permission, plugin, compact, resume, sync, fork, detach, sessions",
    getArgumentCompletions: (argumentPrefix: string) => {
      const trimmed = argumentPrefix.trimStart();
      if (!trimmed.includes(" ")) {
        const prefix = trimmed.toLowerCase();
        const matches = ANTIGRAVITY_SUBCOMMANDS.filter((item) => item.value.startsWith(prefix));
        return matches.length > 0 ? matches.map((item) => ({ ...item })) : null;
      }
      const hasTrailingSpace = /\s$/.test(argumentPrefix);
      const parts = trimmed.split(/\s+/);
      const sub = parts[0] ?? "";
      const rest = hasTrailingSpace ? [...parts.slice(1), ""] : parts.slice(1);
      const last = rest[rest.length - 1]?.toLowerCase() ?? "";
      if (sub === "account") {
        if (rest.length <= 1) {
          const accountActions = [
            { value: "account list", label: "list", description: "List configured Antigravity profiles" },
            { value: "account use", label: "use", description: "Switch active Antigravity profile" },
            { value: "account add", label: "add", description: "Create and sign in to a new profile" },
            { value: "account remove", label: "remove", description: "Sign out and remove a named profile" },
          ].filter((item) => item.label.startsWith(last));
          return accountActions.length > 0 ? accountActions : null;
        }
        const subAction = rest[0]?.toLowerCase();
        if (rest.length === 2 && (subAction === "use" || subAction === "remove")) {
          const candidates = listAgyProfiles()
            .filter((p) => (subAction === "remove" ? !p.isDefault : true))
            .filter((p) => p.name.startsWith(last));
          return candidates.length > 0
            ? candidates.map((p) => ({
                value: `account ${subAction} ${p.name}`,
                label: p.name,
                description: [p.email, p.active ? "active" : undefined].filter(Boolean).join(" · ") || undefined,
              }))
            : null;
        }
        return null;
      }
      if (sub === "login") {
        return "--no-browser".startsWith(last)
          ? [{ value: "login --no-browser", label: "--no-browser", description: "Print sign-in URL and paste code" }]
          : null;
      }
      if (sub === "permission") {
        const choices = ANTIGRAVITY_TOOL_PERMISSIONS.filter((item) => item.startsWith(last));
        return choices.length > 0
          ? choices.map((item) => ({
              value: `permission ${item}`,
              label: item,
              description: TOOL_PERMISSION_DESCRIPTIONS[item],
            }))
          : null;
      }
      if (sub === "plugin") {
        const pluginActions = ["install", "reinstall", "uninstall", "status"].filter((item) => item.startsWith(last));
        return pluginActions.length > 0
          ? pluginActions.map((item) => ({ value: `plugin ${item}`, label: item }))
          : null;
      }
      return null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const [action = "", ...rest] = args.trim() ? args.trim().split(/\s+/) : [];

      const formatProfileChoice = (profile: AgyProfileInfo): string => {
        const parts = [profile.name];
        if (profile.email) parts.push(`— ${profile.email}`);
        if (profile.active) parts.push("(active)");
        return parts.join(" ");
      };

      const applyProfileSwitch = async (
        targetName: string,
        flow?: TuiFlowSession
      ): Promise<{ detection?: AgyDetection; notice: AntigravityDialogNotice }> => {
        const target = getAgyProfile(targetName);
        if (!target) {
          return {
            notice: { text: `Antigravity profile "${targetName}" does not exist.`, level: "warning" },
          };
        }

        const previous = getActiveAgyProfileName();
        closePipeProcess();
        setActiveAgyProfile(target.name);
        syncPipeProfileChange(ctx);
        lastDiscoveredAt = 0;
        clearAntigravityUsageState();
        registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);

        const switchWork = async (signal?: AbortSignal) => {
          const detection = await detectAgy(target.name);
          if (signal?.aborted) {
            return { cancelled: true as const, detection };
          }
          if (!detection.ok) {
            loginHook.setSignedIn(false);
            clearCachedModels();
            registered = registerModelCatalog(pi, [], registered);
            clearAntigravityUsageState({ signedOut: true });
            pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: false });
            return { cancelled: false as const, detection, signedIn: false, models: [] as AgyModelEntry[] };
          }
          const signedIn = !detection.auth?.supported || detection.auth.signedIn;
          loginHook.setSignedIn(signedIn);
          if (signedIn) {
            if (detection.auth?.supported && detection.auth.signedIn) {
              syncPluginAfterLogin();
            }
            const models = await syncModelsAndUsage(ctx.cwd, signal);
            return { cancelled: false as const, detection, signedIn: true, models };
          }
          clearCachedModels();
          registered = registerModelCatalog(pi, [], registered);
          clearAntigravityUsageState({ signedOut: true });
          pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: false });
          return { cancelled: false as const, detection, signedIn: false, models: [] as AgyModelEntry[] };
        };

        const outcome = flow
          ? await flow.runProgress(
              "Switch Antigravity Account",
              `Switching to profile "${target.name}"...`,
              (hooks) => switchWork(hooks.signal)
            )
          : await switchWork();

        if (outcome.cancelled) {
          setActiveAgyProfile(previous);
          syncPipeProfileChange(ctx);
          registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
          loginHook.refreshAuthStatus(true);
          clearAntigravityUsageState();
          return {
            notice: { text: "Profile switch cancelled.", level: "info" },
          };
        }

        const refreshedTarget = getAgyProfile(target.name) ?? target;
        const emailNote = refreshedTarget.email ? ` (${refreshedTarget.email})` : "";
        if (!outcome.detection.ok) {
          return {
            detection: outcome.detection,
            notice: {
              text: `Switched to profile "${target.name}". ${outcome.detection.problems.join(" ")}`,
              level: "warning",
            },
          };
        }
        if (!outcome.signedIn) {
          return {
            detection: outcome.detection,
            notice: {
              text: `Switched to profile "${target.name}" (not signed in yet — sign in to discover models).`,
              level: "info",
            },
          };
        }
        const modelNote = outcome.models.length > 0 ? ` · ${outcome.models.length} models ready` : "";
        return {
          detection: outcome.detection,
          notice: {
            text: `Switched to profile "${target.name}"${emailNote}${modelNote}.`,
            level: "success",
          },
        };
      };

      const addAndLoginProfile = async (
        rawName: string,
        opts: { noBrowser?: boolean; flow?: TuiFlowSession } = {}
      ): Promise<{ detection?: AgyDetection; notice: AntigravityDialogNotice }> => {
        const name = normalizeAgyProfileName(rawName);
        if (!name) {
          return {
            notice: {
              text: `Invalid profile name "${rawName}". Use 1-32 lowercase letters, numbers, '-' or '_' (starting with a letter or digit).`,
              level: "warning",
            },
          };
        }
        if (getAgyProfile(name)) {
          return {
            notice: { text: `Antigravity profile "${name}" already exists.`, level: "warning" },
          };
        }

        const previous = getActiveAgyProfileName();
        closePipeProcess();
        createAgyProfile(name);
        setActiveAgyProfile(name);
        syncPipeProfileChange(ctx);
        clearAntigravityUsageState();

        let models: AgyModelEntry[] = [];
        let pluginSynced = false;
        const result = await loginAgyCli(ctx, {
          noBrowser: opts.noBrowser,
          flow: opts.flow,
          profileName: name,
          afterAuth: createPostLoginStep(ctx.cwd, (completed) => {
            models = completed.models;
            pluginSynced = completed.pluginSynced;
          }),
        });

        if (result.ok) {
          loginHook.setSignedIn(true);
          if (!pluginSynced) {
            pluginSynced = syncPluginAfterLogin();
          }
          const created = getAgyProfile(name);
          const emailNote = created?.email ? ` (${created.email})` : "";
          const modelHint =
            models.length > 0
              ? ` ${models.length} models ready — pick one in /model.`
              : " Run /antigravity refresh to load models.";
          const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
          return {
            detection: result.detection,
            notice: {
              text: `Added and signed in to profile "${name}"${emailNote}.${modelHint}${pluginHint}`,
              level: "success",
            },
          };
        }

        if (result.cancelled) {
          deleteAgyProfile(name);
          setActiveAgyProfile(previous);
          syncPipeProfileChange(ctx);
          registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
          loginHook.refreshAuthStatus(true);
          clearAntigravityUsageState();
          return {
            notice: { text: `Cancelled adding profile "${name}".`, level: "info" },
          };
        }

        // Keep the profile active so the user can retry Sign in immediately.
        lastDiscoveredAt = 0;
        loginHook.setSignedIn(false);
        clearCachedModels();
        registered = registerModelCatalog(pi, [], registered);
        clearAntigravityUsageState({ signedOut: true });
        pi.events.emit(EXTERNAL_AUTH_CHANGED, { provider: AGY_PROVIDER_ID, signedIn: false });
        return {
          detection: result.detection,
          notice: {
            text: `Created profile "${name}", but sign-in did not complete: ${result.message.replace(/^Antigravity:\s*/i, "")}`,
            level: result.level ?? "warning",
          },
        };
      };

      const removeProfile = async (
        targetName: string,
        opts: { skipConfirm?: boolean; flow?: TuiFlowSession } = {}
      ): Promise<{ detection?: AgyDetection; notice: AntigravityDialogNotice; cancelled?: boolean }> => {
        const target = getAgyProfile(targetName);
        if (!target) {
          return {
            notice: { text: `Antigravity profile "${targetName}" does not exist.`, level: "warning" },
          };
        }
        if (target.isDefault) {
          return {
            notice: { text: `Cannot remove the "${DEFAULT_AGY_PROFILE_NAME}" profile.`, level: "warning" },
          };
        }

        if (ctx.hasUI && !opts.skipConfirm) {
          const emailNote = target.email ? ` (${target.email})` : "";
          const confirmContent = {
            title: "Remove Antigravity Profile",
            plainBody: `Sign out and delete isolated Antigravity profile "${target.name}"${emailNote}?`,
          };
          const confirmed = opts.flow
            ? await opts.flow.confirm(confirmContent)
            : await confirmAgyPrompt(ctx, confirmContent);
          if (!confirmed) {
            return {
              cancelled: true,
              notice: { text: `Kept profile "${target.name}".`, level: "info" },
            };
          }
        }

        const wasActive = target.active;
        if (wasActive) {
          closePipeProcess();
        }
        // Best-effort CLI logout inside the target profile before deleting its directory.
        try {
          await logoutAgyCli(ctx, {
            profileName: target.name,
            skipConfirm: true,
            flow: opts.flow,
          });
        } catch {
          // Directory cleanup proceeds even if CLI logout could not run.
        }

        deleteAgyProfile(target.name);
        if (!wasActive) {
          return {
            notice: { text: `Removed profile "${target.name}".`, level: "info" },
          };
        }

        const switched = await applyProfileSwitch(DEFAULT_AGY_PROFILE_NAME, opts.flow);
        return {
          detection: switched.detection,
          notice: {
            text: `Removed profile "${target.name}" and switched back to "${DEFAULT_AGY_PROFILE_NAME}".`,
            level: "info",
          },
        };
      };

      const runAccountPicker = async (
        flow?: TuiFlowSession
      ): Promise<{ detection?: AgyDetection; notice?: AntigravityDialogNotice }> => {
        const profiles = listAgyProfiles();
        const profileChoices = profiles.map(formatProfileChoice);
        const addChoice = "Add account profile";
        const removeChoice = "Remove account profile";
        const removable = profiles.filter((p) => !p.isDefault);
        const choices = [
          ...profileChoices,
          addChoice,
          ...(removable.length > 0 ? [removeChoice] : []),
        ];

        const selected = flow
          ? await flow.select("Antigravity Account", choices)
          : await ctx.ui.select("Antigravity Account", choices);
        if (!selected) return {};

        if (selected === addChoice) {
          const validateName = (value: string): string | undefined => {
            const normalized = normalizeAgyProfileName(value);
            if (!normalized) {
              return "Use 1-32 lowercase letters, numbers, '-' or '_' (starting with a letter or digit).";
            }
            if (getAgyProfile(normalized)) {
              return `Profile "${normalized}" already exists.`;
            }
            return undefined;
          };

          const rawName = flow
            ? await flow.input("New Antigravity Profile", "e.g. work or personal", {
                description: "Creates an isolated agy profile directory and signs in via agy login.",
                validate: validateName,
              })
            : await ctx.ui.input("New Antigravity profile name (e.g. work, personal):", "work");
          if (!rawName?.trim()) {
            return { notice: { text: "Cancelled adding profile.", level: "info" } };
          }
          return addAndLoginProfile(rawName, { flow });
        }

        if (selected === removeChoice) {
          const removeChoices = removable.map(formatProfileChoice);
          const pickRemove = flow
            ? await flow.select("Remove Antigravity Profile", removeChoices)
            : await ctx.ui.select("Remove Antigravity Profile", removeChoices);
          if (!pickRemove) return {};
          const removeIdx = removeChoices.indexOf(pickRemove);
          const target = removable[removeIdx];
          if (!target) return {};
          return removeProfile(target.name, { flow });
        }

        const chosenIndex = profileChoices.indexOf(selected);
        const chosenProfile = profiles[chosenIndex];
        if (!chosenProfile) return {};
        if (chosenProfile.active) {
          return {
            notice: {
              text: `Already using profile "${chosenProfile.name}"${chosenProfile.email ? ` (${chosenProfile.email})` : ""}.`,
              level: "info",
            },
          };
        }
        return applyProfileSwitch(chosenProfile.name, flow);
      };

      if (action === "account") {
        const subAction = (rest[0] ?? "").toLowerCase();
        if (!subAction || subAction === "list") {
          if (!subAction && ctx.hasUI && rest.length === 0) {
            if (rejectIfPipeBusy(ctx)) return;
            const outcome = canUseCustomTui(ctx)
              ? await runInTuiFlow(ctx, (flow) => runAccountPicker(flow))
              : await runAccountPicker(undefined);
            if (outcome.notice) {
              notify(
                ctx,
                outcome.notice.text,
                outcome.notice.level === "success" ? "info" : (outcome.notice.level ?? "info")
              );
            }
            return;
          }
          const profiles = listAgyProfiles();
          const lines = profiles.map((p) => {
            const parts = [p.name];
            if (p.email) parts.push(`(${p.email})`);
            if (p.active) parts.push("[active]");
            return `  ${parts.join(" ")}`;
          });
          notify(ctx, `Antigravity profiles:\n${lines.join("\n")}`, "info");
          return;
        }

        if (subAction === "use" || subAction === "switch") {
          if (rejectIfPipeBusy(ctx)) return;
          const targetName = rest[1];
          if (!targetName || rest.length > 2) {
            notify(ctx, "Antigravity: Usage: /antigravity account use <name>", "warning");
            return;
          }
          const outcome = await applyProfileSwitch(targetName);
          notify(
            ctx,
            outcome.notice.text,
            outcome.notice.level === "success" ? "info" : (outcome.notice.level ?? "info")
          );
          return;
        }

        if (subAction === "add") {
          if (rejectIfPipeBusy(ctx)) return;
          const targetName = rest[1];
          const flags = parseLifecycleFlags(rest.slice(2), { noBrowser: true });
          if (!targetName || flags.error) {
            notify(
              ctx,
              `Antigravity: ${flags.error ?? "Missing profile name."} Usage: /antigravity account add <name> [--no-browser]`,
              "warning"
            );
            return;
          }
          const outcome = await addAndLoginProfile(targetName, { noBrowser: flags.noBrowser });
          notify(
            ctx,
            outcome.notice.text,
            outcome.notice.level === "success" ? "info" : (outcome.notice.level ?? "info")
          );
          return;
        }

        if (subAction === "remove" || subAction === "rm" || subAction === "delete") {
          if (rejectIfPipeBusy(ctx)) return;
          const targetName = rest[1];
          if (!targetName || rest.length > 2) {
            notify(ctx, "Antigravity: Usage: /antigravity account remove <name>", "warning");
            return;
          }
          const outcome = await removeProfile(targetName);
          notify(
            ctx,
            outcome.notice.text,
            outcome.notice.level === "success" ? "info" : (outcome.notice.level ?? "info")
          );
          return;
        }

        notify(
          ctx,
          "Usage: /antigravity account [list | use <name> | add <name> [--no-browser] | remove <name>]",
          "warning"
        );
        return;
      }

      if (action === "setup") {
        if (rejectIfPipeBusy(ctx)) return;
        const flags = parseLifecycleFlags(rest, { acceptTerms: true, noBrowser: true, dir: true });
        if (flags.error) {
          notify(ctx, `Antigravity: ${flags.error} Usage: /antigravity setup [--no-browser] [--dir <path>]`, "warning");
          return;
        }
        let models: AgyModelEntry[] = [];
        let pluginSynced = false;
        const result = await setupAgyCli(ctx, {
          acceptTerms: flags.acceptTerms,
          noBrowser: flags.noBrowser,
          customDir: flags.customDir,
          afterAuth: createPostLoginStep(ctx.cwd, (completed) => {
            models = completed.models;
            pluginSynced = completed.pluginSynced;
          }),
        });
        if (!result.ok) {
          loginHook.refreshAuthStatus(true);
          notify(ctx, result.message, result.level ?? "warning");
          return;
        }
        loginHook.setSignedIn(true);
        if (!pluginSynced) {
          pluginSynced = syncPluginAfterLogin();
        }
        const modelHint =
          models.length > 0
            ? ` ${models.length} models ready — pick one in /model to chat through Antigravity.`
            : " Run /antigravity refresh once signed in to load models.";
        const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
        notify(ctx, `${result.message}${modelHint}${pluginHint}`, result.level ?? "info");
        return;
      }

      if (action === "install") {
        if (rejectIfPipeBusy(ctx)) return;
        const flags = parseLifecycleFlags(rest, { acceptTerms: true, dir: true });
        if (flags.error) {
          notify(ctx, `Antigravity: ${flags.error} Usage: /antigravity install [--dir <path>] [--accept-terms]`, "warning");
          return;
        }
        const result = await installAgyCli(ctx, {
          acceptTerms: flags.acceptTerms,
          customDir: flags.customDir,
        });
        if (result.ok && result.changed) {
          const detected = await detectAgy();
          const signedIn = detected.ok && (!detected.auth?.supported || detected.auth.signedIn);
          loginHook.setSignedIn(signedIn);
          if (signedIn) {
            if (detected.auth?.supported && detected.auth.signedIn) {
              syncPluginAfterLogin();
            }
            await syncModelsAndUsage(ctx.cwd);
          }
        }
        notify(ctx, result.message, result.level ?? (result.ok ? "info" : "warning"));
        return;
      }

      if (action === "update") {
        if (rejectIfPipeBusy(ctx)) return;
        if (rest.length > 0) {
          notify(ctx, "Antigravity: Usage: /antigravity update", "warning");
          return;
        }
        let models: AgyModelEntry[] = [];
        const result = await updateAgyCli(ctx, {
          afterUpdate: {
            message: "Discovering Antigravity models...",
            run: async (signal) => {
              models = await syncDiscoveredModels(ctx.cwd, signal);
            },
          },
        });
        if (result.ok) {
          const modelNote = models.length > 0 ? ` (${models.length} models ready)` : "";
          notify(ctx, `${result.message}${modelNote}`, result.level ?? "info");
          return;
        }
        notify(ctx, result.message, result.level ?? "error");
        return;
      }

      if (action === "login") {
        if (rejectIfPipeBusy(ctx)) return;
        const flags = parseLifecycleFlags(rest, { noBrowser: true });
        if (flags.error) {
          notify(ctx, `Antigravity: ${flags.error} Usage: /antigravity login [--no-browser]`, "warning");
          return;
        }
        let models: AgyModelEntry[] = [];
        let pluginSynced = false;
        const result = await loginAgyCli(ctx, {
          noBrowser: flags.noBrowser,
          afterAuth: createPostLoginStep(ctx.cwd, (completed) => {
            models = completed.models;
            pluginSynced = completed.pluginSynced;
          }),
        });
        if (result.ok) {
          loginHook.setSignedIn(true);
          if (!pluginSynced) {
            pluginSynced = syncPluginAfterLogin();
          }
          const modelHint =
            models.length > 0
              ? ` ${models.length} models ready — pick one in /model.`
              : " Run /antigravity refresh to load models.";
          const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
          notify(ctx, `${result.message}${modelHint}${pluginHint}`, result.level ?? "info");
          return;
        }
        loginHook.refreshAuthStatus(true);
        notify(ctx, result.message, result.level ?? "warning");
        return;
      }

      if (action === "logout") {
        if (rejectIfPipeBusy(ctx)) return;
        if (rest.length > 0) {
          notify(ctx, "Antigravity: Usage: /antigravity logout", "warning");
          return;
        }
        const result = await logoutAgyCli(ctx);
        let pluginRemoved = false;
        if (result.ok) {
          pluginRemoved = clearAfterLogout().pluginRemoved;
        } else if (!result.cancelled) {
          if (result.detection?.auth?.supported) {
            loginHook.setSignedIn(result.detection.auth.signedIn);
          } else {
            loginHook.refreshAuthStatus(true);
          }
        }
        const pluginHint = pluginRemoved ? " Removed pi-enhanced Compressor/Scout plugin." : "";
        notify(ctx, `${result.message}${pluginHint}`, result.level ?? (result.ok ? "info" : "warning"));
        return;
      }

      if (action === "permission") {
        settingsStore.refresh();
        const current = settingsStore.get("antigravity.toolPermission");
        if (rest.length === 0) {
          if (!ctx.hasUI) {
            notify(
              ctx,
              `Antigravity tool permission: ${current} (allowed: ${ANTIGRAVITY_TOOL_PERMISSIONS.join(", ")})`,
              "info"
            );
            return;
          }
          const chosen = await selectToolPermission(ctx, current);
          if (!chosen) return;
          if (chosen === current) {
            notify(ctx, `Antigravity tool permission is already "${current}".`, "info");
            return;
          }
          settingsStore.set("antigravity.toolPermission", chosen);
          notify(
            ctx,
            `Antigravity tool permission set to "${chosen}".${formatPermissionAppliedNote()}`,
            "info"
          );
          return;
        }
        if (rest.length > 1) {
          notify(
            ctx,
            `Antigravity: Usage: /antigravity permission [${ANTIGRAVITY_TOOL_PERMISSIONS.join("|")}]`,
            "warning"
          );
          return;
        }
        const parsed = parseAntigravityToolPermission(rest[0]);
        if (!parsed) {
          notify(
            ctx,
            `Antigravity: invalid tool permission "${rest[0]}". Allowed: ${ANTIGRAVITY_TOOL_PERMISSIONS.join(", ")}.`,
            "warning"
          );
          return;
        }
        settingsStore.set("antigravity.toolPermission", parsed);
        notify(
          ctx,
          `Antigravity tool permission set to "${parsed}".${formatPermissionAppliedNote()}`,
          "info"
        );
        return;
      }

      if (action === "plugin") {
        handlePluginCommand(rest[0], ctx);
        return;
      }

      if (action === "refresh") {
        const discovered = await discoverAndCacheModels(ctx.cwd);
        const models = discovered ?? loadCachedModels() ?? [];
        registered = registerModelCatalog(pi, models, registered);
        if (discovered && discovered.length > 0) {
          lastDiscoveredAt = Date.now();
          loginHook.setSignedIn(true);
          void triggerUsageRefresh();
        }
        const message =
          models.length > 0
            ? `Antigravity: ${models.length} models refreshed. Pick one in /model to route chat through Antigravity.`
            : "Antigravity: no models discovered. Run /antigravity setup (or /antigravity login) to install and sign in.";
        if (ctx.hasUI) ctx.ui.notify(message, models.length > 0 ? "info" : "warning");
        else console.log(message);
        return;
      }

      if (action === "compact") {
        const instructions = rest.join(" ").trim() || undefined;
        await runPipeCompact(pi, ctx, instructions);
        return;
      }

      if (action === "resume") {
        await handleResume(pi, rest[0], ctx);
        return;
      }

      if (action === "sync") {
        await handleSync(pi, ctx);
        return;
      }

      if (action === "fork") {
        await handleFork(ctx);
        return;
      }

      if (action === "detach") {
        if (!isPipeArmed()) {
          notify(ctx, "Antigravity: pipe mode is off. Select an Antigravity model in /model first.", "warning");
          return;
        }
        const wasResume = pendingSessionResume();
        const wasFork = pendingSessionFork();
        detachSession(pi);
        notify(
          ctx,
          wasResume
            ? `Antigravity: detached from session ${wasResume}. The next turn starts a new session.`
            : wasFork
              ? `Antigravity: cancelled pending fork of ${wasFork}. The next turn starts a new session.`
              : "Antigravity: there was no session to detach. The next turn starts a new session.",
          "info"
        );
        return;
      }

      if (action === "sessions") {
        const sessions = await listAgySessions(ctx.cwd);
        const bound = pendingSessionResume();
        const lines = sessions.map((session) => formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: bound }));
        notify(
          ctx,
          sessions.length > 0
            ? `Antigravity sessions (${sessions.length}):\n${lines.join("\n")}`
            : "Antigravity: no sessions reported for this workspace.",
          sessions.length > 0 ? "info" : "warning"
        );
        return;
      }

      const printStatusReport = async (): Promise<void> => {
        const detection = await detectAgy();
        const report = formatDetectionReport(detection, loadCachedModels() ?? []);
        const pluginStatus = getAgyPluginStatus("global", ctx.cwd, readPluginFeatures(settingsStore));
        report.push(
          `Plugin: ${
            pluginStatus.synced
              ? `synced (${pluginStatus.targetDir})`
              : pluginStatus.installed
                ? `installed, out of sync (${pluginStatus.targetDir})`
                : "not installed (run /antigravity plugin install)"
          }`
        );
        const binding = activeBinding(ctx);
        const nextResume = pendingSessionResume();
        const nextFork = pendingSessionFork();
        report.push(
          `Session: ${
            nextResume
              ? `${nextResume}${binding?.model ? ` (${binding.model})` : ""}`
              : nextFork
                ? `none — next turn forks ${nextFork}${binding?.model ? ` (${binding.model})` : ""}`
                : "none — the next turn starts one"
          }`
        );
        if (isForkedSession(ctx)) {
          report.push(
            nextFork
              ? "Fork: inherits parent Antigravity context via `session/fork` on the next turn (`/antigravity detach` to start blank, `/antigravity resume` to attach another)."
              : nextResume
                ? "Fork: using its own Antigravity session."
                : "Fork: starts its own Antigravity session; `/antigravity resume` attaches an existing one."
          );
        }
        if (detection.ok) {
          report.push("");
          if (detection.auth?.supported && !detection.auth.signedIn) {
            report.push("Run /antigravity login (or /antigravity setup) to sign in and discover models.");
          } else {
            report.push(
              `Select an ${AGY_PROVIDER_ID}/* model in /model to chat through Antigravity, ` +
                "or set Subagent Model (subagent.model) in /settings-enhanced to delegate via 'subagent'."
            );
          }
        } else {
          report.push("");
          report.push("Run /antigravity setup (or /antigravity install) to install the official `agy` CLI and sign in.");
        }
        notify(ctx, report.join("\n"), detection.ok ? "info" : "warning");
      };

      interface DialogLoopOutcome {
        postCloseAction?: "fork";
        notifyAfter?: { text: string; level: "info" | "warning" | "error" };
      }

      const runDialogLoop = async (
        initialNotice?: AntigravityDialogNotice,
        initialDetection?: AgyDetection,
        flow?: TuiFlowSession
      ): Promise<DialogLoopOutcome | void> => {
        let notice: AntigravityDialogNotice | undefined = initialNotice;
        let selectedAction: AntigravityDialogAction | undefined;
        let pendingDetection: AgyDetection | undefined = initialDetection;

        while (!flow?.aborted) {
          const detection =
            pendingDetection ??
            (flow
              ? await flow.runProgress("Antigravity", "Checking Antigravity status...", () => detectAgy())
              : await detectAgy());
          pendingDetection = undefined;
          if (flow?.aborted) return;
          if (!detection.ok) {
            return {
              notifyAfter: {
                text: notice?.text ?? "Antigravity CLI ('agy') was not found. Run /antigravity to install it.",
                level: "warning",
              },
            };
          }

          const profiles = listAgyProfiles();
          const activeProfile = detection.profile ?? getActiveAgyProfileName();
          const pluginStatus = getAgyPluginStatus("global", ctx.cwd, readPluginFeatures(settingsStore));
          const toolPermission = settingsStore.get("antigravity.toolPermission");
          const binding = activeBinding(ctx);
          const nextResume = pendingSessionResume();
          const nextFork = pendingSessionFork();
          const actionChoice = await showAntigravityDialog(
            ctx,
            {
              detection,
              activeProfile,
              profileCount: profiles.length,
              models: loadCachedModels() ?? [],
              pluginStatus,
              toolPermission,
              pipeArmed: isPipeArmed(),
              planMode: PlanModeManager.getInstance().isEnabled(),
              boundSessionId: nextResume,
              boundModel: binding?.model,
              pendingForkSessionId: nextFork,
              forkedSession: isForkedSession(ctx),
              notice,
              selectedAction,
            },
            flow
          );

          if (!actionChoice || flow?.aborted) return;

          notice = undefined;
          selectedAction = actionChoice;

          if (actionChoice === "login") {
            selectedAction = undefined;
            if (isPipeRunning()) {
              notice = {
                text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
                level: "warning",
              };
              pendingDetection = detection;
              continue;
            }
            let models: AgyModelEntry[] = [];
            let pluginSynced = false;
            const result = await loginAgyCli(ctx, {
              initialDetection: detection,
              flow,
              afterAuth: createPostLoginStep(ctx.cwd, (completed) => {
                models = completed.models;
                pluginSynced = completed.pluginSynced;
              }),
            });
            if (result.ok) {
              loginHook.setSignedIn(true);
              if (!pluginSynced) {
                pluginSynced = syncPluginAfterLogin();
              }
              pendingDetection = result.detection ?? detection;
              const modelHint =
                models.length > 0
                  ? ` ${models.length} models ready — pick one in /model.`
                  : " Select Refresh models to load models.";
              const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
              notice = { text: `${result.message}${modelHint}${pluginHint}`, level: "success" };
            } else {
              loginHook.refreshAuthStatus(true);
              pendingDetection = result.detection ?? detection;
              notice = {
                text: result.message,
                level: result.cancelled ? "info" : (result.level ?? "warning"),
              };
            }
            continue;
          }

          if (actionChoice === "account") {
            if (isPipeRunning()) {
              pendingDetection = detection;
              notice = {
                text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
                level: "warning",
              };
              continue;
            }
            const accountOutcome = await runAccountPicker(flow);
            pendingDetection = accountOutcome.detection ?? (accountOutcome.notice ? undefined : detection);
            notice = accountOutcome.notice;
            continue;
          }

          if (actionChoice === "refresh") {
            pendingDetection = detection;
            let cancelled = false;
            const discovered = flow
              ? await flow.runProgress(
                  "Refresh Antigravity Models",
                  "Discovering Antigravity models...",
                  async (hooks) => {
                    const result = await discoverAndCacheModels(ctx.cwd, hooks.signal);
                    cancelled = hooks.signal.aborted;
                    return result;
                  }
                )
              : await discoverAndCacheModels(ctx.cwd);
            if (cancelled) {
              notice = { text: "Model refresh cancelled.", level: "info" };
              continue;
            }
            if (discovered && discovered.length > 0) {
              lastDiscoveredAt = Date.now();
              registered = registerModelCatalog(pi, discovered, registered);
              loginHook.setSignedIn(true);
              void triggerUsageRefresh();
              notice = {
                text: `${discovered.length} models refreshed — pick one in /model to route chat through Antigravity.`,
                level: "success",
              };
            } else {
              const cached = loadCachedModels() ?? [];
              registered = registerModelCatalog(pi, cached, registered);
              notice =
                cached.length > 0
                  ? {
                      text: `Could not refresh models; keeping ${cached.length} cached models.`,
                      level: "warning",
                    }
                  : {
                      text: "No models discovered. Sign in or check `agy` status, then try again.",
                      level: "warning",
                    };
            }
            continue;
          }

          if (actionChoice === "tool-permission") {
            const current = settingsStore.get("antigravity.toolPermission");
            const chosen = await selectToolPermission(ctx, current, flow);
            if (!chosen || chosen === current) {
              pendingDetection = detection;
              continue;
            }
            settingsStore.set("antigravity.toolPermission", chosen);
            notice = {
              text: `Tool permission set to "${chosen}".${formatPermissionAppliedNote()}`,
              level: chosen === "always-proceed" ? "warning" : "success",
            };
            continue;
          }

          if (actionChoice === "resume") {
            pendingDetection = detection;
            notice = await runResume(pi, undefined, ctx, flow);
            continue;
          }

          if (actionChoice === "sync") {
            pendingDetection = detection;
            notice = await runSync(pi, ctx, flow);
            continue;
          }

          if (actionChoice === "fork") {
            const leafId = ctx.sessionManager.getLeafId();
            const hasBinding = Boolean(activeBinding(ctx) || pendingSessionResume() || pendingSessionFork());
            if (!leafId || !hasBinding) {
              pendingDetection = detection;
              notice = {
                text: "No Antigravity session to fork yet. Send a turn first or select Resume session.",
                level: "warning",
              };
              continue;
            }
            return { postCloseAction: "fork" };
          }

          if (actionChoice === "detach") {
            pendingDetection = detection;
            const wasResume = pendingSessionResume();
            const wasFork = pendingSessionFork();
            detachSession(pi);
            selectedAction = undefined;
            notice = {
              text: wasResume
                ? `Detached from session ${wasResume}. The next turn starts a new session.`
                : wasFork
                  ? `Cancelled pending fork of ${wasFork}. The next turn starts a new session.`
                  : "There was no session to detach. The next turn starts a new session.",
              level: "info",
            };
            continue;
          }

          if (actionChoice === "compact") {
            pendingDetection = detection;
            if (isPipeRunning()) {
              notice = {
                text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
                level: "warning",
              };
              continue;
            }
            if (!hasCompactableHistory(ctx)) {
              notice = {
                text: "Nothing to compact (no Antigravity conversation history yet).",
                level: "warning",
              };
              continue;
            }
            const compactResult = flow
              ? await flow.runProgress(
                  "Compact Antigravity Session",
                  "Compacting context...",
                  (hooks) =>
                    runPipeCompact(pi, ctx, undefined, {
                      quietSpinner: true,
                      silentStatus: true,
                      signal: hooks.signal,
                    })
                )
              : await runPipeCompact(pi, ctx, undefined, {
                  quietSpinner: true,
                  silentStatus: true,
                });
            if (compactResult.ok) {
              notice = { text: compactResult.message ?? "Compaction complete.", level: "success" };
            } else {
              notice = {
                text: compactResult.error ?? "Compaction failed.",
                level: compactResult.cancelled ? "info" : "warning",
              };
            }
            continue;
          }

          if (actionChoice === "plugin-install" || actionChoice === "plugin-reinstall") {
            const isReinstall = actionChoice === "plugin-reinstall";
            pendingDetection = detection;
            try {
              settingsStore.refresh();
              const features = readPluginFeatures(settingsStore);
              const targetDir = installAgyPlugin({ scope: "global", features });
              selectedAction = isReinstall ? "plugin-reinstall" : undefined;
              notice = {
                text: isReinstall
                  ? `Reinstalled pi-enhanced plugin at ${targetDir}.`
                  : `Installed and synced pi-enhanced plugin to ${targetDir}.`,
                level: "success",
              };
            } catch (error) {
              notice = {
                text: `Failed to ${isReinstall ? "reinstall" : "install"} pi-enhanced plugin: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                level: "error",
              };
            }
            continue;
          }

          if (actionChoice === "update") {
            if (isPipeRunning()) {
              pendingDetection = detection;
              notice = {
                text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
                level: "warning",
              };
              continue;
            }
            let models: AgyModelEntry[] = [];
            const result = await updateAgyCli(ctx, {
              initialDetection: detection,
              flow,
              afterUpdate: {
                message: "Discovering Antigravity models...",
                run: async (signal) => {
                  models = await syncDiscoveredModels(ctx.cwd, signal);
                },
              },
            });
            pendingDetection = result.detection ?? detection;
            if (result.ok) {
              const modelNote = models.length > 0 ? ` (${models.length} models ready)` : "";
              notice = { text: `${result.message}${modelNote}`, level: "success" };
            } else {
              notice = {
                text: result.message,
                level: result.cancelled ? "info" : (result.level ?? "error"),
              };
            }
            continue;
          }

          if (actionChoice === "logout") {
            selectedAction = undefined;
            if (isPipeRunning()) {
              notice = {
                text: "Antigravity is already running a turn. Wait for it to finish or cancel it first.",
                level: "warning",
              };
              pendingDetection = detection;
              continue;
            }
            const result = await logoutAgyCli(ctx, { initialDetection: detection, flow });
            if (result.ok) {
              const { pluginRemoved } = clearAfterLogout();
              pendingDetection = result.detection ?? detection;
              const pluginHint = pluginRemoved ? " Removed pi-enhanced Compressor/Scout plugin." : "";
              notice = { text: `${result.message}${pluginHint}`, level: "info" };
            } else {
              if (!result.cancelled) {
                if (result.detection?.auth?.supported) {
                  loginHook.setSignedIn(result.detection.auth.signedIn);
                } else {
                  loginHook.refreshAuthStatus(true);
                }
              }
              pendingDetection = result.detection ?? detection;
              notice = {
                text: result.message,
                level: result.cancelled ? "info" : (result.level ?? "warning"),
              };
            }
            continue;
          }
        }
      };

      if (action === "status") {
        await printStatusReport();
        return;
      }

      if (action !== "") {
        notify(
          ctx,
          `Antigravity: unknown subcommand "${action}". Run /antigravity to open the dialog, or use: status, account, setup, install, update, login, logout, refresh, permission, plugin, compact, resume, sync, fork, detach, sessions.`,
          "warning"
        );
        return;
      }

      if (!ctx.hasUI) {
        await printStatusReport();
        return;
      }

      const initialDetection = await detectAgy();
      if (!initialDetection.ok && rejectIfPipeBusy(ctx)) return;

      const runInteractiveHub = async (flow?: TuiFlowSession): Promise<DialogLoopOutcome | void> => {
        if (!initialDetection.ok) {
          let models: AgyModelEntry[] = [];
          let pluginSynced = false;
          const setupResult = await setupAgyCli(ctx, {
            initialDetection,
            flow,
            afterAuth: createPostLoginStep(ctx.cwd, (completed) => {
              models = completed.models;
              pluginSynced = completed.pluginSynced;
            }),
          });
          const afterSetup =
            setupResult.detection ??
            (setupResult.changed
              ? flow
                ? await flow.runProgress("Antigravity", "Checking Antigravity status...", () => detectAgy())
                : await detectAgy()
              : initialDetection);
          if (!afterSetup.ok) {
            loginHook.setSignedIn(false);
            return {
              notifyAfter: {
                text: setupResult.message,
                level: setupResult.level ?? "warning",
              },
            };
          }
          if (setupResult.ok) {
            loginHook.setSignedIn(true);
            if (!pluginSynced) {
              pluginSynced = syncPluginAfterLogin();
            }
            const modelHint =
              models.length > 0
                ? ` ${models.length} models ready — pick one in /model.`
                : " Select Refresh models once ready.";
            const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
            return runDialogLoop(
              { text: `${setupResult.message}${modelHint}${pluginHint}`, level: "success" },
              afterSetup,
              flow
            );
          }
          return runDialogLoop(
            {
              text: setupResult.message,
              level: setupResult.cancelled ? "info" : (setupResult.level ?? "warning"),
            },
            afterSetup,
            flow
          );
        }

        return runDialogLoop(undefined, initialDetection, flow);
      };

      const outcome = canUseCustomTui(ctx)
        ? await runInTuiFlow(ctx, (flow) => runInteractiveHub(flow))
        : await runInteractiveHub(undefined);

      if (outcome?.notifyAfter) {
        notify(ctx, outcome.notifyAfter.text, outcome.notifyAfter.level);
      } else if (outcome?.postCloseAction === "fork") {
        await handleFork(ctx);
      }
    },
  });
}
