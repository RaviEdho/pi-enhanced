import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { resolveSessionToolState } from "../../ux/settings/session.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { jobManager, renderSubagentReportMessage } from "./jobs.ts";
import { runSubagent } from "./run.ts";
import {
  createSubagentCancelToolDefinition,
  createSubagentListToolDefinition,
  createSubagentStatusToolDefinition,
  createSubagentToolDefinition,
  recordToolExecution,
  resetConsecutiveStatusPolls,
} from "./tools.ts";

const subagentCommands = createLazyLoader(() => import("./commands.ts"));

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

/**
 * Returns whether subagent tools are active for the current session.
 * Prefers the session-persisted state to protect prompt caches on resumed sessions,
 * falling back to active tools in the session, or the global setting in enhanced-settings.json.
 */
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
 * Registers the subagent tools and slash commands.
 */
export function registerSubagent(pi: ExtensionAPI): void {
  savedPi = pi;

  // Initialize job manager with ExtensionAPI
  jobManager.init(pi);

  // Register custom message renderer for clean, non-cluttering subagent reports
  pi.registerMessageRenderer("subagent_report", renderSubagentReportMessage);

  // Register tools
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

  // Attach UI context on session start and restore session-scoped state to protect prompt cache
  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    jobManager.setUIContext(ctx.ui);

    const entries = ctx.sessionManager?.getEntries?.() || [];
    const isEnabled = resolveSessionToolState(entries, "subagent", store.get("subagent.enabled"));
    activeSessionEnabled = isEnabled;
    syncSubagentTools(isEnabled);
  });

  // Dynamic setting toggles
  const unsubscribeSettings = store.onChange((settings, changedKey) => {
    if (!changedKey || changedKey === "subagent.enabled") {
      const newEnabled = settings["subagent.enabled"];
      activeSessionEnabled = newEnabled;
      syncSubagentTools(newEnabled);
    }
  });

  // Inject or prune subagent tools from system prompt
  pi.on("before_agent_start", (event) => {
    const isEnabled = isSubagentActive();

    // If disabled: completely prune subagent tools from active tools and prompt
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
    jobManager.cancelAllJobs();
    jobManager.dispose();
  });

  // Slash commands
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

export {
  createSubagentCancelToolDefinition,
  createSubagentListToolDefinition,
  createSubagentStatusToolDefinition,
  createSubagentToolDefinition,
};
export { runSubagent, jobManager, renderSubagentReportMessage };
export type * from "./types.ts";
