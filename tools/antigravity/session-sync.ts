/**
 * Antigravity session history backfill via ACP `session/load`.
 *
 * `session/load` replays prior turns as `session/update` notifications before
 * returning `SessionNewResult`. This module reconstructs ordered turns from
 * that stream, diffs them against turns already recorded on the active Pi
 * transcript branch, and returns only the missing tail so Pi stays as close
 * to Antigravity's ground truth as ACP allows without duplicating history or
 * fabricating unmeasured per-turn telemetry.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { diffPart, extractAcpToolOutput, loadSessionHistory, textContent } from "./acp-session.js";
import { clampAgyContextUsage } from "./catalog.js";
import { normalizeToolOutput } from "./normalize.js";
import { AGY_SESSION_ENTRY_TYPE, isGoneSessionError } from "./session-bindings.js";
import type {
  AntigravityTier,
  SessionContent,
  SessionNewResult,
  SessionUpdate,
  ToolCallRecord,
} from "./types.js";

export interface ReplayedTurn {
  prompt: string;
  imageCount?: number;
  text: string;
  thought?: string;
  tools: ToolCallRecord[];
  context?: { used: number; size: number };
}

export interface LoadedAgySession {
  sessionId: string;
  turns: ReplayedTurn[];
  model?: string;
  effort?: string;
  mode?: string;
  tier?: AntigravityTier;
  title?: string;
  context?: { used: number; size: number };
}

export interface LocalTurnSnapshot {
  prompt: string;
  text: string;
}

export type SessionDiffResult =
  | { kind: "up-to-date"; matched: number; totalReplayed: number }
  | { kind: "append"; missing: ReplayedTurn[]; matched: number; totalReplayed: number }
  | { kind: "diverged"; matched: number; totalReplayed: number };

export type LoadAgySessionOutcome =
  | { status: "loaded"; session: LoadedAgySession }
  | { status: "gone"; error: string }
  | { status: "unavailable"; error: string }
  | { status: "cancelled" };

function countImageParts(content: SessionUpdate["content"]): number {
  if (!content) return 0;
  const parts: SessionContent[] = Array.isArray(content) ? content : [content];
  let count = 0;
  for (const part of parts) {
    if (part?.type === "image") count += 1;
  }
  return count;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function applyReplayedToolUpdate(
  turn: ReplayedTurn,
  toolIndex: Map<string, ToolCallRecord>,
  update: SessionUpdate
): void {
  const existing = update.toolCallId ? toolIndex.get(update.toolCallId) : undefined;
  const toolName = update.name ?? existing?.name ?? "tool";
  const toolKind = update.kind ?? existing?.kind;
  const rawArgs = isObjectRecord(update.args)
    ? update.args
    : isObjectRecord(update.rawInput)
      ? update.rawInput
      : undefined;
  const mergedArgs = rawArgs ?? existing?.args;
  const diff = diffPart(update.content) ?? update.diffContent?.find((part) => part.type === "diff");
  const extracted = extractAcpToolOutput(update);
  const normalized =
    extracted.output !== undefined
      ? normalizeToolOutput({
          name: toolName,
          kind: toolKind,
          args: mergedArgs,
          rawOutput: extracted.output,
        })
      : undefined;

  const target: ToolCallRecord = existing ?? {
    id: update.toolCallId,
    name: toolName,
    title: update.title ?? "",
    kind: toolKind,
    args: mergedArgs,
    status: update.status,
  };

  if (!existing) {
    if (update.toolCallId) toolIndex.set(update.toolCallId, target);
    turn.tools.push(target);
  }

  if (update.status) target.status = update.status;
  if (mergedArgs && !target.args) target.args = mergedArgs;
  if (update.title && !target.title) target.title = update.title;
  if (normalized?.output !== undefined && (normalized.output !== "" || target.output === undefined)) {
    target.output = normalized.output;
  }
  if (typeof extracted.exitCode === "number") {
    target.exitCode = extracted.exitCode;
  } else if (normalized && typeof normalized.exitCode === "number") {
    target.exitCode = normalized.exitCode;
  }
  if (normalized?.truncated) {
    target.truncated = true;
    target.fullOutputPath = normalized.fullOutputPath;
  }
  if (update.error?.message) {
    target.error = update.error.message;
  }
  if (diff) {
    target.diff = {
      path: diff.path,
      oldText: diff.oldText,
      newText: diff.newText,
    };
  }
}

/**
 * Reconstruct ordered turns and session metadata from a `session/load`
 * response and its replayed `session/update` notifications.
 */
export function collectReplayedSession(
  sessionId: string,
  result: SessionNewResult,
  updates: readonly SessionUpdate[]
): LoadedAgySession {
  const model =
    result.configOptions?.find((option) => option.id === "model")?.currentValue ??
    result.models?.currentModelId;
  const effort = result.configOptions?.find((option) => option.id === "thought_level")?.currentValue;
  const mode =
    result.modes?.currentModeId ??
    result.configOptions?.find((option) => option.id === "mode")?.currentValue;
  const tier = result._meta?.antigravity?.tier;

  const turns: ReplayedTurn[] = [];
  let current: ReplayedTurn | undefined;
  let toolIndex = new Map<string, ToolCallRecord>();
  let title: string | undefined;
  let latestContext: { used: number; size: number } | undefined;

  const startTurn = (): ReplayedTurn => {
    const next: ReplayedTurn = { prompt: "", text: "", tools: [] };
    turns.push(next);
    current = next;
    toolIndex = new Map();
    return next;
  };

  const ensureTurn = (): ReplayedTurn => current ?? startTurn();

  const hasAssistantActivity = (turn: ReplayedTurn | undefined): boolean =>
    Boolean(turn && (turn.text.length > 0 || (turn.thought?.length ?? 0) > 0 || turn.tools.length > 0));

  for (const update of updates) {
    switch (update.sessionUpdate) {
      case "session_info_update": {
        const nextTitle = typeof update.title === "string" ? update.title.trim() : "";
        if (nextTitle) title = nextTitle;
        break;
      }
      case "usage_update": {
        if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) {
          const clamped = clampAgyContextUsage(model, { used: update.used, size: update.size });
          if (clamped) {
            latestContext = clamped;
            if (current) current.context = clamped;
          }
        }
        break;
      }
      case "user_message_chunk": {
        const turn = !current || hasAssistantActivity(current) ? startTurn() : current;
        const chunkText = textContent(update.content);
        if (chunkText) turn.prompt += chunkText;
        const images = countImageParts(update.content);
        if (images > 0) turn.imageCount = (turn.imageCount ?? 0) + images;
        break;
      }
      case "agent_thought_chunk": {
        const chunkText = textContent(update.content);
        if (!chunkText) break;
        const turn = ensureTurn();
        turn.thought = (turn.thought ?? "") + chunkText;
        break;
      }
      case "agent_message_chunk": {
        const chunkText = textContent(update.content);
        if (!chunkText) break;
        const turn = ensureTurn();
        turn.text += chunkText;
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const turn = ensureTurn();
        applyReplayedToolUpdate(turn, toolIndex, update);
        break;
      }
      default:
        break;
    }
  }

  const normalizedTurns = turns
    .map((turn) => ({
      ...turn,
      prompt: turn.prompt.trim(),
      text: turn.text.trim(),
      thought: turn.thought?.trim() || undefined,
    }))
    .filter(
      (turn) =>
        turn.prompt.length > 0 ||
        (turn.imageCount ?? 0) > 0 ||
        turn.text.length > 0 ||
        Boolean(turn.thought) ||
        turn.tools.length > 0
    );

  return {
    sessionId,
    turns: normalizedTurns,
    model,
    effort,
    mode,
    tier,
    title,
    context: latestContext,
  };
}

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function promptsMatch(local: LocalTurnSnapshot, replayed: ReplayedTurn): boolean {
  const localPrompt = normalizeMatchText(local.prompt);
  const replayedPrompt = normalizeMatchText(replayed.prompt);
  if (localPrompt && replayedPrompt) return localPrompt === replayedPrompt;
  if (!localPrompt && !replayedPrompt) {
    return normalizeMatchText(local.text) === normalizeMatchText(replayed.text);
  }
  return false;
}

function turnsStrictlyMatch(local: LocalTurnSnapshot, replayed: ReplayedTurn): boolean {
  const localPrompt = normalizeMatchText(local.prompt);
  const replayedPrompt = normalizeMatchText(replayed.prompt);
  const localText = normalizeMatchText(local.text);
  const replayedText = normalizeMatchText(replayed.text);
  if (!localPrompt && !localText) return false;
  if (localPrompt !== replayedPrompt) return false;
  if (localText && replayedText) return localText === replayedText;
  return Boolean(localPrompt);
}

/**
 * Extract completed local turns belonging to `sessionId` on the active branch.
 *
 * Stops at any prior detach or binding to a different Antigravity session so
 * attaching a new session inside an existing Pi transcript never collides with
 * turns from an earlier Antigravity session.
 */
export function extractLocalSessionTurns(
  branch: readonly SessionEntry[],
  sessionId: string,
  pipeEntryType = "antigravity-turn"
): LocalTurnSnapshot[] {
  let segmentStart = 0;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== AGY_SESSION_ENTRY_TYPE) continue;
    const data = entry.data as { sessionId?: unknown; cleared?: unknown } | undefined;
    if (data?.cleared === true) {
      segmentStart = i + 1;
      break;
    }
    if (typeof data?.sessionId === "string" && data.sessionId !== sessionId) {
      segmentStart = i + 1;
      break;
    }
  }

  const turns: LocalTurnSnapshot[] = [];
  for (let i = segmentStart; i < branch.length; i += 1) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== pipeEntryType) continue;
    const data = entry.data as
      | {
          prompt?: unknown;
          text?: unknown;
          sessionId?: unknown;
          error?: unknown;
          compaction?: unknown;
        }
      | undefined;
    if (!data || data.error || data.compaction) continue;
    if (typeof data.sessionId === "string" && data.sessionId !== sessionId) continue;
    turns.push({
      prompt: typeof data.prompt === "string" ? data.prompt : "",
      text: typeof data.text === "string" ? data.text : "",
    });
  }
  return turns;
}

/**
 * Diff replayed Antigravity turns against Pi's locally recorded turns.
 *
 * 1. Empty local history -> append all replayed turns.
 * 2. Exact prefix match -> append only the unseen tail.
 * 3. Unique strict tail-anchor match -> append only turns strictly after the
 *    last local turn (handles mid-session attach or older compacted turns
 *    without risking duplicate appends on repeated prompts).
 * 4. Otherwise -> report divergence rather than silently duplicating history.
 */
export function diffReplayedTurns(
  localTurns: readonly LocalTurnSnapshot[],
  replayedTurns: readonly ReplayedTurn[]
): SessionDiffResult {
  const localCount = localTurns.length;
  const totalReplayed = replayedTurns.length;

  if (localCount === 0) {
    return totalReplayed === 0
      ? { kind: "up-to-date", matched: 0, totalReplayed: 0 }
      : { kind: "append", missing: [...replayedTurns], matched: 0, totalReplayed };
  }

  let prefixMatched = 0;
  const maxPrefix = Math.min(localCount, totalReplayed);
  while (prefixMatched < maxPrefix && promptsMatch(localTurns[prefixMatched]!, replayedTurns[prefixMatched]!)) {
    prefixMatched += 1;
  }

  if (prefixMatched === localCount) {
    if (totalReplayed === localCount) {
      return { kind: "up-to-date", matched: localCount, totalReplayed };
    }
    return {
      kind: "append",
      missing: replayedTurns.slice(localCount),
      matched: localCount,
      totalReplayed,
    };
  }

  // Fallback: locate a unique strict match for the newest local turn so
  // sessions attached mid-stream or with compacted earlier history can still
  // recover their unseen tail safely.
  const lastLocal = localTurns[localCount - 1]!;
  const matchingIndices: number[] = [];
  for (let i = 0; i < totalReplayed; i += 1) {
    if (turnsStrictlyMatch(lastLocal, replayedTurns[i]!)) {
      matchingIndices.push(i);
    }
  }
  if (matchingIndices.length === 1) {
    const anchor = matchingIndices[0]!;
    if (anchor === totalReplayed - 1) {
      return { kind: "up-to-date", matched: localCount, totalReplayed };
    }
    return {
      kind: "append",
      missing: replayedTurns.slice(anchor + 1),
      matched: localCount,
      totalReplayed,
    };
  }

  return { kind: "diverged", matched: prefixMatched, totalReplayed };
}

/** Load and reconstruct an Antigravity session's full history via ACP `session/load`. */
export async function loadAgySession(
  sessionId: string,
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<LoadAgySessionOutcome> {
  if (options.signal?.aborted) return { status: "cancelled" };
  try {
    const { result, updates } = await loadSessionHistory(sessionId, cwd, options);
    return {
      status: "loaded",
      session: collectReplayedSession(sessionId, result, updates),
    };
  } catch (error) {
    if (options.signal?.aborted) return { status: "cancelled" };
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: isGoneSessionError(message) ? "gone" : "unavailable",
      error: message,
    };
  }
}
