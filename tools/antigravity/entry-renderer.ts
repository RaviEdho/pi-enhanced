/**
 * TUI renderers for Antigravity pipe-mode turns.
 *
 * The user's prompt and Antigravity's answer are two separate session entries
 * so the transcript reads like native Pi: a user bubble, then the response.
 * Entries are append-only and never enter LLM context.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatTurnSummary, type TurnSummary } from "../../ux/timer/index.js";
import type { PipeTurnEntry } from "./pipe.js";
import type { ToolCallRecord } from "./types.js";
import { formatCallHeader, formatToolRecordResult, renderToolEntry, styleLines } from "./tool-components.js";
import { renderThinkingEntry } from "./thinking-block.js";
import { isLiveStreamedTurn, isLiveStreamTextOnly, renderStreamEntry } from "./stream-block.js";

type Theme = ExtensionContext["ui"]["theme"];

/**
 * Turn telemetry in the same shape as Pi-enhanced's settled-run summary:
 * `4s · ↑14k ↓73 · TTFT avg 1.2s · 38 tps avg`.
 *
 * Built through `formatTurnSummary` so the Antigravity line cannot drift from
 * the format used everywhere else.
 */
export function buildSummary(entry: PipeTurnEntry): TurnSummary {
  // `outputTokens` already includes `thoughtTokens` (verified: totalTokens ===
  // inputTokens + outputTokens, and output - thoughts equals the visible text),
  // so throughput must not add them again.
  const output = entry.usage?.outputTokens ?? 0;
  const decodeMs = entry.decodeMs;
  const avgTps =
    decodeMs !== undefined && decodeMs >= 100 && output > 0
      ? (output / decodeMs) * 1000
      : undefined;

  return {
    elapsedMs: entry.durationMs,
    input: entry.usage?.inputTokens ?? 0,
    output,
    avgTtftMs: entry.ttftMs,
    avgTps,
    calls: 1,
    tpsKind: avgTps !== undefined ? "gen" : undefined,
  };
}

/** Body of a pipe-mode entry, shown expanded. */
function body(entry: PipeTurnEntry, theme: Theme): Container {
  const container = new Container();
  if (entry.tools && entry.tools.length > 0) {
    const names = [...new Set(entry.tools.map((tool) => tool.name))];
    container.addChild(
      new Text(
        `${theme.fg("toolTitle", theme.bold("Tools:"))} ${theme.fg(
          "muted",
          `${names.join(", ")} (${entry.tools.length} ${entry.tools.length === 1 ? "call" : "calls"})`
        )}`,
        1,
        0
      )
    );
    for (const tool of entry.tools) {
      container.addChild(
        new Text(`${theme.fg("muted", "  · ")}${formatCallHeader(tool, theme, process.cwd())}`, 1, 0)
      );
      const formatted = formatToolRecordResult(tool, true, theme, { maxOutputChars: 600 });
      if (formatted) {
        container.addChild(new Text(formatted, 1, 0));
      }
    }
  }
  return container;
}

export function registerPipeRenderer(pi: ExtensionAPI): void {
  // User prompt: Markdown with the same user-message background and text
  // colors Pi uses for native user messages, so it reads as a real user turn.
  pi.registerEntryRenderer("antigravity-user", (entry, _options, theme) => {
    const data = entry.data as { text?: string };
    const text = (data.text ?? "").trim();
    if (!text) return new Text("", 0, 0);
    return new Markdown(
      text,
      1,
      1,
      getMarkdownTheme(),
      {
        color: (content: string) => theme.fg("userMessageText", content),
        bgColor: (content: string) => theme.bg("userMessageBg", content),
      },
      { preserveOrderedListMarkers: true }
    );
  });

  // Reasoning streamed by the agent, one live segment per reasoning run.
  pi.registerEntryRenderer("antigravity-thinking", (entry, { expanded }, theme) => {
    const data = (entry.data ?? {}) as { segmentId?: string; turnId?: string };
    return renderThinkingEntry(expanded, theme, data.segmentId ?? data.turnId);
  });

  // Live streaming assistant response segment, updated in place as chunks arrive.
  pi.registerEntryRenderer("antigravity-stream", (entry, { expanded }, theme) => {
    const data = (entry.data ?? {}) as { segmentId?: string };
    return renderStreamEntry(data.segmentId, expanded, theme);
  });

  // One entry per tool call, appended on tool_call and updated in place when
  // tool_call_update arrives so the transcript shows activity live during the turn.
  pi.registerEntryRenderer("antigravity-tool", (entry, { expanded }, theme) => {
    const data = entry.data as { call?: ToolCallRecord };
    if (!data.call) return undefined;
    // Live component: it is mutated to its result in place when the call settles.
    return renderToolEntry(data.call, expanded, theme);
  });

  // Antigravity's answer: plain Markdown like a native assistant message.
  // When the turn was already streamed live via `antigravity-stream`, return
  // `undefined` so the host adds neither duplicate text nor an extra Spacer;
  // when text streamed before a trailing tool call, render only the summary /
  // error at the bottom; on session resume (`pi -r`), live blocks are empty and
  // this renders the persisted answer + summary normally.
  pi.registerEntryRenderer("antigravity-turn", (entry, { expanded }, theme) => {
    const data = entry.data as PipeTurnEntry;
    if (isLiveStreamedTurn(data.liveTurnId)) return undefined;

    if (isLiveStreamTextOnly(data.liveTurnId)) {
      const summaryLine = formatTurnSummary(buildSummary(data));
      if (!summaryLine && !data.error) return undefined;
      const container = new Container();
      if (summaryLine) {
        container.addChild(new Text(theme.fg("dim", summaryLine), 1, 0));
      }
      if (data.error) {
        if (summaryLine) container.addChild(new Spacer(1));
        container.addChild(new Text(styleLines(theme, "error", data.error), 1, 0));
      }
      return container;
    }

    if (data.error && !data.text) {
      return new Text(styleLines(theme, "error", data.error), 1, 0);
    }

    const container = new Container();
    container.addChild(new Markdown(data.text.trim() || "(no response)", 1, 0, getMarkdownTheme()));

    if (expanded) {
      const extra = body(data, theme);
      if (extra.children.length > 0) {
        container.addChild(new Spacer(1));
        for (const child of extra.children) container.addChild(child);
      }
    }

    // Same dim/faded styling as Pi's own settled-run turn summary.
    const summaryLine = formatTurnSummary(buildSummary(data));
    if (summaryLine) {
      // One blank above keeps the summary visually detached from the answer;
      // vertical padding is pinned to 0 so the entry does not end with a blank
      // line (the host already supplies the separator before the next entry).
      container.addChild(new Spacer(1));
      container.addChild(new Text(theme.fg("dim", summaryLine), 1, 0));
    }

    if (data.error && data.text) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(styleLines(theme, "error", data.error), 1, 0));
    }

    return container;
  });
}
