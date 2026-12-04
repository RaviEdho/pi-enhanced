/**
 * Pipe mode: Pi as a thin UI over Antigravity's own agent loop.
 *
 * Selecting an Antigravity model arms pipe mode. While armed, every user
 * message is consumed by the `input` hook (`action: "handled"`), so Pi's agent
 * never starts and no Pi model is ever called. The turn runs through `agy acp`
 * and the result is rendered as a TUI-only session entry.
 *
 * This is the sanctioned §6 pattern: the unmodified Antigravity harness driven
 * through its supported ACP interface, with Pi acting as the client UI.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { openConversation, PROMPT_TIMEOUT_FLOOR_MS, type Conversation } from "./acp-session.js";
import {
  AGY_PROVIDER_ID, clampEffort, isAgyModel, loadCachedModels, toAgentConfig, type AgyModelEntry,
} from "./catalog.js";
import { detectAgy } from "./detect.js";
import { PipeLoader } from "./loader.js";
import { clearExternalTurnStats, recordExternalTurn } from "../../ux/usage/external-stats.js";
import { clearToolComponents, isToolCallSettled, trackToolCall } from "./tool-components.js";
import { ensureTuiProbed, setUiContext } from "./live-ui.js";
import { hideBorderSpinner, showBorderSpinner } from "./border-spinner.js";
import { flushThinking, setThinking, resetThinking } from "./thinking-block.js";
import {
  clearStreamBlocks,
  finalizeStreamTurn,
  flushStreamSegment,
  markStreamTextRendered,
  updateStreamSegment,
} from "./stream-block.js";
import { formatTurnSummary } from "../../ux/timer/index.js";
import { buildSummary } from "./entry-renderer.js";
import type { AgyDetection, ToolCallRecord } from "./types.js";

export const PIPE_ENTRY_TYPE = "antigravity-turn";
export const PIPE_USER_ENTRY_TYPE = "antigravity-user";
export const STREAM_ENTRY_TYPE = "antigravity-stream";
const LOADER_KEY = "antigravity-working";

export interface PipeTurnEntry {
  prompt: string;
  text: string;
  thought?: string;
  tools?: ToolCallRecord[];
  model?: string;
  tier?: { name?: string; id?: string };
  usage?: { inputTokens?: number; outputTokens?: number; thoughtTokens?: number; totalTokens?: number };
  context?: { used: number; size: number };
  durationMs: number;
  /** Milliseconds to first streamed token. */
  ttftMs?: number;
  /** Milliseconds spanned by streamed output, for throughput. */
  decodeMs?: number;
  /** Live turn identifier used to avoid duplicating streamed blocks in the active session. */
  liveTurnId?: string;
  error?: string;
}

interface PipeState {
  armed: boolean;
  /** Clamped effort the live conversation was configured with. */
  conversationEffort?: string;
  conversation?: Conversation;
  /** Id of the model the live conversation was configured with. */
  conversationModelId?: string;
  cwd: string;
  detection?: AgyDetection;
  running: boolean;
}

const state: PipeState = { armed: false, cwd: process.cwd(), running: false };

/**
 * Whether the "approvals are bypassed by agy's policy" notice has been shown in
 * this session. It describes configuration, not an event, so it is reported
 * once rather than attached to every turn.
 */
let bypassNotified = false;

export function isPipeArmed(): boolean {
  return state.armed;
}

/**
 * The thinking level the currently running turn was configured with, clamped to
 * what the model offers. Only defined while a turn is actively running — once
 * idle, callers should follow live `ctx.thinkingLevel` (clamped) so `/thinking`
 * and Shift+Tab immediately update the editor border colour.
 */
export function currentPipeEffort(): string | undefined {
  return state.running ? state.conversationEffort : undefined;
}

function lookupModel(model: Model<Api> | undefined): AgyModelEntry | undefined {
  if (!model) return undefined;
  return loadCachedModels()?.find((entry) => entry.id === model.id);
}

async function closeConversation(): Promise<void> {
  const current = state.conversation;
  state.conversation = undefined;
  state.conversationModelId = undefined;
  state.conversationEffort = undefined;
  current?.close();
}

/**
 * Ensure a conversation exists and matches the selected model.
 * A model change starts a fresh Antigravity conversation.
 */
async function ensureConversation(
  model: Model<Api> | undefined,
  ctx: ExtensionContext
): Promise<{ conversation?: Conversation; error?: string }> {
  const entry = lookupModel(model);
  if (!entry) {
    return { error: "The selected Antigravity model is not in the local catalog. Run `/antigravity refresh`." };
  }

  // Model and thinking level are independent axes. Reconfigure in place when
  // only the effort changed, so effort switches keep the conversation.
  if (state.conversation && state.conversationModelId === entry.id) {
    try {
      state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);
      await state.conversation.configure(toAgentConfig(entry, ctx.thinkingLevel));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    return { conversation: state.conversation };
  }

  await closeConversation();
  const conversation = await openConversation(state.cwd, toAgentConfig(entry, ctx.thinkingLevel));
  if (!conversation) {
    return { error: "Could not start the Antigravity agent. Check `/antigravity`." };
  }
  state.conversation = conversation;
  state.conversationModelId = entry.id;
  state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);

  return { conversation };
}

export const TOOL_ENTRY_TYPE = "antigravity-tool";
export const THINKING_ENTRY_TYPE = "antigravity-thinking";

/** Tool calls already written to the transcript in the current turn. */
let emittedToolCalls = new Set<string>();

function toolKey(call: { id?: string; name: string; title: string }): string {
  return call.id ?? `${call.name}:${call.title}`;
}

/**
 * Append one live tool-call entry on first sighting (`tool_call`) and update
 * its mutable component in place when the settled result (`tool_call_update`)
 * arrives.
 */
function emitToolCalls(
  pi: ExtensionAPI,
  calls: ToolCallRecord[],
  ctx: ExtensionContext
): void {
  if (!ctx.hasUI) return;
  for (const call of calls) {
    const settled = isToolCallSettled(call);
    const key = toolKey(call);

    if (!emittedToolCalls.has(key)) {
      // First sighting: create the box in its pending state and let its live
      // component be updated in place when the result arrives.
      emittedToolCalls.add(key);
      trackToolCall(call, false);
      try {
        pi.appendEntry(TOOL_ENTRY_TYPE, { call });
      } catch {
        // Transcript rendering is best-effort.
      }
      if (settled) trackToolCall(call, true);
      continue;
    }

    if (settled) trackToolCall(call, true);
  }
}

function reportTurn(pi: ExtensionAPI, entry: PipeTurnEntry, ctx: ExtensionContext): void {
  try {
    pi.appendEntry(PIPE_ENTRY_TYPE, entry);
  } catch {
    // Rendering is best-effort; the turn already ran.
  }
  // Print/json modes have no transcript renderer, so surface the answer directly.
  if (!ctx.hasUI) {
    if (entry.error && !entry.text) {
      console.error(`[antigravity] ${entry.error}`);
      return;
    }
    if (entry.text) console.log(entry.text.trim());
    if (entry.error) console.error(`[antigravity] ${entry.error}`);
  }
}

async function runPipeTurn(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string
): Promise<void> {
  if (state.running) return;
  state.running = true;
  const startedAt = Date.now();
  emittedToolCalls = new Set<string>();
  const turnId = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
  let segmentSeq = 0;
  let thoughtCursor = 0;
  let textCursor = 0;
  let activeThoughtId: string | undefined;
  let activeThoughtText = "";
  let activeThoughtEmitted = false;
  let activeTextId: string | undefined;
  let activeText = "";
  let activeTextEmitted = false;
  let lastEmittedKind: "thought" | "text" | "tool" | undefined;
  let streamedAnyText = false;

  const closeActiveThought = () => {
    if (!activeThoughtId) return;
    flushThinking(activeThoughtId);
    activeThoughtId = undefined;
    activeThoughtText = "";
    activeThoughtEmitted = false;
  };

  const closeActiveText = () => {
    if (!activeTextId) return;
    flushStreamSegment(activeTextId);
    activeTextId = undefined;
    activeText = "";
    activeTextEmitted = false;
  };

  setUiContext(ctx.ui);
  ensureTuiProbed(ctx);

  // Echo the prompt as its own entry so the transcript reads user → answer,
  // matching native Pi. TUI only; print mode already shows the prompt.
  if (ctx.hasUI) {
    try {
      pi.appendEntry(PIPE_USER_ENTRY_TYPE, { text: prompt });
    } catch {
      // Non-fatal.
    }
  }

  // Pi's built-in spinner is tied to `turn_start`, which never fires here.
  let usingNativeWorking = false;
  let aborted = false;
  const controller = new AbortController();
  if (ctx.hasUI) {
    // Preferred: spinner embedded in the editor's top border (Pi's own slot),
    // reached through the documented editor factory.
    usingNativeWorking = showBorderSpinner(ctx);
    if (!usingNativeWorking) {
      ctx.ui.setWidget(
        LOADER_KEY,
        (tui, theme) =>
          new PipeLoader(tui, theme, "Working", () => {
            aborted = true;
            controller.abort();
          }),
        { placement: "aboveEditor" }
      );
    }
  }

  try {
    state.detection ??= await detectAgy();
    const detection = state.detection;
    if (!detection.ok) {
      reportTurn(pi, {
        prompt,
        text: "",
        durationMs: Date.now() - startedAt,
        error: detection.problems.join(" ") || "Antigravity is unavailable.",
      }, ctx);
      return;
    }

    if (!bypassNotified && detection.policy?.toolPermission === "always-proceed") {
      bypassNotified = true;
      const message =
        "Antigravity: agy toolPermission is 'always-proceed', so Antigravity runs tools " +
        "(including shell commands and file writes) without asking. Change \"toolPermission\" to " +
        "\"request-review\" in ~/.gemini/antigravity-cli/settings.json to be prompted.";
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.error(`[antigravity] ${message}`);
    }

    const { conversation, error } = await ensureConversation(ctx.model, ctx);
    if (!conversation) {
      reportTurn(pi, { prompt, text: "", durationMs: Date.now() - startedAt, error }, ctx);
      return;
    }

    const turn = await conversation.send(prompt, {
      timeoutMs: PROMPT_TIMEOUT_FLOOR_MS,
      signal: controller.signal,
      onProgress: (progress) => {
        if (ctx.hasUI) {
          const thoughtDelta =
            progress.thought.length > thoughtCursor ? progress.thought.slice(thoughtCursor) : "";
          thoughtCursor = progress.thought.length;

          const textDelta =
            progress.text.length > textCursor ? progress.text.slice(textCursor) : "";
          textCursor = progress.text.length;

          if (thoughtDelta) {
            closeActiveText();
            if (!activeThoughtId) {
              activeThoughtId = `${turnId}:th:${segmentSeq++}`;
              activeThoughtText = "";
              activeThoughtEmitted = false;
              resetThinking(activeThoughtId);
            }
            activeThoughtText += thoughtDelta;
            setThinking(activeThoughtText, activeThoughtId);
            if (!activeThoughtEmitted && activeThoughtText.trim().length > 0) {
              activeThoughtEmitted = true;
              lastEmittedKind = "thought";
              try {
                pi.appendEntry(THINKING_ENTRY_TYPE, { segmentId: activeThoughtId });
              } catch {
                // Transcript rendering is best-effort.
              }
            }
          }

          if (textDelta) {
            closeActiveThought();
            if (!activeTextId) {
              activeTextId = `${turnId}:txt:${segmentSeq++}`;
              activeText = "";
              activeTextEmitted = false;
            }
            activeText += textDelta;
            updateStreamSegment(turnId, activeTextId, activeText);
            if (!activeTextEmitted && activeText.trim().length > 0) {
              activeTextEmitted = true;
              streamedAnyText = true;
              lastEmittedKind = "text";
              try {
                pi.appendEntry(STREAM_ENTRY_TYPE, { turnId, segmentId: activeTextId });
              } catch {
                // Transcript rendering is best-effort.
              }
            }
          }

          if (progress.tools.length > 0) {
            const hasNewTool = progress.tools.some((call) => !emittedToolCalls.has(toolKey(call)));
            if (hasNewTool) {
              closeActiveThought();
              closeActiveText();
              lastEmittedKind = "tool";
            }
            emitToolCalls(pi, progress.tools, ctx);
          }
        }
      },
      onPermission: async (request) => {
        const call = request.toolCall;
        const lines: string[] = [];
        lines.push(`Antigravity wants to run: ${call?.name ?? "tool"}`);
        if (call?.title) lines.push(call.title);
        const diff = call?.content?.find((part) => part.type === "diff");
        if (diff?.path) {
          lines.push(`Path: ${diff.path}`);
          if (typeof diff.newText === "string") {
            const body =
              diff.newText.length > 1200 ? `${diff.newText.slice(0, 1200)}\n… (truncated)` : diff.newText;
            lines.push("Proposed content:");
            lines.push(body);
          }
        } else if (call?.kind === "execute") {
          lines.push("This runs a command in your workspace.");
        }
        return ctx.ui.confirm(`Antigravity: ${call?.title || call?.name || "tool"}`, lines.join("\n"));
      },
    });

    closeActiveThought();
    closeActiveText();

    // Tally into the footer's external-loop telemetry (Pi records nothing here,
    // because its own agent never ran).
    recordExternalTurn(AGY_PROVIDER_ID, {
      inputTokens: turn.usage?.inputTokens,
      outputTokens: turn.usage?.outputTokens,
      elapsedMs: Date.now() - startedAt,
      context: turn.context,
    });

    const turnEntry: PipeTurnEntry = {
      prompt,
      text: turn.text,
      thought: turn.thought || undefined,
      tools: turn.tools.length > 0 ? turn.tools : undefined,
      model: conversation.model,
      tier: conversation.tier,
      usage: turn.usage,
      context: turn.context,
      durationMs: Date.now() - startedAt,
      ttftMs: turn.ttftMs,
      decodeMs: turn.decodeMs,
    };

    if (ctx.hasUI && streamedAnyText) {
      const summaryLine = formatTurnSummary(buildSummary(turnEntry)) || undefined;
      if (lastEmittedKind === "text") {
        if (finalizeStreamTurn(turnId, { summaryLine })) {
          turnEntry.liveTurnId = turnId;
        }
      } else if (markStreamTextRendered(turnId)) {
        turnEntry.liveTurnId = turnId;
      }
    }

    reportTurn(pi, turnEntry, ctx);
  } catch (error) {
    closeActiveThought();
    closeActiveText();
    await closeConversation();
    const errorMessage = aborted ? "Cancelled." : error instanceof Error ? error.message : String(error);
    const errorEntry: PipeTurnEntry = {
      prompt,
      text: "",
      durationMs: Date.now() - startedAt,
      error: errorMessage,
    };
    if (ctx.hasUI && streamedAnyText) {
      if (lastEmittedKind === "text") {
        if (finalizeStreamTurn(turnId, { error: errorMessage })) {
          errorEntry.liveTurnId = turnId;
        }
      } else if (markStreamTextRendered(turnId)) {
        errorEntry.liveTurnId = turnId;
      }
    }
    reportTurn(pi, errorEntry, ctx);
  } finally {
    state.running = false;
    if (ctx.hasUI) {
      if (usingNativeWorking) hideBorderSpinner(ctx);
      else ctx.ui.setWidget(LOADER_KEY, undefined);
    }
    void aborted;
  }
}

/** Wire pipe-mode handlers. Call once at extension load. */
export function registerPipeMode(pi: ExtensionAPI): void {
  const syncModel = (model: Model<Api> | undefined): boolean => {
    const armed = isAgyModel(model);
    const wasArmed = state.armed;
    state.armed = armed;
    if (wasArmed && !armed) {
      // Leaving Antigravity models ends the Antigravity conversation; coming
      // back starts a new one rather than resuming stale context.
      void closeConversation();
    }
    return armed;
  };

  pi.on("model_select", async (event, _ctx) => {
    syncModel(event.model);
  });

  pi.on("session_start", async (_event, ctx) => {
    state.cwd = ctx.cwd;
    state.detection = undefined;
    bypassNotified = false;
    emittedToolCalls = new Set<string>();
    clearExternalTurnStats(AGY_PROVIDER_ID);
    clearToolComponents();
    clearStreamBlocks();
    resetThinking();
    await closeConversation();
    syncModel(ctx.model);
  });

  pi.on("session_shutdown", async () => {
    await closeConversation();
    state.armed = false;
    state.running = false;
    bypassNotified = false;
    clearToolComponents();
    clearStreamBlocks();
    resetThinking();
    clearExternalTurnStats(AGY_PROVIDER_ID);
  });

  pi.on("input", async (event, ctx) => {
    if (!state.armed) return { action: "continue" as const };
    // Never intercept our own injected messages.
    if (event.source === "extension") return { action: "continue" as const };
    if (event.images && event.images.length > 0) {
      return {
        action: "handled" as const,
      };
    }

    const text = event.text.trim();
    if (!text) return { action: "continue" as const };

    // Consume the turn: Pi's agent loop must not start, or Antigravity would be
    // serving tokens to Pi's loop (§6(b)). Await it inside the handler — a
    // detached promise outlives the run and its extension ctx goes stale.
    await runPipeTurn(pi, ctx, text);
    return { action: "handled" as const };
  });
}

export const PIPE_PROVIDER_ID = AGY_PROVIDER_ID;
