/**
 * Lightweight startup registration for the Antigravity subsystem.
 *
 * Keeps virtual model catalog registration, transcript renderers, and hook
 * ordering synchronous at boot while lazy-loading pipe-mode runtime, dialogs,
 * lifecycle/install flows, and plugin sync on first actual use.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canDeferInteractiveBoot, createLazyLoader, readDefaultProvider } from "../../lazy-load.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import {
  ANTIGRAVITY_TOOL_PERMISSIONS,
  type AntigravityToolPermission,
} from "../../ux/settings/types.ts";
import { registerExternalCompactor } from "../../ux/usage/external-stats.ts";
import {
  AGY_PROVIDER_ID,
  catalogsEqual,
  discoverAndCacheModels,
  isAgyModel,
  isGatewayChildProcess,
  loadCachedModels,
  registerModelCatalog,
  type AgyModelEntry,
} from "./catalog.ts";
import type { Component } from "@earendil-works/pi-tui";
import type { AntigravityEntryType } from "./entry-renderer.ts";
import { createAgyLoginHook } from "./login-hook.ts";
import {
  hasAntigravityTranscriptActivity,
  isPipeArmed,
} from "./pipe-state.ts";
import { getActiveAgyProfile, listAgyProfiles } from "./profiles.ts";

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

const TOOL_PERMISSION_DESCRIPTIONS: Record<AntigravityToolPermission, string> = {
  "request-review": "Ask before writes, commands, web, and MCP tools",
  "always-proceed": "Run commands, web, and MCP tools without asking",
  strict: "Ask before every tool action, including file reads",
};

const pipeModule = createLazyLoader(() => import("./pipe.ts"));
const entryRendererModule = createLazyLoader(() => import("./entry-renderer.ts"));
const pluginSyncModule = createLazyLoader(() => import("./plugin-sync.ts"));
const antigravityRuntimeModule = createLazyLoader(() => import("./index.ts"));

const ANTIGRAVITY_ENTRY_TYPES: readonly AntigravityEntryType[] = [
  "antigravity-user",
  "antigravity-thinking",
  "antigravity-stream",
  "antigravity-tool",
  "antigravity-turn",
];

function registerLazyPipeRenderer(pi: ExtensionAPI): void {
  for (const type of ANTIGRAVITY_ENTRY_TYPES) {
    pi.registerEntryRenderer(type, (entry, options, theme) => {
      const loaded = entryRendererModule.peek();
      if (loaded) {
        return loaded.renderAntigravityEntry(type, entry, options, theme);
      }
      if (type === "antigravity-tool" && (entry.data as { update?: boolean } | undefined)?.update) {
        void entryRendererModule.load().then((mod) => {
          mod.renderAntigravityEntry(type, entry, options, theme);
        }).catch(() => {});
        return undefined;
      }
      // On `pi -r` / `--continue` of an Antigravity session before pipe.ts finishes
      // loading, load entry-renderer.ts on demand and swap in the real component.
      let inner: Component | undefined;
      let resolved = false;
      void entryRendererModule.load().then((mod) => {
        resolved = true;
        inner = mod.renderAntigravityEntry(type, entry, options, theme) as Component | undefined;
      }).catch(() => {});
      return {
        render(width: number): string[] {
          if (!resolved) {
            const nowLoaded = entryRendererModule.peek();
            if (nowLoaded) {
              resolved = true;
              inner = nowLoaded.renderAntigravityEntry(type, entry, options, theme) as Component | undefined;
            }
          }
          return inner ? [...inner.render(width)] : [];
        },
        invalidate(): void {
          inner?.invalidate?.();
        },
      };
    });
  }
}

function readPluginFeatures(store: EnhancedSettingsStore) {
  return {
    scoutInterceptShell: store.get("scout.interceptShell"),
    compressorEnabled: store.get("compressor.enabled"),
    nonhumanEnabled: store.get("prompt.nonhuman"),
  };
}

function hasInstalledGlobalPluginDir(): boolean {
  try {
    const profile = getActiveAgyProfile();
    return existsSync(join(profile.geminiDir, "config", "plugins", "pi-enhanced"));
  } catch {
    return false;
  }
}

export function registerAntigravity(pi: ExtensionAPI): void {
  // Google Antigravity Additional Terms §6(c) prohibit sharing individual
  // entitlements across multiple users. Never register Antigravity virtual
  // models, pipe mode, or commands inside Discord/WhatsApp gateway children.
  if (isGatewayChildProcess()) return;

  registerLazyPipeRenderer(pi);

  // Lazy pipe-mode hooks: preserve exact hook ordering while loading pipe.ts
  // only when an Antigravity model is active/selected or resumed from transcript.
  registerExternalCompactor(AGY_PROVIDER_ID, async (rawCtx) => {
    const ctx = rawCtx as ExtensionContext;
    const { runPipeCompact } = await pipeModule.load();
    return await runPipeCompact(pi, ctx, undefined, {
      quietSpinner: true,
      silentStatus: true,
    });
  });

  pi.on("model_select", async (event, ctx) => {
    if (!isAgyModel(event.model) && !isPipeArmed() && !pipeModule.peek()) return;
    await entryRendererModule.load();
    const { handlePipeModelSelect } = await pipeModule.load();
    await handlePipeModelSelect(pi, event, ctx);
  });

  pi.on("session_start", async (event, ctx) => {
    const needsPipe =
      isAgyModel(ctx.model) ||
      isPipeArmed() ||
      Boolean(pipeModule.peek()) ||
      hasAntigravityTranscriptActivity(ctx);
    if (!needsPipe) return;
    ensureCachedModelsRegistered();
    await entryRendererModule.load();
    const { handlePipeSessionStart } = await pipeModule.load();
    await handlePipeSessionStart(pi, event, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    pipeModule.peek()?.handlePipeSessionTree(ctx);
  });

  pi.on("session_shutdown", async () => {
    const loaded = pipeModule.peek();
    if (loaded) await loaded.handlePipeSessionShutdown();
  });

  pi.on("input", async (event, ctx) => {
    if (!isPipeArmed()) return { action: "continue" as const };
    const { handlePipeInput } = await pipeModule.load();
    return await handlePipeInput(pi, event, ctx);
  });

  const settingsStore = EnhancedSettingsStore.getInstance();
  let registered: AgyModelEntry[] = [];
  let currentCwd = process.cwd();
  let lastDiscoveredAt = 0;
  let restoreRefreshHook: (() => void) | undefined;
  let deferredPluginSync: NodeJS.Timeout | undefined;
  let deferredCatalogTimer: NodeJS.Timeout | undefined;
  let initialCatalogRegistered = false;

  const ensureCachedModelsRegistered = () => {
    if (initialCatalogRegistered) return;
    initialCatalogRegistered = true;
    try {
      registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
    } catch {
      // A catalog failure must not break extension loading.
    }
  };
  let runtimeController:
    | ReturnType<typeof import("./index.ts").createAntigravityRuntime>
    | undefined;

  const getRuntimeController = async () => {
    if (runtimeController) return runtimeController;
    const { createAntigravityRuntime } = await antigravityRuntimeModule.load();
    runtimeController ??= createAntigravityRuntime({
      pi,
      loginHook,
      getRegistered: () => registered,
      setRegistered: (models) => {
        registered = models;
      },
      getCurrentCwd: () => currentCwd,
      setLastDiscoveredAt: (ts) => {
        lastDiscoveredAt = ts;
      },
    });
    return runtimeController;
  };

  const syncIfInstalledAsync = async (features = readPluginFeatures(settingsStore)) => {
    if (!hasInstalledGlobalPluginDir()) return;
    try {
      const { getAgyPluginStatus, installAgyPlugin } = await pluginSyncModule.load();
      const status = getAgyPluginStatus("global", currentCwd, features);
      if (status.installed && !status.synced) {
        installAgyPlugin({ scope: "global", features });
      }
    } catch {
      // Never block Pi startup or session lifecycle on plugin sync failures.
    }
  };

  const loginHook = createAgyLoginHook({
    hasModels: () => registered.length > 0,
    onLoginSuccess: async (ctx, signal) => {
      const controller = await getRuntimeController();
      return await controller.completeAfterLogin(ctx.cwd, signal);
    },
    onLogoutSuccess: async () => {
      const controller = await getRuntimeController();
      controller.clearAfterLogout();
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
    if (!initialCatalogRegistered && !deferredCatalogTimer) {
      deferredCatalogTimer = setTimeout(() => {
        deferredCatalogTimer = undefined;
        ensureCachedModelsRegistered();
      }, 160);
      deferredCatalogTimer.unref?.();
    }
    if (deferredPluginSync) {
      clearTimeout(deferredPluginSync);
      deferredPluginSync = undefined;
    }
    // Defer global plugin sync check past initial paint and input readiness.
    deferredPluginSync = setTimeout(() => {
      deferredPluginSync = undefined;
      void syncIfInstalledAsync();
    }, 400);
    deferredPluginSync.unref?.();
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
    void syncIfInstalledAsync({
      scoutInterceptShell: settings["scout.interceptShell"],
      compressorEnabled: settings["compressor.enabled"],
      nonhumanEnabled: settings["prompt.nonhuman"],
    });
  });

  pi.on("session_shutdown", () => {
    if (deferredCatalogTimer) {
      clearTimeout(deferredCatalogTimer);
      deferredCatalogTimer = undefined;
    }
    if (deferredPluginSync) {
      clearTimeout(deferredPluginSync);
      deferredPluginSync = undefined;
    }
    unsubscribeSettings();
    restoreRefreshHook?.();
    restoreRefreshHook = undefined;
    loginHook.restore();
    runtimeController = undefined;
  });

  // Register cached models immediately when Antigravity is the default/requested
  // provider or in non-interactive/resumed boots; otherwise defer 160ms past
  // first paint so N virtual models don't add N ModelRuntime.refresh cascades.
  if (!canDeferInteractiveBoot() || readDefaultProvider() === AGY_PROVIDER_ID) {
    ensureCachedModelsRegistered();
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
      const controller = await getRuntimeController();
      await controller.handleCommand(args, ctx);
    },
  });
}
