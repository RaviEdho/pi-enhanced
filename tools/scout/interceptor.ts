import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { executeShellCommand } from "./cli.js";
import { disposeScoutIndex, executeParsedSearch } from "./engine.js";
import { resolveTargetPath } from "./external.js";
import { FrecencyTracker } from "./frecency.js";
import {
  parseSearchCommand,
  type ParsedSearchCommand,
} from "./search-command.js";

export {
  parseSearchCommand,
  type ParsedSearchCommand,
};

interface PendingSearchExecution {
  command: ParsedSearchCommand;
  rawCommand: string;
  createdAt: number;
}

const PENDING_SEARCH_TTL_MS = 15 * 60 * 1000;

export interface SearchInterceptorOptions {
  /** Override check for whether shell search interception is active. Defaults to `scout.interceptShell`. */
  isEnabled?: () => boolean;
  /** Checks whether the matching Scout tool (`find`/`grep`) is active in the session for steering tips. Defaults to `false`. */
  isToolAvailable?: (tool: "find" | "grep") => boolean;
  /** Dispose the shared index and flush frecency on `session_shutdown` when running without `registerScoutTools`. */
  disposeOnShutdown?: boolean;
}

function prunePendingSearches(
  pendingShellSearches: Map<string, PendingSearchExecution>,
  now: number
): void {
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
export function registerSearchInterceptor(
  pi: ExtensionAPI,
  options: SearchInterceptorOptions = {}
): void {
  const pendingShellSearches = new Map<string, PendingSearchExecution>();
  const isEnabled = options.isEnabled ?? (() => EnhancedSettingsStore.getInstance().get("scout.interceptShell"));
  const isToolAvailable = options.isToolAvailable ?? (() => false);

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return;
    }

    // Drop stale entries from calls that never produced a tool_result (e.g. aborted turns)
    prunePendingSearches(pendingShellSearches, Date.now());

    if (!isEnabled()) {
      return;
    }

    const rawCmd =
      typeof (event.input as { command?: string })?.command === "string"
        ? (event.input as { command: string }).command.trim()
        : "";
    if (!rawCmd) return;

    const baseCwd = ctx?.cwd || process.cwd();
    let parsed: ParsedSearchCommand | null = null;
    try {
      parsed = parseSearchCommand(rawCmd, baseCwd);
      if (!parsed) return;
      if (parsed.cwd && !existsSync(resolveTargetPath(parsed.cwd, baseCwd))) {
        return;
      }
    } catch {
      return;
    }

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

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") {
      return;
    }

    prunePendingSearches(pendingShellSearches, Date.now());

    const pending = pendingShellSearches.get(event.toolCallId);
    if (!pending) return;
    pendingShellSearches.delete(event.toolCallId);

    const cwd = ctx?.cwd || process.cwd();
    const suggestedTool = pending.command.type === "grep" ? "grep" : "find";
    const toolActive = isToolAvailable(suggestedTool);

    const headerLines = [
      `[Enhanced Search Interceptor]`,
      `Executed via Pi's fast enhanced search engine (intercepted: \`${pending.rawCommand}\`).`,
    ];
    if (toolActive) {
      headerLines.push(
        `Tip: In future turns, use the built-in \`${suggestedTool}\` tool directly for faster in-memory execution and structured parameters.`
      );
    }
    headerLines.push("");

    const baseDetails =
      typeof event.details === "object" && event.details !== null
        ? (event.details as Record<string, unknown>)
        : {};

    try {
      const res = await executeParsedSearch(pending.command, cwd);
      const resultError =
        typeof res.details === "object" &&
        res.details !== null &&
        typeof (res.details as { error?: unknown }).error === "string";
      if (!resultError) {
        const dynamicHeaders = [...headerLines];
        const insertAt = dynamicHeaders.length - 1;
        if (pending.command.hasOrderingPipe) {
          dynamicHeaders.splice(
            insertAt,
            0,
            `Note: Results are relevance/frecency-ranked rather than raw shell/sort order.`
          );
        }
        if (typeof res.details === "object" && res.details !== null && (res.details as { truncated?: boolean }).truncated === true) {
          dynamicHeaders.splice(insertAt, 0, `Note: Scan cap reached; results are partial.`);
        }
        return {
          content: [{ type: "text", text: dynamicHeaders.join("\n") + res.output }],
          details: {
            ...baseDetails,
            ...(typeof res.details === "object" && res.details !== null ? res.details : {}),
            scoutIntercepted: true,
          },
          isError: false,
        };
      }
    } catch {
      // Fall back to executing the original shell command below.
    }

    try {
      const { rawOutput, exitCode } = await executeShellCommand(pending.rawCommand, cwd, "ignore");
      const trimmed = rawOutput.trimEnd();
      return {
        content: [
          {
            type: "text",
            text: trimmed || (exitCode === 0 ? "(no output)" : `Command exited with code ${exitCode}`),
          },
        ],
        details: {
          ...baseDetails,
          scoutIntercepted: false,
          scoutFallback: true,
          exitCode,
        },
        isError: exitCode !== 0,
      };
    } catch (fallbackErr) {
      return {
        content: [
          {
            type: "text",
            text: `[Enhanced Search Error] (intercepted: \`${pending.rawCommand}\`): ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          },
        ],
        details: {
          ...baseDetails,
          scoutIntercepted: true,
        },
        isError: true,
      };
    }
  });

  pi.on("session_shutdown", () => {
    pendingShellSearches.clear();
    if (options.disposeOnShutdown) {
      disposeScoutIndex();
      // Flush only an existing tracker; never initialize the search engine on exit.
      FrecencyTracker.saveIfInitialized();
    }
  });
}
