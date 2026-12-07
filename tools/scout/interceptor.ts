import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { executeFind, executeGrep } from "./engine.js";
import { isScoutActive } from "./register.js";
import {
  parseSearchCommand,
  splitShellTokens,
  type ParsedSearchCommand,
  type SplitResult,
} from "./search-command.js";

export {
  parseSearchCommand,
  splitShellTokens,
  type ParsedSearchCommand,
  type SplitResult,
};

interface PendingSearchExecution {
  command: ParsedSearchCommand;
  rawCommand: string;
  createdAt: number;
}

const pendingShellSearches = new Map<string, PendingSearchExecution>();
const PENDING_SEARCH_TTL_MS = 15 * 60 * 1000;

function prunePendingSearches(now: number): void {
  for (const [id, entry] of pendingShellSearches) {
    if (now - entry.createdAt > PENDING_SEARCH_TTL_MS) {
      pendingShellSearches.delete(id);
    }
  }
}

/**
 * Register the transparent search interceptor:
 * Catches standalone search commands executed via bash/powershell,
 * mutates the shell command to an instant no-op, and replaces the tool_result
 * with definition-ranked, token-budgeted results and an agent steering nudge.
 */
export function registerSearchInterceptor(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return;
    }

    if (!isScoutActive() || !EnhancedSettingsStore.getInstance().get("scout.interceptShell")) {
      return;
    }

    const rawCmd =
      typeof (event.input as { command?: string })?.command === "string"
        ? (event.input as { command: string }).command.trim()
        : "";
    if (!rawCmd) return;

    const parsed = parseSearchCommand(rawCmd);
    if (!parsed) return;

    // Drop stale entries from calls that never produced a tool_result (e.g. aborted turns)
    prunePendingSearches(Date.now());

    // Track pending search keyed by toolCallId
    pendingShellSearches.set(event.toolCallId, {
      command: parsed,
      rawCommand: rawCmd,
      createdAt: Date.now(),
    });

    // Mutate shell invocation to an instant no-op (zero disk or process overhead)
    if (event.toolName === "bash") {
      (event.input as { command: string }).command = ":";
    } else {
      (event.input as { command: string }).command = "$null";
    }
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return;
    }

    const pending = pendingShellSearches.get(event.toolCallId);
    if (!pending) return;
    pendingShellSearches.delete(event.toolCallId);

    const cwd = process.cwd();
    const suggestedTool = pending.command.type === "grep" ? "grep" : "find";

    const steeringHeader = [
      `[Enhanced Search Interceptor]`,
      `Executed via Pi's fast enhanced search engine (intercepted: \`${pending.rawCommand}\`).`,
      `Tip: In future turns, use the built-in \`${suggestedTool}\` tool directly for faster in-memory execution and structured parameters.`,
      "",
    ].join("\n");

    try {
      if (pending.command.type === "grep") {
        const res = await executeGrep(
          {
            pattern: pending.command.pattern,
            path: pending.command.path,
            glob: pending.command.glob,
            ignoreCase: pending.command.ignoreCase,
            literal: pending.command.literal,
            context: pending.command.context,
            limit: pending.command.limit,
          },
          cwd
        );

        return {
          content: [{ type: "text", text: steeringHeader + res.output }],
          details: res.details,
          isError: false,
        };
      } else {
        const res = await executeFind(
          {
            pattern: pending.command.pattern,
            path: pending.command.path,
            limit: pending.command.limit,
          },
          cwd
        );

        return {
          content: [{ type: "text", text: steeringHeader + res.output }],
          details: res.details,
          isError: false,
        };
      }
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `${steeringHeader}[Enhanced Search Error]: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  });
}
