/**
 * Web Search Subsystem.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canDeferInteractiveBoot } from "../../lazy-load.ts";
import { resolveSessionToolState } from "../../ux/settings/session.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { installSearchLoginMenu, registerSearchLoginProviders } from "./login.ts";
import { createWebFetchToolDefinition, createWebSearchToolDefinition } from "./tools.ts";

const WEB_TOOL_NAMES = ["web_search", "web_fetch"];
export const WEB_TOOL_SESSION_ENTRY = "web-tool-session-state";

export interface WebSessionState {
  enabled: boolean;
  timestamp: number;
}

let activeSessionEnabled: boolean | undefined = undefined;
let savedPi: ExtensionAPI | undefined = undefined;

/**
 * Returns whether web search and fetch tools are active for the current session.
 * Prefers session-persisted state to protect prompt caches on resumed sessions,
 * falling back to active tools in the session, or the global setting in enhanced-settings.json.
 */
export function isWebActive(): boolean {
  if (activeSessionEnabled !== undefined) {
    return activeSessionEnabled;
  }
  if (savedPi) {
    try {
      const active = savedPi.getActiveTools();
      if (active && active.length > 0) {
        return active.includes("web_search");
      }
    } catch {
      // Non-fatal if session runner not yet initialized
    }
  }
  return EnhancedSettingsStore.getInstance().get("web.enabled");
}

export function registerWebSearch(pi: ExtensionAPI): void {
  savedPi = pi;

  // Register search providers into /login and /logout. On fresh interactive TUI
  // boots, defer past first paint so 5 empty-model providers don't trigger 5
  // extra ModelRuntime.refresh cascades before the prompt renders.
  const deferSearchLogins = canDeferInteractiveBoot();
  let searchLoginsRegistered = false;
  let searchLoginTimer: NodeJS.Timeout | undefined;
  let removeLoginMenu: (() => void) | undefined;
  if (!deferSearchLogins) {
    searchLoginsRegistered = true;
    registerSearchLoginProviders(pi);
  }

  // Register the unified web_search and web_fetch tools
  pi.registerTool(createWebSearchToolDefinition());
  pi.registerTool(createWebFetchToolDefinition());

  const store = EnhancedSettingsStore.getInstance();

  function syncWebTools(enabled?: boolean): void {
    const isEnabled = enabled !== undefined ? enabled : isWebActive();
    try {
      const current = pi.getActiveTools();
      if (isEnabled) {
        const toAdd = WEB_TOOL_NAMES.filter((name) => !current.includes(name));
        if (toAdd.length > 0) {
          pi.setActiveTools([...current, ...toAdd]);
        }
      } else {
        const remaining = current.filter((name) => !WEB_TOOL_NAMES.includes(name));
        if (remaining.length !== current.length) {
          pi.setActiveTools(remaining);
        }
      }
    } catch {
      // Non-fatal if session runner not yet initialized
    }
  }

  // Session lifecycle: restore session-scoped state to protect prompt cache on resumed sessions
  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    if (ctx.hasUI) removeLoginMenu ??= installSearchLoginMenu(ctx.sessionManager);
    const entries = ctx.sessionManager?.getEntries?.() || [];
    const isEnabled = resolveSessionToolState(entries, "web_search", store.get("web.enabled"));
    activeSessionEnabled = isEnabled;
    syncWebTools(isEnabled);

    if (deferSearchLogins && !searchLoginsRegistered && !searchLoginTimer) {
      searchLoginTimer = setTimeout(() => {
        searchLoginTimer = undefined;
        if (searchLoginsRegistered) return;
        searchLoginsRegistered = true;
        registerSearchLoginProviders(pi);
      }, 180);
      searchLoginTimer.unref?.();
    }
  });

  // Dynamic setting toggles
  const unsubscribeSettings = store.onChange((settings, changedKey) => {
    if (!changedKey || changedKey === "web.enabled") {
      const newEnabled = settings["web.enabled"];
      activeSessionEnabled = newEnabled;
      syncWebTools(newEnabled);
    }
  });

  pi.on("session_shutdown", () => {
    if (searchLoginTimer) {
      clearTimeout(searchLoginTimer);
      searchLoginTimer = undefined;
    }
    removeLoginMenu?.();
    removeLoginMenu = undefined;
    unsubscribeSettings();
    activeSessionEnabled = undefined;
    savedPi = undefined;
  });

  // Inject or prune web tools from system prompt
  pi.on("before_agent_start", (event) => {
    const isEnabled = isWebActive();

    // If disabled: completely prune web tools from active tools and prompt
    if (!isEnabled) {
      if (event.systemPromptOptions?.selectedTools) {
        event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter(
          (name) => !WEB_TOOL_NAMES.includes(name)
        );
      }
      syncWebTools(false);
      return;
    }

    if (!event.systemPromptOptions) return;

    if (event.systemPromptOptions.selectedTools) {
      for (const name of WEB_TOOL_NAMES) {
        if (!event.systemPromptOptions.selectedTools.includes(name)) {
          event.systemPromptOptions.selectedTools.push(name);
        }
      }
    }
  });
}

export type * from "./types.ts";
export type * from "./fetch/types.ts";
export {
  createWebFetchToolDefinition,
  createWebSearchToolDefinition,
};
