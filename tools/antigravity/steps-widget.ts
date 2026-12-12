/**
 * Capped live checklist widget for Antigravity `update_steps` / ACP `plan` updates.
 *
 * Keeps the `aboveEditor` area bounded to a steady height (1 header + up to 5
 * checklist rows: 4 steps + trailing `...`, leading `...` + 3 steps + trailing
 * `...`, or leading `...` + 4 steps) by centering the visible window on active
 * work rather than jumping height as the window slides.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, TruncatedText, type TUI } from "@earendil-works/pi-tui";
import type { AntigravityStep, AntigravityStepStatus } from "./types.js";

type Theme = ExtensionContext["ui"]["theme"];

export const STEPS_WIDGET_KEY = "antigravity:steps";
const DEFAULT_MAX_STEP_ROWS = 5;
export const MAX_STEP_WIDGET_ROWS = 1 + DEFAULT_MAX_STEP_ROWS;

const STEP_GLYPHS: Record<AntigravityStepStatus, string> = {
  done: "✓",
  in_progress: "→",
  pending: "○",
  skipped: "–",
  failed: "✗",
};

function decodeJsonIfNeeded(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

export function normalizeStepStatus(raw: unknown): AntigravityStepStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (value) {
    case "done":
    case "completed":
    case "complete":
      return "done";
    case "in_progress":
    case "in-progress":
    case "running":
    case "active":
      return "in_progress";
    case "skipped":
    case "skip":
    case "cancelled":
    case "canceled":
      return "skipped";
    case "failed":
    case "error":
      return "failed";
    default:
      return "pending";
  }
}

/**
 * Parse `update_steps` (`args.steps`) or ACP `plan` (`update.entries`) payloads
 * into normalized checklist items. Returns `undefined` when no valid steps are present.
 */
export function parseSteps(raw: unknown): AntigravityStep[] | undefined {
  const decoded = decodeJsonIfNeeded(raw);
  const list = Array.isArray(decoded)
    ? decoded
    : decoded && typeof decoded === "object"
      ? ((decoded as Record<string, unknown>).steps ?? (decoded as Record<string, unknown>).entries)
      : undefined;
  const resolved = decodeJsonIfNeeded(list);
  if (!Array.isArray(resolved)) return undefined;

  const steps: AntigravityStep[] = [];
  for (const item of resolved) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawTitle =
      typeof record.title === "string"
        ? record.title
        : typeof record.content === "string"
          ? record.content
          : "";
    const title = rawTitle.replace(/\s+/g, " ").trim();
    if (!title) continue;
    steps.push({ title, status: normalizeStepStatus(record.status) });
  }
  return steps.length > 0 ? steps : undefined;
}

export interface StepWindow {
  visible: Array<{ index: number; step: AntigravityStep }>;
  doneCount: number;
  failedCount: number;
}

/**
 * Pick a contiguous slice of steps fitting within `maxBodyRows` (reserving 1
 * row for each `...` indicator when steps are hidden before or after), centered
 * around active/failed work.
 */
export function selectStepWindow(
  steps: readonly AntigravityStep[],
  maxBodyRows = DEFAULT_MAX_STEP_ROWS
): StepWindow {
  let doneCount = 0;
  let failedCount = 0;
  for (const step of steps) {
    if (step.status === "done") doneCount += 1;
    else if (step.status === "failed") failedCount += 1;
  }

  const limit = Math.max(0, maxBodyRows);
  const total = steps.length;
  let start = 0;
  let end = 0;

  if (limit > 0 && total > 0) {
    if (total <= limit) {
      start = 0;
      end = total;
    } else {
      const firstActive = steps.findIndex(
        (step) => step.status === "in_progress" || step.status === "failed"
      );
      const firstPending = steps.findIndex((step) => step.status === "pending");
      const anchor = firstActive !== -1 ? firstActive : firstPending !== -1 ? firstPending : total - 1;

      if (limit < 3) {
        start = Math.min(Math.max(0, anchor - Math.floor(limit / 2)), total - limit);
        end = start + limit;
      } else {
        const edgeSteps = limit - 1;
        const middleSteps = limit - 2;
        const halfMiddle = Math.floor(middleSteps / 2);

        if (anchor <= edgeSteps - 2) {
          start = 0;
          end = edgeSteps;
        } else if (anchor >= total - edgeSteps + 1) {
          start = total - edgeSteps;
          end = total;
        } else {
          start = anchor - halfMiddle;
          end = start + middleSteps;
        }
      }
    }
  }

  const visible: Array<{ index: number; step: AntigravityStep }> = [];
  for (let index = start; index < end; index += 1) {
    visible.push({ index, step: steps[index]! });
  }

  return { visible, doneCount, failedCount };
}

function stepHeaderSummary(steps: readonly AntigravityStep[], window: StepWindow): string {
  return `Steps ${window.doneCount}/${steps.length}`;
}

function formatStepLine(step: AntigravityStep, theme?: Theme): string {
  const glyph = STEP_GLYPHS[step.status];
  if (!theme) return `  ${glyph} ${step.title}`;

  switch (step.status) {
    case "done":
      return `  ${theme.fg("success", glyph)} ${theme.fg("muted", theme.strikethrough(step.title))}`;
    case "in_progress":
      return `  ${theme.fg("accent", glyph)} ${theme.fg("text", step.title)}`;
    case "failed":
      return `  ${theme.fg("error", glyph)} ${theme.fg("error", step.title)}`;
    case "skipped":
      return `  ${theme.fg("dim", glyph)} ${theme.fg("dim", step.title)}`;
    default:
      return `  ${theme.fg("dim", glyph)} ${theme.fg("muted", step.title)}`;
  }
}

function formatEllipsisLine(theme?: Theme): string {
  return theme ? theme.fg("dim", "  ...") : "  ...";
}

export function formatStepsLines(
  steps: readonly AntigravityStep[],
  options: { maxStepRows?: number; theme?: Theme } = {}
): string[] {
  const maxBodyRows = options.maxStepRows ?? DEFAULT_MAX_STEP_ROWS;
  const window = selectStepWindow(steps, maxBodyRows);
  const header = stepHeaderSummary(steps, window);
  const lines = [options.theme ? options.theme.fg("muted", header) : header];
  if (window.visible.length === 0) return lines;

  const showEllipsis = maxBodyRows >= 3 && steps.length > maxBodyRows;
  if (showEllipsis && window.visible[0]!.index > 0) {
    lines.push(formatEllipsisLine(options.theme));
  }
  for (const { step } of window.visible) {
    lines.push(formatStepLine(step, options.theme));
  }
  if (showEllipsis && window.visible[window.visible.length - 1]!.index < steps.length - 1) {
    lines.push(formatEllipsisLine(options.theme));
  }
  return lines;
}

function maxStepRowsForTerminal(tui: TUI): number {
  const rows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
  if (typeof rows === "number" && rows > 0) {
    if (rows < 12) return 0;
    if (rows < 18) return 1;
  }
  return DEFAULT_MAX_STEP_ROWS;
}

/** Update or clear the live checklist widget above the editor. */
export function updateStepsWidget(ctx: ExtensionContext, steps: readonly AntigravityStep[] | undefined): void {
  if (!ctx.hasUI || typeof ctx.ui.setWidget !== "function") return;
  if (!steps || steps.length === 0) {
    ctx.ui.setWidget(STEPS_WIDGET_KEY, undefined);
    return;
  }

  if (ctx.mode === "rpc") {
    ctx.ui.setWidget(STEPS_WIDGET_KEY, formatStepsLines(steps));
    return;
  }

  const snapshot = steps.map((step) => ({ ...step }));
  ctx.ui.setWidget(
    STEPS_WIDGET_KEY,
    (tui, theme) => {
      const container = new Container();
      const lines = formatStepsLines(snapshot, {
        maxStepRows: maxStepRowsForTerminal(tui),
        theme,
      });
      for (const line of lines) {
        container.addChild(new TruncatedText(line, 1, 0));
      }
      return container;
    },
    { placement: "aboveEditor" }
  );
}

/** Remove the checklist widget when a turn settles or the session changes. */
export function clearStepsWidget(ctx: ExtensionContext): void {
  if (!ctx.hasUI || typeof ctx.ui.setWidget !== "function") return;
  ctx.ui.setWidget(STEPS_WIDGET_KEY, undefined);
}
