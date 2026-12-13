import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { executeShellCommand } from "./cli.js";
import { disposeScoutIndex, executeParsedSearch } from "./engine.js";
import { resolveTargetPath } from "./external.js";
import { appendScoutFooter, formatCursorNoticeForShell, stripScoutCursorPrefix } from "./formatter.js";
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
  /** Dispose the shared index and flush frecency on `session_shutdown`. */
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

    // Restore the original command (mutated to `:` / `$null` in `tool_call`)
    // so downstream hooks such as the output compressor see the real command on fallback.
    if (typeof event.input === "object" && event.input !== null) {
      (event.input as { command?: string }).command = pending.rawCommand;
    }

    const cwd = ctx?.cwd || process.cwd();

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
        const trailingNotes: string[] = [];
        if (pending.command.hasOrderingPipe) {
          trailingNotes.push("relevance-ranked, not shell sort order");
        }
        if (
          typeof res.details === "object" &&
          res.details !== null &&
          (res.details as { truncated?: boolean }).truncated === true &&
          !res.output.includes("scan cap reached")
        ) {
          trailingNotes.push("scan cap reached; results are partial");
        }
        const formattedOutput = pending.command.countTotalOnly
          ? res.output.trim()
          : appendScoutFooter(
              formatCursorNoticeForShell(res.output, pending.rawCommand, true),
              ["scout"],
              trailingNotes
            );
        return {
          content: [{ type: "text", text: formattedOutput }],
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
      const fallbackCommand = stripScoutCursorPrefix(pending.rawCommand) || pending.rawCommand;
      const { rawOutput, exitCode } = await executeShellCommand(fallbackCommand, cwd, "ignore");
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
