/**
 * Live streaming Markdown blocks for Antigravity pipe-mode responses.
 *
 * ACP emits incremental `agent_message_chunk` notifications while the agent
 * writes its reply. Rather than buffering the whole answer until `session/prompt`
 * resolves, pipe mode appends an `antigravity-stream` custom entry on the first
 * non-whitespace chunk of each text segment and mutates its `Markdown`
 * component in place as more chunks arrive.
 *
 * When a turn interleaves thinking, text, and tool calls, each text run gets
 * its own segment so the transcript stays chronological. When the turn settles,
 * the summary line (and any mid-stream error) is attached to the final segment,
 * and `antigravity-turn` suppresses duplicate live rendering while still
 * persisting the full turn for session resume (`pi -r`).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { repaint } from "./live-ui.ts";

type Theme = ExtensionContext["ui"]["theme"];

const STREAM_FLUSH_MS = 33;

export interface StreamFinalization {
  summaryLine?: string;
  error?: string;
}

interface SegmentState {
  turnId: string;
  text: string;
  component?: StreamBlockComponent;
  finalization?: StreamFinalization;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const segments = new Map<string, SegmentState>();
const turnSegments = new Map<string, string[]>();
const fullyFinalizedTurns = new Set<string>();
const textOnlyLiveTurns = new Set<string>();

/** Mutable Markdown block updated in place as text chunks stream in. */
class StreamBlockComponent implements Component {
  private readonly container = new Container();
  private readonly markdown: Markdown;
  private theme: Theme;
  private text: string;
  private finalization?: StreamFinalization;

  constructor(theme: Theme, text: string, finalization?: StreamFinalization) {
    this.theme = theme;
    this.text = text;
    this.finalization = finalization;
    this.markdown = new Markdown(this.visibleText(), 1, 0, getMarkdownTheme());
    this.rebuildChildren();
  }

  private visibleText(): string {
    // Strip leading/trailing whitespace so Markdown never emits a leading or
    // trailing blank line (the host CustomEntryComponent supplies Spacer(1)).
    return this.text.trim();
  }

  setTheme(theme: Theme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    if (this.finalization?.summaryLine || this.finalization?.error) {
      this.rebuildChildren();
    }
  }

  setText(text: string): void {
    this.text = text;
    this.markdown.setText(this.visibleText());
  }

  setFinalization(finalization: StreamFinalization): void {
    this.finalization = finalization;
    this.rebuildChildren();
  }

  private rebuildChildren(): void {
    this.container.clear();
    this.container.addChild(this.markdown);
    if (this.finalization?.summaryLine) {
      this.container.addChild(new Spacer(1));
      this.container.addChild(new Text(this.theme.fg("dim", this.finalization.summaryLine), 1, 0));
    }
    if (this.finalization?.error) {
      this.container.addChild(new Spacer(1));
      this.container.addChild(new Text(this.theme.fg("error", this.finalization.error), 1, 0));
    }
  }

  invalidate(): void {
    this.container.invalidate();
  }

  render(width: number): readonly string[] {
    if (!this.visibleText() && !this.finalization?.summaryLine && !this.finalization?.error) {
      return [];
    }
    return this.container.render(width);
  }
}

function applySegment(segment: SegmentState): void {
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

/** Update (or create) a live response segment for `turnId`. */
export function updateStreamSegment(turnId: string, segmentId: string, text: string): void {
  let segment = segments.get(segmentId);
  if (!segment) {
    segment = { turnId, text, dirty: false };
    segments.set(segmentId, segment);
    const list = turnSegments.get(turnId) ?? [];
    list.push(segmentId);
    turnSegments.set(turnId, list);
    return;
  }
  if (text === segment.text) return;
  segment.text = text;
  if (!segment.component) return;
  if (!segment.timer) {
    // Coalesce rapid token deltas (~30fps) to avoid re-parsing Markdown on
    // every single chunk while keeping streaming visually smooth.
    segment.dirty = true;
    segment.timer = setTimeout(() => applySegment(segment!), STREAM_FLUSH_MS);
  } else {
    segment.dirty = true;
  }
}

/** Flush any throttled text updates immediately (e.g. before a tool call or turn end). */
export function flushStreamSegment(segmentId?: string): void {
  if (segmentId) {
    const segment = segments.get(segmentId);
    if (segment && (segment.dirty || segment.timer)) applySegment(segment);
    return;
  }
  for (const segment of segments.values()) {
    if (segment.dirty || segment.timer) applySegment(segment);
  }
}

/**
 * Attach settled turn metadata (summary line / error) to the turn's final
 * streamed segment. Returns `true` when the turn was rendered live and the
 * summary was attached (so `antigravity-turn` should suppress rendering).
 */
export function finalizeStreamTurn(turnId: string, finalization: StreamFinalization): boolean {
  const list = turnSegments.get(turnId);
  if (!list || list.length === 0) return false;
  for (const id of list) flushStreamSegment(id);
  const lastId = list[list.length - 1]!;
  const last = segments.get(lastId);
  if (!last) return false;
  last.finalization = finalization;
  fullyFinalizedTurns.add(turnId);
  if (last.component) {
    last.component.setFinalization(finalization);
    repaint();
  }
  return true;
}

/**
 * Mark a turn whose text was streamed live earlier in the turn, but where a
 * non-text entry (such as a tool call) appeared after the last text segment.
 * `antigravity-turn` will skip duplicating the text and render only the summary
 * / error at the bottom of the turn.
 */
export function markStreamTextRendered(turnId: string): boolean {
  const list = turnSegments.get(turnId);
  if (!list || list.length === 0) return false;
  for (const id of list) flushStreamSegment(id);
  textOnlyLiveTurns.add(turnId);
  return true;
}

/** Whether `turnId` was already fully rendered (text + summary) live in this session. */
export function isLiveStreamedTurn(turnId: string | undefined): boolean {
  return Boolean(turnId && fullyFinalizedTurns.has(turnId));
}

/** Whether `turnId` already rendered its text live, leaving only the summary/error for `antigravity-turn`. */
export function isLiveStreamTextOnly(turnId: string | undefined): boolean {
  return Boolean(turnId && textOnlyLiveTurns.has(turnId));
}

/** Renderer for `antigravity-stream` entries. Returns `undefined` on resume. */
export function renderStreamEntry(
  segmentId: string | undefined,
  _expanded: boolean,
  theme: Theme
): Component | undefined {
  if (!segmentId) return undefined;
  const segment = segments.get(segmentId);
  if (!segment) return undefined;
  if (!segment.component) {
    segment.component = new StreamBlockComponent(theme, segment.text, segment.finalization);
  } else {
    segment.component.setTheme(theme);
    segment.component.setText(segment.text);
    if (segment.finalization) segment.component.setFinalization(segment.finalization);
  }
  return segment.component;
}

/** Clear all live stream blocks and pending timers (session reset/shutdown). */
export function clearStreamBlocks(): void {
  for (const segment of segments.values()) {
    if (segment.timer) clearTimeout(segment.timer);
  }
  segments.clear();
  turnSegments.clear();
  fullyFinalizedTurns.clear();
  textOnlyLiveTurns.clear();
}
