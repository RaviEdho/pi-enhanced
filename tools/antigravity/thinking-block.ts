/**
 * Live reasoning ("thinking") blocks for Antigravity pipe-mode turns.
 *
 * ACP streams `agent_thought_chunk` notifications while the agent reasons, so
 * each reasoning segment is appended once and updated in place — the same
 * mutation pattern the live tool and stream components use.
 *
 * Styling mirrors Pi's native thinking blocks: Markdown in `thinkingText` with
 * italics, indented by one column.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, type Component } from "@earendil-works/pi-tui";
import { repaint } from "./live-ui.js";

type Theme = ExtensionContext["ui"]["theme"];

const THINKING_FLUSH_MS = 33;

interface ThinkingSegment {
  text: string;
  component?: ThinkingComponent;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

let activeSegmentId = "default";
const segments = new Map<string, ThinkingSegment>();
const liveSegmentIds = new Set<string>();
const renderedThinkingTurns = new Set<string>();

/** Mutable component that keeps its Markdown in sync with the stream. */
class ThinkingComponent implements Component {
  private markdown: Markdown;
  private expanded: boolean;
  private text: string;

  constructor(private readonly theme: Theme, expanded: boolean, text: string) {
    this.expanded = expanded;
    this.text = text;
    this.markdown = this.build(this.visibleText());
  }

  private build(text: string): Markdown {
    return new Markdown(text, 1, 0, getMarkdownTheme(), {
      color: (content: string) => this.theme.fg("thinkingText", content),
      italic: true,
    });
  }

  /**
   * Native thinking blocks are never truncated: Pi either renders the whole
   * block or a one-line hidden label. Keep the full text in sync instead.
   */
  private visibleText(): string {
    // Reasoning arrives with trailing newlines ("…\n\n"), which Markdown renders
    // as a blank line — that would double the gap before the next entry.
    return this.text.trim();
  }

  setText(text: string): void {
    this.text = text;
    this.markdown.setText(this.visibleText());
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.markdown.setText(this.visibleText());
  }

  invalidate(): void {
    this.markdown.invalidate();
  }

  render(width: number): readonly string[] {
    if (!this.text.trim()) return [];
    return this.markdown.render(width);
  }
}

function applySegment(segment: ThinkingSegment): void {
  if (segment.timer) {
    clearTimeout(segment.timer);
    segment.timer = undefined;
  }
  segment.dirty = false;
  if (segment.component) {
    segment.component.setText(segment.text);
    repaint();
  }
}

/** Begin a new reasoning segment (or clear all segments on session reset when no id is passed). */
export function resetThinking(segmentId?: string): void {
  if (!segmentId) {
    for (const seg of segments.values()) {
      if (seg.timer) clearTimeout(seg.timer);
    }
    segments.clear();
    liveSegmentIds.clear();
    renderedThinkingTurns.clear();
    activeSegmentId = "default";
    return;
  }
  activeSegmentId = segmentId;
  liveSegmentIds.add(segmentId);
  if (!segments.has(segmentId)) {
    segments.set(segmentId, { text: "", dirty: false });
  }
}

/**
 * Replace the accumulated reasoning for a segment and repaint (coalesced at ~30fps).
 */
export function setThinking(text: string | undefined, segmentId?: string): void {
  const id = segmentId ?? activeSegmentId;
  liveSegmentIds.add(id);
  const next = text ?? "";
  let entry = segments.get(id);
  if (!entry) {
    entry = { text: next, dirty: false };
    segments.set(id, entry);
    return;
  }
  if (next === entry.text) return;
  entry.text = next;
  if (!entry.component) return;
  if (!entry.timer) {
    entry.dirty = true;
    entry.timer = setTimeout(() => applySegment(entry!), THINKING_FLUSH_MS);
  } else {
    entry.dirty = true;
  }
}

/** Flush any throttled thinking updates immediately. */
export function flushThinking(segmentId?: string): void {
  if (segmentId) {
    const entry = segments.get(segmentId);
    if (entry && (entry.dirty || entry.timer)) applySegment(entry);
    return;
  }
  for (const entry of segments.values()) {
    if (entry.dirty || entry.timer) applySegment(entry);
  }
}

/** Trimmed reasoning text for the active segment, or "" when none. */
export function currentThinking(): string {
  return (segments.get(activeSegmentId)?.text ?? "").trim();
}

/** Whether any reasoning has been observed in the active segment. */
export function hasThinking(): boolean {
  return currentThinking().length > 0;
}

/** Whether `segmentId` was streamed live in the current Pi session. */
export function isLiveThinkingSegment(segmentId?: string): boolean {
  return Boolean(segmentId && liveSegmentIds.has(segmentId));
}

/** Record that a turn's reasoning was already rendered by an `antigravity-thinking` entry. */
export function markThinkingTurnRendered(turnId?: string): void {
  if (turnId) renderedThinkingTurns.add(turnId);
}

/** Whether `turnId` already rendered persisted `antigravity-thinking` entries on resume. */
export function hasRenderedThinkingTurn(turnId?: string): boolean {
  return Boolean(turnId && renderedThinkingTurns.has(turnId));
}

/** Standalone thinking component for persisted/resumed reasoning text. */
export function createThinkingComponent(
  text: string | undefined,
  expanded: boolean,
  theme: Theme
): Component | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  return new ThinkingComponent(theme, expanded, trimmed);
}

/** Renderer for the `antigravity-thinking` entry. */
export function renderThinkingEntry(
  expanded: boolean,
  theme: Theme,
  segmentId?: string,
  persistedText?: string
): Component | undefined {
  const id = segmentId ?? activeSegmentId;
  if (persistedText !== undefined) {
    if (liveSegmentIds.has(id)) return undefined;
    return createThinkingComponent(persistedText, expanded, theme);
  }
  const entry = segments.get(id);
  if (!entry) return undefined;
  if (!entry.component) entry.component = new ThinkingComponent(theme, expanded, entry.text);
  entry.component.setText(entry.text);
  entry.component.setExpanded(expanded);
  return entry.component;
}
