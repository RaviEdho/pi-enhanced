import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { resolveSessionToolState } from "../../ux/settings/session.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { renderSubagentReportMessage } from "./render.ts";
import {
  createSubagentCancelToolDefinition,
  createSubagentListToolDefinition,
  createSubagentStatusToolDefinition,
  createSubagentToolDefinition,
} from "./tools.ts";

const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "subagent_status",
  "subagent_list",
  "subagent_cancel",
];
export const SUBAGENT_TOOL_SESSION_ENTRY = "subagent-tool-session-state";

export interface SubagentSessionState {
  enabled: boolean;
  timestamp: number;
}

let activeSessionEnabled: boolean | undefined = undefined;
let savedPi: ExtensionAPI | undefined = undefined;
let activeUi: ExtensionUIContext | undefined = undefined;
let isStreaming = false;
let boundJobManager:
  | {
      init: (pi: ExtensionAPI, bindEvents?: boolean) => void;
      setUIContext: (ui: ExtensionUIContext | undefined) => void;
      setStreaming: (streaming: boolean) => void;
      handleAgentSettled: () => void;
      cancelAllJobs: () => void;
      dispose: () => void;
    }
  | undefined;

const subagentCommands = createLazyLoader(() => import("./commands.ts"));

/** Bind the lazily-loaded BackgroundJobManager to the active session state. */
export function ensureSubagentJobsInitialized(
  manager: NonNullable<typeof boundJobManager>,
  ui?: ExtensionUIContext,
): void {
  boundJobManager = manager;
  if (savedPi) {
    manager.init(savedPi, false);
  }
  manager.setStreaming(isStreaming);
  const targetUi = ui ?? activeUi;
  if (targetUi) {
    manager.setUIContext(targetUi);
  }
}

export function isSubagentActive(): boolean {
  if (activeSessionEnabled !== undefined) {
    return activeSessionEnabled;
  }
  if (savedPi) {
    try {
      const active = savedPi.getActiveTools();
      if (active && active.length > 0) {
        return active.includes("subagent");
      }
    } catch {
      // Non-fatal if session runner not yet initialized
    }
  }
  return EnhancedSettingsStore.getInstance().get("subagent.enabled");
}

/**
 * Registers the subagent tools and slash commands without eagerly loading
 * `jobs.ts`, `run.ts`, `model.ts`, or command handlers at startup.
 */
export function registerSubagent(pi: ExtensionAPI): void {
  savedPi = pi;

  // Keep streaming state tracked synchronously so a lazily-loaded jobManager
  // inherits accurate follow-up delivery state on first use.
  pi.on("agent_start", () => {
    isStreaming = true;
    boundJobManager?.setStreaming(true);
  });
  pi.on("turn_start", () => {
    isStreaming = true;
    boundJobManager?.setStreaming(true);
  });
  pi.on("agent_end", () => {
    isStreaming = false;
    boundJobManager?.setStreaming(false);
  });
  pi.on("agent_settled", () => {
    isStreaming = false;
    boundJobManager?.handleAgentSettled();
  });

  // Register custom message renderer for clean, non-cluttering subagent reports
  pi.registerMessageRenderer("subagent_report", renderSubagentReportMessage);

  // Register tools (schemas & renderers synchronous for prompt cache stability)
  pi.registerTool(createSubagentToolDefinition());
  pi.registerTool(createSubagentStatusToolDefinition());
  pi.registerTool(createSubagentListToolDefinition());
  pi.registerTool(createSubagentCancelToolDefinition());

  const store = EnhancedSettingsStore.getInstance();

  function syncSubagentTools(enabled?: boolean): void {
    const isEnabled = enabled !== undefined ? enabled : isSubagentActive();
    try {
      const current = pi.getActiveTools();
      if (isEnabled) {
        const toAdd = SUBAGENT_TOOL_NAMES.filter((name) => !current.includes(name));
        if (toAdd.length > 0) {
          pi.setActiveTools([...current, ...toAdd]);
        }
      } else {
        const remaining = current.filter((name) => !SUBAGENT_TOOL_NAMES.includes(name));
        if (remaining.length !== current.length) {
          pi.setActiveTools(remaining);
        }
      }
    } catch {
      // Non-fatal if session runner not yet initialized
    }
  }

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    activeUi = ctx.ui;
    boundJobManager?.setUIContext(ctx.ui);

    const entries = ctx.sessionManager?.getEntries?.() || [];
    const isEnabled = resolveSessionToolState(entries, "subagent", store.get("subagent.enabled"));
    activeSessionEnabled = isEnabled;
    syncSubagentTools(isEnabled);
  });

  const unsubscribeSettings = store.onChange((settings, changedKey) => {
    if (!changedKey || changedKey === "subagent.enabled") {
      const newEnabled = settings["subagent.enabled"];
      activeSessionEnabled = newEnabled;
      syncSubagentTools(newEnabled);
    }
  });

  pi.on("before_agent_start", (event) => {
    const isEnabled = isSubagentActive();

    if (!isEnabled) {
      if (event.systemPromptOptions?.selectedTools) {
        event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter(
          (name) => !SUBAGENT_TOOL_NAMES.includes(name)
        );
      }
      syncSubagentTools(false);
      return;
    }

    if (!event.systemPromptOptions) return;

    if (event.systemPromptOptions.selectedTools) {
      for (const name of SUBAGENT_TOOL_NAMES) {
        if (!event.systemPromptOptions.selectedTools.includes(name)) {
          event.systemPromptOptions.selectedTools.push(name);
        }
      }
    }
  });

  pi.on("session_shutdown", async () => {
    unsubscribeSettings();
    activeSessionEnabled = undefined;
    savedPi = undefined;
    activeUi = undefined;
    isStreaming = false;
    if (boundJobManager) {
      boundJobManager.cancelAllJobs();
      boundJobManager.dispose();
      boundJobManager = undefined;
    }
  });

  pi.registerCommand("subagent", {
    description: "Run an isolated subagent (defaults to background, use --sync or --fg for blocking): /subagent [--sync] <task>",
    handler: async (args, ctx) => {
      const { handleSubagentCommand } = await subagentCommands.load();
      await handleSubagentCommand(args, ctx);
    },
  });

  pi.registerCommand("jobs", {
    description: "List and manage background subagent jobs",
    handler: async (_args, ctx) => {
      const { handleJobsCommand } = await subagentCommands.load();
      await handleJobsCommand(ctx);
    },
  });
}
