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
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { formatTurnSummary, type TurnSummary } from "../../ux/timer/index.js";
import type { PipeTurnEntry } from "./pipe.js";
import type { ToolCallRecord } from "./types.js";
import {
  formatCallHeader,
  formatToolRecordResult,
  hasRenderedToolCall,
  isLiveChecklistCall,
  isToolCallSettled,
  renderToolEntry,
  styleLines,
  trackToolCall,
} from "./tool-components.js";
import {
  createThinkingComponent,
  hasRenderedThinkingTurn,
  isLiveThinkingSegment,
  markThinkingTurnRendered,
  renderThinkingEntry,
} from "./thinking-block.js";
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
  const durationMs = entry.durationMs ?? 0;
  const decodeMs = entry.decodeMs;
  const genTps =
    decodeMs !== undefined && decodeMs >= 100 && output > 0
      ? (output / decodeMs) * 1000
      : undefined;
  const e2eTps =
    durationMs >= 100 && output > 0
      ? (output / durationMs) * 1000
      : undefined;
  const avgTps = genTps ?? e2eTps;
  const tpsKind: "gen" | "e2e" | undefined =
    genTps !== undefined ? "gen" : e2eTps !== undefined ? "e2e" : undefined;

  return {
    elapsedMs: durationMs,
    input: entry.usage?.inputTokens ?? 0,
    output,
    avgTtftMs: genTps !== undefined ? entry.ttftMs : undefined,
    avgTps,
    calls: 1,
    tpsKind,
    e2eTps,
  };
}

function formatVisibleTurnSummary(entry: PipeTurnEntry): string {
  if (!EnhancedSettingsStore.getInstance().get("timer.showSummary")) return "";
  if (entry.replayed && !entry.usage && entry.durationMs === undefined) {
    return "synced from Antigravity";
  }
  return formatTurnSummary(buildSummary(entry));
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
    const data = entry.data as { text?: string; imageCount?: number };
    const text = (data.text ?? "").trim();
    const imageCount = typeof data.imageCount === "number" && data.imageCount > 0 ? data.imageCount : 0;
    const imageBadge =
      imageCount > 0 ? `[${imageCount} ${imageCount === 1 ? "image" : "images"} attached]` : "";
    const combined = text && imageBadge ? `${text}\n\n${imageBadge}` : text || imageBadge;
    if (!combined) return new Text("", 0, 0);
    return new Markdown(
      combined,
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
  // Live turns update the initial entry in place; resumed transcripts render
  // the settled reasoning segment and skip the empty live placeholder.
  pi.registerEntryRenderer("antigravity-thinking", (entry, { expanded }, theme) => {
    const data = (entry.data ?? {}) as {
      segmentId?: string;
      turnId?: string;
      text?: string;
      settled?: boolean;
    };
    if (data.settled && data.text !== undefined) {
      if (isLiveThinkingSegment(data.segmentId)) return undefined;
      markThinkingTurnRendered(data.turnId);
      return renderThinkingEntry(expanded, theme, data.segmentId, data.text);
    }
    return renderThinkingEntry(expanded, theme, data.segmentId ?? data.turnId);
  });

  // Live streaming assistant response segment, updated in place as chunks arrive.
  pi.registerEntryRenderer("antigravity-stream", (entry, { expanded }, theme) => {
    const data = (entry.data ?? {}) as { segmentId?: string };
    return renderStreamEntry(data.segmentId, expanded, theme);
  });

  // One entry per tool call, appended on tool_call and updated in place when
  // tool_call_update arrives so the transcript shows activity live during the turn.
  // Settled updates (`update: true`) persist tool outputs for resume without
  // rendering a duplicate box.
  pi.registerEntryRenderer("antigravity-tool", (entry, { expanded }, _theme) => {
    const data = entry.data as { call?: ToolCallRecord; turnId?: string; update?: boolean };
    if (!data.call) return undefined;
    if (data.update) {
      trackToolCall(data.call, isToolCallSettled(data.call), data.turnId);
      return undefined;
    }
    return renderToolEntry(data.call, expanded, _theme, {
      turnId: data.turnId,
      entryId: entry.id,
    });
  });

  // Antigravity's answer: plain Markdown like a native assistant message.
  // When the turn was already streamed live via `antigravity-stream`, return
  // `undefined` so the host adds neither duplicate text nor an extra Spacer;
  // when text streamed before a trailing tool call, render only the summary /
  // error at the bottom; on session resume (`pi -r`), live blocks are empty and
  // this renders the persisted answer + summary normally.
  pi.registerEntryRenderer("antigravity-turn", (entry, { expanded }, theme) => {
    const data = entry.data as PipeTurnEntry;
    const isLive = isLiveStreamedTurn(data.liveTurnId);
    const isLiveTextOnly = isLiveStreamTextOnly(data.liveTurnId);
    if (!isLive && !isLiveTextOnly && data.tools && data.tools.length > 0) {
      // Backfill older transcripts that persisted only the pending `antigravity-tool`
      // snapshot while keeping settled outputs inside `antigravity-turn`.
      for (const tool of data.tools) {
        if (isToolCallSettled(tool)) trackToolCall(tool, true, data.turnId);
      }
    }

    if (isLive) return undefined;

    if (isLiveTextOnly) {
      const summaryLine = formatVisibleTurnSummary(data);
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

    const thoughtComponent = !hasRenderedThinkingTurn(data.turnId)
      ? createThinkingComponent(data.thought, expanded, theme)
      : undefined;

    if (data.error && !data.text) {
      if (!thoughtComponent) {
        return new Text(styleLines(theme, "error", data.error), 1, 0);
      }
      const container = new Container();
      container.addChild(thoughtComponent);
      container.addChild(new Spacer(1));
      container.addChild(new Text(styleLines(theme, "error", data.error), 1, 0));
      return container;
    }

    if (data.compaction) {
      const before = data.compaction.tokensBefore;
      const after = data.compaction.tokensAfter;
      const span =
        typeof before === "number" && typeof after === "number"
          ? `Compacted from ${before.toLocaleString()} → ${after.toLocaleString()} tokens`
          : typeof after === "number"
            ? `Compacted to ${after.toLocaleString()} tokens`
            : typeof before === "number"
              ? `Compacted from ${before.toLocaleString()} tokens`
              : "Compacted Antigravity context";
      const container = new Container();
      container.addChild(new Text(theme.fg("customMessageLabel", theme.bold("[compaction]")), 1, 0));
      container.addChild(new Text(theme.fg("customMessageText", span), 1, 0));
      if (data.compaction.instructions) {
        container.addChild(new Text(theme.fg("dim", `Focus: ${data.compaction.instructions}`), 1, 0));
      }
      if (data.text.trim()) {
        container.addChild(new Spacer(1));
        container.addChild(new Markdown(data.text.trim(), 1, 0, getMarkdownTheme()));
      }
      const summaryLine = formatVisibleTurnSummary(data);
      if (summaryLine) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("dim", summaryLine), 1, 0));
      }
      return container;
    }

    const container = new Container();
    if (thoughtComponent) {
      container.addChild(thoughtComponent);
      container.addChild(new Spacer(1));
    }
    container.addChild(new Markdown(data.text.trim() || "(no response)", 1, 0, getMarkdownTheme()));

    const renderedCandidates = (data.tools ?? []).filter((tool) => !isLiveChecklistCall(tool));
    const allToolsAlreadyRendered =
      renderedCandidates.length > 0
        ? renderedCandidates.every((tool) => hasRenderedToolCall(tool, data.turnId))
        : Boolean(data.tools?.length);
    if (expanded && !allToolsAlreadyRendered) {
      const extra = body(data, theme);
      if (extra.children.length > 0) {
        container.addChild(new Spacer(1));
        for (const child of extra.children) container.addChild(child);
      }
    }

    // Same dim/faded styling as Pi's own settled-run turn summary.
    const summaryLine = formatVisibleTurnSummary(data);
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
