/**
 * TUI renderers for Antigravity pipe-mode turns.
 *
 * The user's prompt and Antigravity's answer are two separate session entries
 * so the transcript reads like native Pi: a user bubble, then the response.
 * Entries are append-only and never enter LLM context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatTurnSummary, type TurnSummary } from "../../ux/timer/index.js";
import type { PipeTurnEntry } from "./pipe.js";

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
function body(entry: PipeTurnEntry): Container {
  const container = new Container();
  if (entry.tools && entry.tools.length > 0) {
    const names = [...new Set(entry.tools.map((tool) => tool.name))];
    container.addChild(
      new Text(`Tools: ${names.join(", ")} (${entry.tools.length} ${entry.tools.length === 1 ? "call" : "calls"})`)
    );
    for (const tool of entry.tools) {
      container.addChild(new Text(`  · ${tool.title || tool.name}`));
      if (tool.output) {
        const output = tool.output.length > 600 ? `${tool.output.slice(0, 600)}…` : tool.output;
        container.addChild(new Text(output.trim()));
      }
    }
    container.addChild(new Spacer(1));
  }
  if (entry.thought) {
    container.addChild(new Text("Thinking:"));
    container.addChild(new Text(entry.thought.trim()));
    container.addChild(new Spacer(1));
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

  // Antigravity's answer: plain Markdown like a native assistant message.
  pi.registerEntryRenderer("antigravity-turn", (entry, { expanded }, theme) => {
    const data = entry.data as PipeTurnEntry;

    if (data.error && !data.text) {
      const box = new Box(1, 1, (text) => text);
      box.addChild(new Text(data.error, 0, 0));
      return box;
    }

    const container = new Container();
    container.addChild(new Markdown(data.text.trim() || "(no response)", 1, 0, getMarkdownTheme()));

    if (expanded) {
      const extra = body(data);
      if (extra.children.length > 0) {
        container.addChild(new Spacer(1));
        for (const child of extra.children) container.addChild(child);
      }
    } else if (data.tools && data.tools.length > 0) {
      const names = [...new Set(data.tools.map((tool) => tool.name))];
      container.addChild(
        new Text(`Tools: ${names.join(", ")} (${data.tools.length} ${data.tools.length === 1 ? "call" : "calls"})`)
      );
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

    if (data.error && data.text) container.addChild(new Text(data.error));

    return container;
  });
}
