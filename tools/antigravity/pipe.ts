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

import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import { openConversation, PIPE_IDLE_TIMEOUT_MS, type Conversation } from "./acp-session.ts";
import {
  isAgyModel,
  loadCachedModels,
  toAgentConfig,
  type AgyModelEntry,
  AGY_PROVIDER_ID,
  clampAgyContextUsage,
  clampEffort,
  getAgyContextWindow,
  resolveAgyPostCompactionTokens,
} from "./catalog.ts";
import {
  currentPipeEffort,
  hasPriorPipeTurn,
  isPipeArmed,
  isPipeRunning,
  pipeSharedState,
  rejectIfPipeBusy,
} from "./pipe-state.ts";
import { detectAgy, getConfiguredAgyToolPermission } from "./detect.ts";
import { PipeLoader } from "./loader.ts";
import {
  clearExternalTurnStats,
  EXTERNAL_TURN_SETTLED,
  type ExternalContextUsage,
  getExternalTurnStats,
  markExternalUnmeasuredTurns,
  recordExternalTurn,
  registerExternalCompactor,
  setExternalProviderTier,
  updateExternalContext,
} from "../../ux/usage/external-stats.ts";
import { clearToolComponents, confirmToolPermission, isLiveChecklistCall, isToolCallSettled, trackToolCall } from "./tool-components.ts";
import { clearStepsWidget, updateStepsWidget } from "./steps-widget.ts";
import { handleElicitationRequest } from "./elicitation.ts";
import { ensureTuiProbed, repaint, setUiContext } from "./live-ui.ts";
import {
  attachIdlePipeCompactHook,
  attachPipeEditorHooks,
  clearPipeQueues,
  drainAllPipeFollowUps,
  drainHeldPipeSteers,
  enqueuePipeFollowUp,
  hasPendingPipeMessages,
  hasQueuedPipeFollowUps,
  holdPipeSteer,
  parseCompactCommand,
  restorePipeQueuesToEditor,
  shiftPipeFollowUp,
} from "./pipe-input.ts";
import { disposeInstalledSpinner, hideBorderSpinner, setBorderSpinnerMessage, showBorderSpinner } from "./border-spinner.ts";
import { flushThinking, setThinking, resetThinking } from "./thinking-block.ts";
import {
  clearStreamBlocks,
  finalizeStreamTurn,
  flushStreamSegment,
  markStreamTextRendered,
  updateStreamSegment,
} from "./stream-block.ts";
import { formatTurnSummary, formatWorkingDuration } from "../../ux/timer/index.ts";
import { buildSummary } from "./entry-renderer.ts";
import {
  activeBinding,
  clearBinding,
  ensurePiSessionPersisted,
  forkBinding,
  forwardAgySessionTitle,
  inheritedBinding,
  lastAgyActivity,
  ownsBinding,
  persistBinding,
  restorePipeSessionSelection,
  resumeBinding,
} from "./session-bindings.ts";
import {
  diffReplayedTurns,
  extractLocalSessionTurns,
  loadAgySession,
  type LoadedAgySession,
  type ReplayedTurn,
} from "./session-sync.ts";
import { estimateTurnCost } from "./pricing.ts";
import { promptPlanApproval } from "../../ux/plan/gate.ts";
import { PlanModeManager } from "../../ux/plan/manager.ts";
import { MANUAL_CONTINUE_PROMPT } from "../../ux/continue/prompt.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import type { AntigravityToolPermission } from "../../ux/settings/types.ts";
import type { AgyDetection, AgyExecutionMode, AntigravityStep, PromptUsage, ToolCallRecord } from "./types.ts";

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
  /** Antigravity session this turn ran in; ties the turn to its resumable session. */
  sessionId?: string;
  /**
   * Set when the turn continued an earlier Antigravity session rather than
   * starting one, so a resumed transcript is not mistaken for a new session.
   */
  resumed?: boolean;
  /** Parent Antigravity session id when this turn opened a `session/fork`. */
  forkedFrom?: string;
  usage?: PromptUsage;
  /** API-equivalent USD cost estimated from Pi's built-in model catalog, when matched. */
  estimatedCostUsd?: number;
  context?: { used: number; size: number };
  durationMs?: number;
  /** Milliseconds to first streamed token. */
  ttftMs?: number;
  /** Milliseconds spanned by streamed output, for throughput. */
  decodeMs?: number;
  /** True when this turn was backfilled via ACP `session/load` without per-turn usage/timing. */
  replayed?: boolean;
  /** Live turn identifier used to avoid duplicating streamed blocks in the active session. */
  liveTurnId?: string;
  /** Unique turn identifier tying `antigravity-thinking` and `antigravity-tool` entries together. */
  turnId?: string;
  /** Present when this turn compacted Antigravity's conversation history. */
  compaction?: {
    tokensBefore?: number;
    tokensAfter?: number;
    instructions?: string;
  };
  error?: string;
}

interface PipeState {
  armed: boolean;
  /** Clamped effort the live conversation was configured with. */
  conversationEffort?: string;
  conversation?: Conversation;
  /** Id of the model the live conversation was configured with. */
  conversationModelId?: string;
  /** Tool permission preset the live `agy acp` process was spawned with. */
  conversationToolPermission?: AntigravityToolPermission;
  /**
   * The Antigravity session the live conversation is attached to, or the one a
   * new conversation should resume. Kept here as well as in the transcript so a
   * turn does not have to re-read the branch to find it.
   */
  sessionBinding?: { sessionId: string; cwd: string };
  /** Session id `/antigravity resume` attached explicitly. */
  pendingResume?: string;
  /** Inherited parent session id on a fork waiting for `session/fork` on turn 1. */
  pendingForkFrom?: string;

  /** Whether the live conversation continued an earlier Antigravity session. */
  conversationResumed: boolean;
  /** Parent session id when the current conversation was created via `session/fork`. */
  conversationForkedFrom?: string;
  cwd: string;
  detection?: AgyDetection;
  running: boolean;
  /** True while the active pipe turn is running `/compact`. */
  compacting?: boolean;
  /** Set while a turn is running, so a mid-turn detach can abort it. */
  controller?: AbortController;
  /** The staleness check runs once per Pi session, not once per turn. */
  stalenessChecked?: boolean;
  /** In-flight `session/load` backfill to prevent duplicate concurrent appends. */
  syncInFlight?: Promise<SyncPipeSessionResult>;
}

export interface SyncPipeSessionResult {
  status:
    | "synced"
    | "up-to-date"
    | "diverged"
    | "gone"
    | "unavailable"
    | "cancelled"
    | "no-session"
    | "busy";
  sessionId?: string;
  appended?: number;
  matched?: number;
  totalReplayed?: number;
  error?: string;
}

let _conversationEffort: string | undefined;
let _sessionBinding: { sessionId: string; cwd: string } | undefined;
let _pendingResume: string | undefined;
let _pendingForkFrom: string | undefined;

const state: PipeState = {
  get armed() {
    return pipeSharedState.armed;
  },
  set armed(value: boolean) {
    pipeSharedState.armed = value;
  },
  get running() {
    return pipeSharedState.running;
  },
  set running(value: boolean) {
    pipeSharedState.running = value;
  },
  get conversationEffort() {
    return _conversationEffort;
  },
  set conversationEffort(value: string | undefined) {
    _conversationEffort = value;
    pipeSharedState.conversationEffort = value;
  },
  get sessionBinding() {
    return _sessionBinding;
  },
  set sessionBinding(value: { sessionId: string; cwd: string } | undefined) {
    _sessionBinding = value;
    pipeSharedState.hasSessionBinding = Boolean(value);
  },
  get pendingResume() {
    return _pendingResume;
  },
  set pendingResume(value: string | undefined) {
    _pendingResume = value;
    pipeSharedState.hasPendingResume = Boolean(value);
  },
  get pendingForkFrom() {
    return _pendingForkFrom;
  },
  set pendingForkFrom(value: string | undefined) {
    _pendingForkFrom = value;
    pipeSharedState.hasPendingForkFrom = Boolean(value);
  },
  conversationResumed: false,
  cwd: process.cwd(),
};

export {
  currentPipeEffort,
  hasPriorPipeTurn,
  isPipeArmed,
  isPipeRunning,
  rejectIfPipeBusy,
};

/**
 * Whether `ctx` still belongs to the active session.
 *
 * Pi invalidates the extension ctx when the session is replaced or reloaded
 * (`/new`, `/resume`, `/fork`, `/reload`), after which every property access on
 * it throws. A pipe turn that was still running at that point must stop
 * touching the ctx instead of letting that error escape the input handler.
 */
function ctxIsLive(ctx: ExtensionContext): boolean {
  try {
    void ctx.hasUI;
    return true;
  } catch {
    return false;
  }
}

function lookupModel(model: Model<Api> | undefined): AgyModelEntry | undefined {
  if (!model) return undefined;
  return loadCachedModels()?.find((entry) => entry.id === model.id);
}

/**
 * Release the live conversation without forgetting the binding, so the next
 * turn resumes it. Used by model switches, detach, and shutdown.
 */
function releaseConversation(): void {
  const current = state.conversation;
  state.conversation = undefined;
  state.conversationModelId = undefined;
  state.conversationEffort = undefined;
  state.conversationToolPermission = undefined;
  state.conversationResumed = false;
  state.conversationForkedFrom = undefined;
  current?.onTitleUpdate(undefined);
  current?.close();
}

function bindConversationTitle(
  pi: ExtensionAPI,
  conversation: Conversation,
  ctx: ExtensionContext
): void {
  conversation.onTitleUpdate((title) => {
    if (state.conversation !== conversation || state.compacting || !ctxIsLive(ctx)) return;
    if (forwardAgySessionTitle(pi, ctx, title) && ctx.hasUI) repaint();
  });
  if (!state.compacting && conversation.title && ctxIsLive(ctx)) {
    if (forwardAgySessionTitle(pi, ctx, conversation.title) && ctx.hasUI) repaint();
  }
}

/** Release the conversation and drop the binding: the next turn starts fresh. */
function closeConversation(pi?: ExtensionAPI): void {
  releaseConversation();
  state.sessionBinding = undefined;
  state.pendingResume = undefined;
  state.pendingForkFrom = undefined;
  if (pi) clearBinding(pi);
}

/**
 * Remember where a conversation ran so a later Pi process can resume it.
 */
function adoptConversation(pi: ExtensionAPI, conversation: Conversation, ctx: ExtensionContext): void {
  setExternalProviderTier(AGY_PROVIDER_ID, conversation.tier?.id || conversation.tier?.name);
  bindConversationTitle(pi, conversation, ctx);
  const binding = { sessionId: conversation.sessionId, model: conversation.model, cwd: state.cwd };
  state.sessionBinding = { sessionId: binding.sessionId, cwd: binding.cwd };
  state.pendingResume = undefined;
  state.pendingForkFrom = undefined;
  // A binding this Pi session already owns needs no second entry; a new session,
  // or one inherited through a fork, does.
  const current = activeBinding(ctx);
  if (current?.sessionId === binding.sessionId && ownsBinding(ctx, current)) return;
  try {
    persistBinding(pi, ctx, binding);
  } catch {
    // Binding persistence is best-effort; the turn can still run.
  }
}

/**
 * The Antigravity session the next turn should continue, if any.
 *
 * An explicit `/antigravity resume` wins, then the transcript (what `pi -r`
 * restores, and what carries any detach marker), then the live binding for this
 * process. A binding inherited through a fork is not ours, so it is skipped.
 */
function resumeTarget(ctx: ExtensionContext): string | undefined {
  if (state.pendingResume) return state.pendingResume;
  const bound = activeBinding(ctx);
  if (ownsBinding(ctx, bound)) return bound?.sessionId;
  return state.sessionBinding?.sessionId;
}

/**
 * The parent Antigravity session a forked Pi session should branch from on its
 * first turn via `session/fork`, unless overridden or detached.
 */
function forkSource(ctx: ExtensionContext): string | undefined {
  if (state.pendingForkFrom) return state.pendingForkFrom;
  return inheritedBinding(ctx)?.sessionId;
}

function desiredAgyMode(): AgyExecutionMode {
  return PlanModeManager.getInstance().isEnabled() ? "plan" : "implement";
}

function notifyWarning(ctx: ExtensionContext, message: string): void {
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else console.error(`[antigravity] ${message}`);
}

/**
 * Ensure a conversation exists and matches the selected model.
 *
 * A model change ends the Antigravity conversation but keeps its binding, so a
 * later switch back resumes it instead of starting over.
 */
async function ensureConversation(
  pi: ExtensionAPI,
  model: Model<Api> | undefined,
  ctx: ExtensionContext
): Promise<{ conversation?: Conversation; error?: string }> {
  const entry = lookupModel(model);
  if (!entry) {
    return { error: "The selected Antigravity model is not in the local catalog. Run `/antigravity refresh`." };
  }
  state.cwd = ctx.cwd;

  // Model, thinking level, and execution mode are independent axes. Reconfigure
  // in place when only effort or plan/implement mode changed (tool permission
  // requires respawning `agy acp` with the matching `--cli_dir_name`).
  const mode = desiredAgyMode();
  const toolPermission = getConfiguredAgyToolPermission();
  if (
    state.conversation &&
    state.conversationModelId === entry.id &&
    state.conversationToolPermission === toolPermission
  ) {
    try {
      state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);
      await state.conversation.configure({ ...toAgentConfig(entry, ctx.thinkingLevel), mode });
      bindConversationTitle(pi, state.conversation, ctx);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    return { conversation: state.conversation };
  }

  releaseConversation();
  const config = { ...toAgentConfig(entry, ctx.thinkingLevel), mode, toolPermission };

  // 1. Continue the session this Pi session already owns (or attached explicitly).
  const target = resumeTarget(ctx);
  if (target) {
    const outcome = await resumeBinding(target, config, state.cwd);
    if (outcome.status === "resumed") {
      state.conversation = outcome.conversation;
      state.conversationModelId = entry.id;
      state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);
      state.conversationToolPermission = toolPermission;
      state.conversationResumed = true;
      state.conversationForkedFrom = undefined;
      adoptConversation(pi, outcome.conversation, ctx);
      return { conversation: outcome.conversation };
    }
    if (outcome.status === "gone") {
      // Antigravity no longer knows this session. Stop pointing at it rather
      // than retrying a dead id on every turn.
      notifyWarning(
        ctx,
        `Antigravity session ${target} is no longer available (${outcome.error}). Starting a new Antigravity session.`
      );
      closeConversation(pi);
    } else {
      state.pendingResume = target;
      return { error: `Could not resume Antigravity session ${target}: ${outcome.error}` };
    }
  }

  // 2. If this Pi session is a fork with an inherited binding, fork Antigravity too.
  const source = forkSource(ctx);
  if (source) {
    const outcome = await forkBinding(source, state.cwd, config);
    if (outcome.status === "forked") {
      state.conversation = outcome.conversation;
      state.conversationModelId = entry.id;
      state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);
      state.conversationToolPermission = toolPermission;
      state.conversationResumed = false;
      state.conversationForkedFrom = source;
      adoptConversation(pi, outcome.conversation, ctx);
      return { conversation: outcome.conversation };
    }
    if (outcome.status === "gone" || outcome.status === "unsupported") {
      const reason =
        outcome.status === "unsupported"
          ? `Antigravity agent does not support session/fork (${outcome.error})`
          : `Antigravity parent session ${source} is no longer available (${outcome.error})`;
      notifyWarning(ctx, `${reason}. Starting a new Antigravity session.`);
      closeConversation(pi);
    } else {
      state.pendingForkFrom = source;
      return { error: `Could not fork Antigravity session ${source}: ${outcome.error}` };
    }
  }

  // 3. Otherwise start a new session and bind it to this Pi transcript.
  const conversation = await openConversation(state.cwd, config);
  if (!conversation) {
    return { error: "Could not start the Antigravity agent. Check `/antigravity`." };
  }
  state.conversation = conversation;
  state.conversationModelId = entry.id;
  state.conversationEffort = clampEffort(ctx.thinkingLevel, entry.efforts);
  state.conversationToolPermission = toolPermission;
  state.conversationResumed = false;
  state.conversationForkedFrom = undefined;
  adoptConversation(pi, conversation, ctx);

  return { conversation };
}

/**
 * Attach the live or next conversation to a specific Antigravity session.
 * Backs `/antigravity resume <sessionId>`.
 *
 * The binding is written immediately rather than on the next turn, so the
 * attachment survives leaving Pi before chatting and a later `pi -r` continues
 * the session that was picked.
 */
export function attachSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  sessionId: string,
  title?: string
): void {
  releaseConversation();
  state.sessionBinding = { sessionId, cwd: state.cwd };
  state.pendingResume = sessionId;
  state.pendingForkFrom = undefined;
  if (title) {
    forwardAgySessionTitle(pi, ctx, title);
  }
  try {
    persistBinding(pi, ctx, { sessionId, cwd: state.cwd });
  } catch {
    // Binding persistence is best-effort; the attach still applies this run.
  }
}

/** Drop the binding so the next turn starts a new Antigravity session. */
export function detachSession(pi: ExtensionAPI): void {
  state.controller?.abort();
  closeConversation(pi);
}

/**
 * Close any live `agy acp` process while keeping the recorded session binding.
 * Used before CLI updates or auth changes so the next turn spawns fresh.
 */
export function closePipeProcess(): void {
  releaseConversation();
}

/**
 * Reset live ACP state and rehydrate the session binding after switching
 * Antigravity profiles so the next turn starts or resumes within the new profile.
 */
export function syncPipeProfileChange(ctx: ExtensionContext): void {
  releaseConversation();
  state.detection = undefined;
  state.pendingResume = undefined;
  state.stalenessChecked = false;
  const bound = activeBinding(ctx);
  const owned = ownsBinding(ctx, bound);
  state.sessionBinding = owned ? bound : undefined;
  state.pendingForkFrom = !owned && bound ? bound.sessionId : undefined;
}

/**
 * Whether pipe mode should resume rather than start on the next turn.
 * Reported by `/antigravity` so the state is never guessed at.
 */
export function pendingSessionResume(): string | undefined {
  return state.conversation?.sessionId ?? state.pendingResume ?? state.sessionBinding?.sessionId;
}

/**
 * Parent Antigravity session waiting to be forked on the next turn, if any.
 */
export function pendingSessionFork(): string | undefined {
  if (pendingSessionResume()) return undefined;
  return state.pendingForkFrom;
}

export const TOOL_ENTRY_TYPE = "antigravity-tool";
export const THINKING_ENTRY_TYPE = "antigravity-thinking";

/** Tool calls already written to the transcript in the current turn. */
let emittedToolCalls = new Set<string>();
/** Tool calls whose settled output has already been persisted in the current turn. */
let settledToolCalls = new Set<string>();

function toolKey(call: { id?: string; name: string; title: string }): string {
  return call.id ?? `${call.name}:${call.title}`;
}

/**
 * Append one live tool-call entry on first sighting (`tool_call`), mutate its
 * live component in place when the settled result (`tool_call_update`) arrives,
 * and persist a settled update entry so resume renders full tool results.
 */
function emitToolCalls(
  pi: ExtensionAPI,
  calls: ToolCallRecord[],
  ctx: ExtensionContext,
  turnId: string
): void {
  if (!ctx.hasUI) return;
  for (const call of calls) {
    if (isLiveChecklistCall(call)) continue;
    const settled = isToolCallSettled(call);
    const key = toolKey(call);

    if (!emittedToolCalls.has(key)) {
      // First sighting: create the box in its pending state and let its live
      // component be updated in place when the result arrives.
      emittedToolCalls.add(key);
      trackToolCall(call, false, turnId);
      try {
        pi.appendEntry(TOOL_ENTRY_TYPE, { call, turnId });
      } catch {
        // Transcript rendering is best-effort.
      }
      if (settled) {
        settledToolCalls.add(key);
        trackToolCall(call, true, turnId);
      }
      continue;
    }

    if (settled) {
      trackToolCall(call, true, turnId);
      if (!settledToolCalls.has(key)) {
        settledToolCalls.add(key);
        try {
          pi.appendEntry(TOOL_ENTRY_TYPE, { call, turnId, update: true });
        } catch {
          // Transcript rendering is best-effort.
        }
      }
    }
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
    if (entry.compaction && !entry.text) {
      const before = entry.compaction.tokensBefore;
      const after = entry.compaction.tokensAfter;
      const span =
        typeof before === "number" && typeof after === "number"
          ? ` (${before.toLocaleString()} -> ${after.toLocaleString()} tokens)`
          : typeof after === "number"
            ? ` (${after.toLocaleString()} tokens remaining)`
            : typeof before === "number"
              ? ` (from ${before.toLocaleString()} tokens)`
              : "";
      console.log(`Compacted Antigravity context${span}.`);
      return;
    }
    if (entry.text) console.log(entry.text.trim());
    if (entry.error) console.error(`[antigravity] ${entry.error}`);
  }
}

interface PipeTurnOutcome {
  text?: string;
  aborted: boolean;
  error?: string;
}

interface RunPipeTurnOptions {
  images?: ImageContent[];
  /** Set false for invisible continuation turns (e.g. literal `.`). Defaults to true. */
  displayUserEntry?: boolean;
  /** Set when running `/compact` against the active Antigravity session. */
  compaction?: {
    tokensBefore?: number;
    instructions?: string;
  };
  /** Custom top-border spinner label (defaults to `"Working"`). */
  spinnerMessage?: string;
  /** Whether to install the turn spinner/editor wrapper (disable inside modal overlays). */
  showSpinner?: boolean;
  /** Optional external abort signal (e.g. cancelling compaction from a dialog). */
  signal?: AbortSignal;
}

interface PipeWorkingController {
  initialMessage: string;
  start: (usingBorder: boolean) => void;
  bindLoader: (loader: PipeLoader) => void;
  pauseForPrompt: <T>(fn: () => Promise<T>) => Promise<T>;
  dispose: () => void;
}

/**
 * Drives the live `"Working (1s)"` elapsed timer on Antigravity's spinner
 * (border spinner or fallback widget) while `timer.showWorkingTelemetry` is
 * enabled, pausing and excluding time spent waiting on interactive prompts.
 */
function createPipeWorkingController(
  ctx: ExtensionContext,
  startedAt: number,
  fallbackMessage: string,
  enableTimer: boolean
): PipeWorkingController {
  if (!enableTimer) {
    return {
      initialMessage: fallbackMessage,
      start: () => {},
      bindLoader: () => {},
      pauseForPrompt: (fn) => fn(),
      dispose: () => {},
    };
  }

  const isTelemetryEnabled = (): boolean =>
    EnhancedSettingsStore.getInstance().get("timer.showWorkingTelemetry");

  let usingBorder = false;
  let loader: PipeLoader | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let waitingCount = 0;
  let waitingMs = 0;
  let waitingSinceMs: number | undefined;
  let lastMessage = "";

  const computeMessage = (now = Date.now()): string => {
    if (!isTelemetryEnabled()) return fallbackMessage;
    if (waitingSinceMs !== undefined) return "Waiting for your response…";
    const elapsedSeconds = Math.floor(Math.max(0, now - startedAt - waitingMs) / 1000);
    return `Working (${formatWorkingDuration(elapsedSeconds)})`;
  };

  const applyMessage = (message: string) => {
    if (disposed || message === lastMessage) return;
    lastMessage = message;
    if (usingBorder) {
      setBorderSpinnerMessage(message);
    } else {
      loader?.setMessage(message);
    }
  };

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const startTimer = () => {
    if (disposed || !isTelemetryEnabled() || waitingSinceMs !== undefined) {
      stopTimer();
      applyMessage(computeMessage());
      return;
    }
    applyMessage(computeMessage());
    if (!timer) {
      timer = setInterval(() => {
        if (disposed || !state.running || !ctxIsLive(ctx)) {
          stopTimer();
          return;
        }
        applyMessage(computeMessage());
      }, 250);
      timer.unref?.();
    }
  };

  const unsubscribeSettings = EnhancedSettingsStore.getInstance().onChange((_settings, changedKey) => {
    if (changedKey !== "timer.showWorkingTelemetry" || disposed || !state.running || !ctxIsLive(ctx)) {
      return;
    }
    if (isTelemetryEnabled()) {
      if (waitingSinceMs !== undefined) {
        applyMessage(computeMessage());
      } else {
        startTimer();
      }
    } else {
      stopTimer();
      applyMessage(computeMessage());
    }
  });

  lastMessage = computeMessage(startedAt);

  return {
    initialMessage: lastMessage,
    start: (border) => {
      usingBorder = border;
      startTimer();
    },
    bindLoader: (instance) => {
      loader = instance;
      if (lastMessage) instance.setMessage(lastMessage);
    },
    pauseForPrompt: async <T>(fn: () => Promise<T>): Promise<T> => {
      if (waitingCount === 0) {
        waitingSinceMs = Date.now();
        stopTimer();
        applyMessage(computeMessage());
      }
      waitingCount += 1;
      try {
        return await fn();
      } finally {
        waitingCount = Math.max(0, waitingCount - 1);
        if (waitingCount === 0 && waitingSinceMs !== undefined) {
          waitingMs += Math.max(0, Date.now() - waitingSinceMs);
          waitingSinceMs = undefined;
          if (!disposed && state.running && ctxIsLive(ctx)) {
            startTimer();
          }
        }
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopTimer();
      unsubscribeSettings();
      loader = undefined;
    },
  };
}

async function runPipeTurn(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  options: RunPipeTurnOptions = {}
): Promise<PipeTurnOutcome> {
  if (state.running) return { aborted: false, error: "busy" };
  state.running = true;
  const images = options.images ?? [];
  const isCompaction = Boolean(options.compaction);
  state.compacting = isCompaction;
  const displayUserEntry = !isCompaction && options.displayUserEntry !== false;
  const showSpinner = options.showSpinner !== false;
  const spinnerMessage = options.spinnerMessage ?? "Working";
  const startedAt = Date.now();
  const workingStatus = createPipeWorkingController(
    ctx,
    startedAt,
    spinnerMessage,
    ctx.hasUI && showSpinner && options.spinnerMessage === undefined
  );
  emittedToolCalls = new Set<string>();
  settledToolCalls = new Set<string>();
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
  let lastContextUsed: number | undefined;
  let lastContextSize: number | undefined;
  let lastForwardedTitle: string | undefined;
  let lastRenderedSteps: AntigravityStep[] | undefined;

  const closeActiveThought = () => {
    if (!activeThoughtId) return;
    flushThinking(activeThoughtId);
    if (ctx.hasUI && activeThoughtEmitted && activeThoughtText.trim().length > 0) {
      try {
        pi.appendEntry(THINKING_ENTRY_TYPE, {
          segmentId: activeThoughtId,
          turnId,
          text: activeThoughtText.trim(),
          settled: true,
        });
      } catch {
        // Transcript rendering is best-effort.
      }
    }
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

  // Flush Pi's `.jsonl` file before writing custom pipe entries so pure
  // Antigravity sessions persist without needing a normal Pi message first.
  ensurePiSessionPersisted(ctx);

  const emitUserEntry = (entryText: string, imageCount = 0) => {
    if (!ctx.hasUI) return;
    try {
      pi.appendEntry(PIPE_USER_ENTRY_TYPE, {
        text: entryText,
        ...(imageCount > 0 ? { imageCount } : {}),
      });
    } catch {
      // Non-fatal.
    }
  };

  // Echo the prompt as its own entry so the transcript reads user → answer,
  // matching native Pi. TUI only; print mode already shows the prompt.
  if (displayUserEntry) {
    emitUserEntry(prompt, images.length);
  }

  // Pi's built-in spinner is tied to `turn_start`, which never fires here.
  let usingNativeWorking = false;
  let aborted = false;
  let turnStarted = false;
  let turnError: string | undefined;
  let turnText: string | undefined;
  const controller = new AbortController();
  state.controller = controller;

  const dispatchSteer = (steerText: string, alreadyDisplayed = false) => {
    const active = state.conversation;
    if (!active || !turnStarted) {
      holdPipeSteer(steerText, ctx, { displayed: alreadyDisplayed });
      return;
    }

    let displayed = alreadyDisplayed;
    const status = active.steer(steerText, {
      onBlocked: () => {
        holdPipeSteer(steerText, ctx, { displayed });
      },
    });
    if (status === "idle") {
      enqueuePipeFollowUp(steerText, ctx);
      return;
    }
    if (status === "blocked") {
      holdPipeSteer(steerText, ctx, { displayed });
      return;
    }
    if (!displayed) {
      displayed = true;
      closeActiveThought();
      closeActiveText();
      lastEmittedKind = undefined;
      emitUserEntry(steerText);
      if (ctx.hasUI) repaint();
    }
  };

  const flushHeldSteers = () => {
    for (const item of drainHeldPipeSteers(ctx)) {
      dispatchSteer(item.text, item.displayed);
    }
  };

  const abortTurn = () => {
    aborted = true;
    controller.abort();
  };

  const onExternalAbort = () => abortTurn();
  if (options.signal) {
    if (options.signal.aborted) {
      abortTurn();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (ctx.hasUI && showSpinner) {
    // Preferred: spinner embedded in the editor's top border (Pi's own slot),
    // reached through the documented editor factory.
    usingNativeWorking = showBorderSpinner(ctx, (editor) => {
      attachPipeEditorHooks(editor, pi, ctx, {
        onSteer: (steerText) => dispatchSteer(steerText),
        onAbort: abortTurn,
        onCompact: () => {
          rejectIfPipeBusy(ctx);
        },
      });
    }, workingStatus.initialMessage);
    if (!usingNativeWorking) {
      ctx.ui.setWidget(
        LOADER_KEY,
        (tui, theme) => {
          const loader = new PipeLoader(tui, theme, workingStatus.initialMessage, abortTurn);
          workingStatus.bindLoader(loader);
          return loader;
        },
        { placement: "aboveEditor" }
      );
    }
    workingStatus.start(usingNativeWorking);
  }

  try {
    state.detection ??= await detectAgy();
    const detection = state.detection;
    if (!detection.ok) {
      turnError = detection.problems.join(" ") || "Antigravity is unavailable.";
      reportTurn(pi, {
        prompt,
        text: "",
        durationMs: Date.now() - startedAt,
        error: turnError,
      }, ctx);
      return { aborted, error: turnError };
    }

    const { conversation, error } = await ensureConversation(pi, ctx.model, ctx);
    if (aborted || controller.signal.aborted) {
      return { aborted: true, error: "Cancelled." };
    }
    if (!conversation) {
      turnError = error ?? "Could not start Antigravity conversation.";
      reportTurn(pi, { prompt, text: "", durationMs: Date.now() - startedAt, error: turnError }, ctx);
      return { aborted, error: turnError };
    }

    const turn = await conversation.send(prompt, {
      timeoutMs: 0,
      idleTimeoutMs: PIPE_IDLE_TIMEOUT_MS,
      signal: controller.signal,
      images,
      onTurnStarted: () => {
        turnStarted = true;
        flushHeldSteers();
      },
      onInteractionSettled: () => {
        flushHeldSteers();
      },
      onProgress: (progress) => {
        if (!isCompaction && progress.title && progress.title !== lastForwardedTitle) {
          lastForwardedTitle = progress.title;
          if (forwardAgySessionTitle(pi, ctx, progress.title) && ctx.hasUI) repaint();
        }
        if (!isCompaction) {
          const activeModelId = conversation.model ?? state.conversationModelId ?? ctx.model?.id;
          const reportedContext = clampAgyContextUsage(activeModelId, progress.context);
          if (
            reportedContext &&
            reportedContext.size > 0 &&
            (reportedContext.used !== lastContextUsed || reportedContext.size !== lastContextSize)
          ) {
            lastContextUsed = reportedContext.used;
            lastContextSize = reportedContext.size;
            updateExternalContext(AGY_PROVIDER_ID, reportedContext);
            if (ctx.hasUI) repaint();
          }
        }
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
                pi.appendEntry(THINKING_ENTRY_TYPE, { segmentId: activeThoughtId, turnId });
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

          if (progress.steps !== lastRenderedSteps) {
            lastRenderedSteps = progress.steps;
            updateStepsWidget(ctx, progress.steps);
          }

          const visibleTools = progress.tools.filter((call) => !isLiveChecklistCall(call));
          if (visibleTools.length > 0) {
            const hasNewTool = visibleTools.some((call) => !emittedToolCalls.has(toolKey(call)));
            if (hasNewTool) {
              closeActiveThought();
              closeActiveText();
              lastEmittedKind = "tool";
            }
            emitToolCalls(pi, visibleTools, ctx, turnId);
          }
        }
      },
      onPermission: (request) =>
        workingStatus.pauseForPrompt(() => confirmToolPermission(request, ctx, controller.signal)),
      onElicitation: (request) =>
        workingStatus.pauseForPrompt(() => handleElicitationRequest(request, ctx, controller.signal)),
    });

    closeActiveThought();
    closeActiveText();

    if (!isCompaction && turn.title && turn.title !== lastForwardedTitle) {
      lastForwardedTitle = turn.title;
      if (forwardAgySessionTitle(pi, ctx, turn.title) && ctx.hasUI) repaint();
    }

    const cancelled = aborted || controller.signal.aborted || turn.stopReason === "cancelled";
    if (cancelled) {
      aborted = true;
      turnError = "Cancelled.";
    }

    // Tally into the footer's external-loop telemetry (Pi records nothing here,
    // because its own agent never ran).
    const modelId = conversation.model ?? state.conversationModelId ?? ctx.model?.id;
    const settledContext = clampAgyContextUsage(modelId, turn.context);
    const postCompactionTokens =
      options.compaction && !cancelled
        ? resolveAgyPostCompactionTokens(settledContext?.used, options.compaction.tokensBefore, turn.usage)
        : undefined;
    const contextWindow =
      settledContext?.size ??
      getExternalTurnStats(AGY_PROVIDER_ID)?.context?.size ??
      (modelId ? getAgyContextWindow(modelId) : undefined);
    const persistedContext = isCompaction
      ? !cancelled && postCompactionTokens !== undefined && contextWindow && contextWindow > 0
        ? { used: postCompactionTokens, size: contextWindow }
        : undefined
      : settledContext;
    const telemetryContext: ExternalContextUsage | undefined =
      options.compaction && !cancelled
        ? persistedContext ?? (contextWindow && contextWindow > 0 ? { used: null, size: contextWindow } : undefined)
        : settledContext;
    const elapsedMs = Date.now() - startedAt;
    const estimatedCostUsd = cancelled
      ? undefined
      : recordTurnTelemetry(
          modelId,
          turn.usage,
          telemetryContext,
          elapsedMs,
          undefined,
          conversation.tier?.id || conversation.tier?.name,
          settledContext
        );

    const forkedFrom = state.conversationForkedFrom;
    state.conversationForkedFrom = undefined;
    const turnEntry: PipeTurnEntry = {
      prompt,
      text: turn.text,
      thought: turn.thought || undefined,
      tools: turn.tools.length > 0 ? turn.tools : undefined,
      model: modelId,
      tier: conversation.tier,
      sessionId: conversation.sessionId,
      resumed: state.conversationResumed || undefined,
      forkedFrom,
      usage: turn.usage,
      estimatedCostUsd,
      context: persistedContext,
      durationMs: elapsedMs,
      ttftMs: turn.ttftMs,
      decodeMs: turn.decodeMs,
      turnId,
      ...(options.compaction && !cancelled
        ? {
            compaction: {
              tokensBefore: options.compaction.tokensBefore,
              ...(postCompactionTokens !== undefined ? { tokensAfter: postCompactionTokens } : {}),
              ...(options.compaction.instructions ? { instructions: options.compaction.instructions } : {}),
            },
          }
        : {}),
      ...(cancelled ? { error: "Cancelled." } : {}),
    };

    if (ctx.hasUI && streamedAnyText) {
      const showSummary = EnhancedSettingsStore.getInstance().get("timer.showSummary");
      const summaryLine =
        cancelled || !showSummary ? undefined : formatTurnSummary(buildSummary(turnEntry)) || undefined;
      if (lastEmittedKind === "text") {
        if (finalizeStreamTurn(turnId, cancelled ? { error: "Cancelled." } : { summaryLine })) {
          turnEntry.liveTurnId = turnId;
        }
      } else if (markStreamTextRendered(turnId)) {
        turnEntry.liveTurnId = turnId;
      }
    }

    reportTurn(pi, turnEntry, ctx);
    if (!cancelled) {
      turnText = turn.text;
      pi.events.emit(EXTERNAL_TURN_SETTLED, { provider: AGY_PROVIDER_ID });
    }
    if (ctx.hasUI) repaint();
  } catch (error) {
    closeActiveThought();
    closeActiveText();
    // A cancel keeps the binding: `/antigravity resume` or the next turn can
    // continue the same Antigravity session. Any other failure releases the
    // process but keeps the binding too, so a retry resumes rather than resets.
    releaseConversation();
    const errorMessage =
      aborted || controller.signal.aborted
        ? "Cancelled."
        : error instanceof Error
          ? error.message
          : String(error);
    turnError = errorMessage;
    const errorEntry: PipeTurnEntry = {
      prompt,
      text: "",
      durationMs: Date.now() - startedAt,
      error: errorMessage,
    };
    // The session may have been replaced (see `session_shutdown`), which
    // aborts the turn *and* invalidates the ctx. Nothing can be recorded or
    // repainted on that session anymore, so stop here rather than throwing
    // out of the input handler.
    if (!ctxIsLive(ctx)) return { text: undefined, aborted, error: turnError };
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
    rehydrateExternalStats(ctx);
    if (ctx.hasUI) repaint();
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
    workingStatus.dispose();
    state.running = false;
    state.compacting = false;
    state.controller = undefined;
    // The session may have been replaced while this turn ran (see the
    // `session_shutdown` handler), in which case the ctx is stale and every
    // access throws. The spinner is already disposed in that case.
    if (ctxIsLive(ctx)) {
      clearStepsWidget(ctx);
      if (usingNativeWorking) hideBorderSpinner(ctx);
      else ctx.ui.setWidget(LOADER_KEY, undefined);
    } else {
      disposeInstalledSpinner();
    }
  }
  return { text: turnText, aborted, error: turnError };
}

function appendReplayedTurns(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  loaded: LoadedAgySession,
  missing: readonly ReplayedTurn[]
): number {
  if (missing.length === 0) return 0;
  ensurePiSessionPersisted(ctx);
  if (loaded.title) {
    forwardAgySessionTitle(pi, ctx, loaded.title);
  }

  let appended = 0;
  const stamp = Date.now();
  for (let i = 0; i < missing.length; i += 1) {
    const turn = missing[i]!;
    const turnId = `agy-sync-${stamp}-${i}`;
    if (turn.prompt || (turn.imageCount ?? 0) > 0) {
      try {
        pi.appendEntry(PIPE_USER_ENTRY_TYPE, {
          text: turn.prompt,
          ...(turn.imageCount ? { imageCount: turn.imageCount } : {}),
        });
      } catch {
        // Transcript rendering is best-effort.
      }
    }

    if (turn.thought?.trim()) {
      try {
        pi.appendEntry(THINKING_ENTRY_TYPE, {
          segmentId: `${turnId}:th:0`,
          turnId,
          text: turn.thought,
          settled: true,
        });
      } catch {
        // Transcript rendering is best-effort.
      }
    }

    const visibleTools = turn.tools.filter((call) => !isLiveChecklistCall(call));
    for (const call of visibleTools) {
      const settled = isToolCallSettled(call);
      trackToolCall(call, settled, turnId);
      try {
        pi.appendEntry(TOOL_ENTRY_TYPE, { call, turnId });
      } catch {
        // Transcript rendering is best-effort.
      }
    }

    const turnEntry: PipeTurnEntry = {
      prompt: turn.prompt,
      text: turn.text,
      thought: turn.thought,
      tools: turn.tools.length > 0 ? turn.tools : undefined,
      model: loaded.model,
      tier: loaded.tier,
      sessionId: loaded.sessionId,
      context: turn.context,
      turnId,
      replayed: true,
    };
    try {
      pi.appendEntry(PIPE_ENTRY_TYPE, turnEntry);
      appended += 1;
    } catch {
      // Transcript rendering is best-effort.
    }
  }
  return appended;
}

/**
 * Pull missing turns from Antigravity into the active Pi transcript via ACP
 * `session/load`. Only the unseen tail is appended so Pi's existing turns keep
 * their measured telemetry and no history is duplicated.
 */
export async function syncPipeSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: { sessionId?: string; signal?: AbortSignal } = {}
): Promise<SyncPipeSessionResult> {
  if (state.running) return { status: "busy" };
  const targetSessionId = options.sessionId ?? pendingSessionResume();
  if (!targetSessionId) return { status: "no-session" };

  if (state.syncInFlight) {
    try {
      await state.syncInFlight;
    } catch {
      // Ignore prior error and re-evaluate cleanly.
    }
    if (options.signal?.aborted) return { status: "cancelled", sessionId: targetSessionId };
    if (state.running) return { status: "busy", sessionId: targetSessionId };
  }

  const run = (async (): Promise<SyncPipeSessionResult> => {
    // Release any idle live ACP process (keeping the binding) so `session/load`
    // observes Antigravity's latest persisted session state cleanly.
    releaseConversation();

    const loaded = await loadAgySession(targetSessionId, ctx.cwd, { signal: options.signal });
    if (loaded.status === "cancelled") {
      return { status: "cancelled", sessionId: targetSessionId };
    }
    if (loaded.status === "gone") {
      return { status: "gone", sessionId: targetSessionId, error: loaded.error };
    }
    if (loaded.status === "unavailable") {
      return { status: "unavailable", sessionId: targetSessionId, error: loaded.error };
    }

    // Abort applying entries if the Pi session changed, turned busy, or switched
    // to another Antigravity binding while `session/load` was in flight.
    if (!ctxIsLive(ctx) || state.running) {
      return { status: "cancelled", sessionId: targetSessionId };
    }
    const currentBound = pendingSessionResume();
    if (currentBound && currentBound !== targetSessionId) {
      return { status: "cancelled", sessionId: targetSessionId };
    }

    const session = loaded.session;
    if (session.title) {
      forwardAgySessionTitle(pi, ctx, session.title);
    }

    const localTurns = extractLocalSessionTurns(
      ctx.sessionManager.getBranch(),
      targetSessionId,
      PIPE_ENTRY_TYPE
    );
    const diff = diffReplayedTurns(localTurns, session.turns);

    const applySessionMetadata = () => {
      const tierId = session.tier?.id || session.tier?.name;
      if (tierId) setExternalProviderTier(AGY_PROVIDER_ID, tierId);
      if (session.context) updateExternalContext(AGY_PROVIDER_ID, session.context);
    };

    if (diff.kind === "diverged") {
      applySessionMetadata();
      if (ctx.hasUI) repaint();
      return {
        status: "diverged",
        sessionId: targetSessionId,
        matched: diff.matched,
        totalReplayed: diff.totalReplayed,
      };
    }

    if (diff.kind === "up-to-date") {
      applySessionMetadata();
      if (ctx.hasUI) repaint();
      return {
        status: "up-to-date",
        sessionId: targetSessionId,
        appended: 0,
        matched: diff.matched,
        totalReplayed: diff.totalReplayed,
      };
    }

    const appended = appendReplayedTurns(pi, ctx, session, diff.missing);
    rehydrateExternalStats(ctx);
    applySessionMetadata();
    if (ctx.hasUI) repaint();
    return {
      status: appended > 0 ? "synced" : "up-to-date",
      sessionId: targetSessionId,
      appended,
      matched: diff.matched,
      totalReplayed: diff.totalReplayed,
    };
  })();

  state.syncInFlight = run;
  try {
    return await run;
  } finally {
    if (state.syncInFlight === run) state.syncInFlight = undefined;
  }
}

/**
 * Sync or warn once when Antigravity's session moved past this transcript.
 *
 * Antigravity owns the conversation; the Pi transcript only renders what it
 * recorded. Drift runs detached in the TUI (never delaying a turn) and is
 * awaited in headless mode so sync/warning output is not lost on exit.
 */
async function checkStaleBinding(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (!state.armed || state.stalenessChecked) return;
  state.stalenessChecked = true;
  try {
    const check = reportStaleBinding(pi, ctx);
    if (ctx.hasUI) void check;
    else await check;
  } catch {
    // A diagnostic must never break the session.
  }
}

/**
 * Drift is reported only beyond a minute: Antigravity's clock and the local one
 * are different clocks, and a normal turn lands within ~12 s of its `updatedAt`
 * on `agy` 1.5.24 (measured). Turns run on the same session from elsewhere are
 * typically minutes or more apart, so this window separates them without firing
 * on ordinary skew.
 */
const STALE_TOLERANCE_MS = 60_000;

/** Duration in the compact style used elsewhere (`45s`, `12m`, `3h`). */
function formatSpan(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** Newest settled `antigravity-turn` on the active branch, in epoch ms. */
function newestTurn(ctx: ExtensionContext): number | undefined {
  const entries = ctx.sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "custom" || entry.customType !== PIPE_ENTRY_TYPE) continue;
    const at = Date.parse(entry.timestamp);
    if (!Number.isNaN(at)) return at;
  }
  return undefined;
}

/**
 * Compare the newest rendered turn against Antigravity's own `updatedAt` and
 * automatically backfill missing turns via ACP `session/load` when drift is
 * detected.
 *
 * The `session/list` response is stamped with the local clock as it arrives, so
 * clock skew cancels out and only the quiet time between Antigravity's last
 * activity and this transcript's last rendered turn is measured.
 */
async function reportStaleBinding(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const binding = activeBinding(ctx);
  if (!binding || !ownsBinding(ctx, binding)) return;

  const activity = await lastAgyActivity(binding.sessionId);
  if (!activity) return;
  if (!ctxIsLive(ctx) || state.running) return;
  if (activity.title && forwardAgySessionTitle(pi, ctx, activity.title) && ctx.hasUI) {
    repaint();
  }

  const lastTurnAt = newestTurn(ctx);
  if (lastTurnAt === undefined || !activity.updatedAt) return;

  const driftMs = activity.updatedAt.getTime() - lastTurnAt;
  if (driftMs <= STALE_TOLERANCE_MS) return;

  const syncResult = await syncPipeSession(pi, ctx, { sessionId: binding.sessionId });
  if (!ctxIsLive(ctx)) return;

  if (syncResult.status === "synced") {
    const count = syncResult.appended ?? 0;
    const message =
      `Synced ${count} ${count === 1 ? "turn" : "turns"} run outside Pi via ACP ` +
      "(per-turn tokens, cost, and timing are unavailable via ACP).";
    if (ctx.hasUI) ctx.ui.notify(`Antigravity: ${message}`, "info");
    else console.error(`[antigravity] ${message}`);
    return;
  }
  if (syncResult.status === "up-to-date" || syncResult.status === "cancelled" || syncResult.status === "busy") {
    return;
  }
  if (syncResult.status === "diverged") {
    const message =
      `Antigravity has activity after the last turn this Pi transcript rendered (${formatSpan(driftMs)} later), ` +
      "and its history diverged from this transcript. Nothing was duplicated; run `/antigravity resume` in a " +
      "fresh session to view the full Antigravity history.";
    if (ctx.hasUI) ctx.ui.notify(`Antigravity: ${message}`, "warning");
    else console.error(`[antigravity] ${message}`);
    return;
  }

  const message =
    `Antigravity has activity after the last turn this Pi transcript rendered (${formatSpan(driftMs)} later). ` +
    "Could not backfill missing turns via ACP; Antigravity remains authoritative and nothing is replayed to it.";
  if (ctx.hasUI) ctx.ui.notify(`Antigravity: ${message}`, "warning");
  else console.error(`[antigravity] ${message}`);
}

/** Push one settled turn into the footer's external telemetry store and return its estimated cost. */
function recordTurnTelemetry(
  modelId: string | undefined,
  usage: PromptUsage | undefined,
  context: ExternalContextUsage | undefined,
  durationMs: number | undefined,
  persistedCostUsd?: number,
  tier?: string,
  pricingContext?: { used: number; size: number }
): number | undefined {
  const costContext =
    pricingContext ??
    (context && typeof context.used === "number" ? { used: context.used, size: context.size } : undefined);
  const costUsd =
    typeof persistedCostUsd === "number" && Number.isFinite(persistedCostUsd) && persistedCostUsd >= 0
      ? persistedCostUsd
      : estimateTurnCost(modelId, usage, costContext);
  recordExternalTurn(AGY_PROVIDER_ID, {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    cachedReadTokens: usage?.cachedReadTokens,
    cachedWriteTokens: usage?.cachedWriteTokens,
    costUsd,
    elapsedMs: durationMs,
    tier,
    context,
  });
  return costUsd;
}

/** Rehydrate cumulative Antigravity footer telemetry from the active transcript branch. */
function rehydrateExternalStats(ctx: ExtensionContext): void {
  clearExternalTurnStats(AGY_PROVIDER_ID);
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== PIPE_ENTRY_TYPE) continue;
    const data = entry.data as Partial<PipeTurnEntry> | undefined;
    if (!data || data.error) continue;
    const tier = data.tier?.id || data.tier?.name;
    const clampedContext = clampAgyContextUsage(data.model, data.context);
    let context: ExternalContextUsage | undefined = clampedContext;
    if (data.compaction) {
      const postTokens = resolveAgyPostCompactionTokens(
        data.compaction.tokensAfter ?? clampedContext?.used,
        data.compaction.tokensBefore,
        data.usage
      );
      const size =
        clampedContext?.size ??
        getExternalTurnStats(AGY_PROVIDER_ID)?.context?.size ??
        (data.model ? getAgyContextWindow(data.model) : undefined);
      context = size && size > 0 ? { used: postTokens ?? null, size } : undefined;
    }
    if (data.replayed && !data.usage) {
      markExternalUnmeasuredTurns(AGY_PROVIDER_ID);
      if (tier) setExternalProviderTier(AGY_PROVIDER_ID, tier);
      if (context) updateExternalContext(AGY_PROVIDER_ID, context);
      continue;
    }
    recordTurnTelemetry(
      data.model,
      data.usage,
      context,
      data.durationMs,
      data.estimatedCostUsd,
      tier,
      clampedContext
    );
  }
}

const IDLE_EDITOR_FACTORY = Symbol.for("pi-enhanced:antigravity-idle-editor-factory");

function installIdlePipeEditorHooks(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (!ctx.hasUI || typeof ctx.ui.setEditorComponent !== "function") return;
  const previous = ctx.ui.getEditorComponent?.();
  if (previous && (previous as unknown as Record<symbol, unknown>)[IDLE_EDITOR_FACTORY]) return;

  const factory: NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>> = (
    tui,
    theme,
    keybindings
  ) => {
    const editor = previous
      ? previous(tui, theme, keybindings)
      : new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
    attachIdlePipeCompactHook(
      editor,
      () => state.armed || isAgyModel(ctx.model),
      (instructions) => {
        void runPipeCompact(pi, ctx, instructions);
      }
    );
    return editor;
  };
  (factory as unknown as Record<symbol, boolean>)[IDLE_EDITOR_FACTORY] = true;
  ctx.ui.setEditorComponent(factory);
}

function latestPipeContextTokens(ctx: ExtensionContext): number | undefined {
  const liveContext = getExternalTurnStats(AGY_PROVIDER_ID)?.context;
  if (liveContext !== undefined) {
    return typeof liveContext.used === "number" && liveContext.used > 0 ? liveContext.used : undefined;
  }
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type !== "custom" || entry.customType !== PIPE_ENTRY_TYPE) continue;
    const data = entry.data as Partial<PipeTurnEntry> | undefined;
    if (!data || data.error) continue;
    if (data.compaction) {
      return resolveAgyPostCompactionTokens(
        data.compaction.tokensAfter ?? data.context?.used,
        data.compaction.tokensBefore,
        data.usage
      );
    }
    if (typeof data.context?.used === "number" && data.context.used > 0) {
      return data.context.used;
    }
  }
  return undefined;
}

export function hasCompactableHistory(ctx: ExtensionContext): boolean {
  if (state.conversation || resumeTarget(ctx) || forkSource(ctx)) return true;
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  return branch.some((entry) => {
    if (entry.type !== "custom" || entry.customType !== PIPE_ENTRY_TYPE) return false;
    const data = entry.data as Partial<PipeTurnEntry> | undefined;
    return Boolean(data && !data.error);
  });
}

export interface RunPipeCompactOptions {
  quietSpinner?: boolean;
  silentStatus?: boolean;
  signal?: AbortSignal;
}

/**
 * Compact the active Antigravity ACP conversation by sending `/compact`
 * through `session/prompt` when the session has prior history.
 */
export async function runPipeCompact(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  instructions?: string,
  options: RunPipeCompactOptions = {}
): Promise<{ ok: boolean; cancelled?: boolean; message?: string; error?: string }> {
  if (!state.armed && !isAgyModel(ctx.model)) {
    const error = "Antigravity: select an Antigravity model in /model first.";
    if (!options.silentStatus) notifyWarning(ctx, error);
    return { ok: false, error };
  }
  if (state.running) {
    const error = "Antigravity is already running a turn. Wait for it to finish or cancel it first.";
    if (!options.silentStatus) notifyWarning(ctx, error);
    return { ok: false, error };
  }
  if (!hasCompactableHistory(ctx)) {
    const error = "Nothing to compact (no Antigravity conversation history yet).";
    if (!options.silentStatus) notifyWarning(ctx, error);
    return { ok: false, error };
  }

  const trimmedInstructions = instructions?.trim() || undefined;
  const prompt = trimmedInstructions ? `/compact ${trimmedInstructions}` : "/compact";
  const tokensBefore = latestPipeContextTokens(ctx);
  const outcome = await runPipeTurn(pi, ctx, prompt, {
    displayUserEntry: false,
    compaction: { tokensBefore, instructions: trimmedInstructions },
    spinnerMessage: "Compacting context...",
    showSpinner: !options.quietSpinner,
    signal: options.signal,
  });
  if (outcome.aborted) {
    return { ok: false, cancelled: true, error: "Compaction cancelled." };
  }
  if (outcome.error) {
    return { ok: false, error: outcome.error };
  }
  const tokensAfter = latestPipeContextTokens(ctx);
  const detail =
    typeof tokensBefore === "number" && typeof tokensAfter === "number"
      ? `Compacted (${tokensBefore.toLocaleString()} -> ${tokensAfter.toLocaleString()} tokens)`
      : typeof tokensAfter === "number"
        ? `Compacted (${tokensAfter.toLocaleString()} tokens remaining)`
        : typeof tokensBefore === "number"
          ? `Compacted from ${tokensBefore.toLocaleString()} tokens (context updates on next turn)`
          : "Compaction complete (context updates on next turn)";
  return { ok: true, message: detail };
}

let pipeSubscriptionsBound = false;
let pipeSessionInitialized = false;

function syncPipeModelState(model: Model<Api> | undefined): boolean {
  const armed = isAgyModel(model);
  const wasArmed = state.armed;
  state.armed = armed;
  if (armed && model?.id) {
    const existingContext = getExternalTurnStats(AGY_PROVIDER_ID)?.context;
    if (existingContext) {
      const nextSize = getAgyContextWindow(model.id);
      if (existingContext.size !== nextSize) {
        updateExternalContext(AGY_PROVIDER_ID, { used: existingContext.used, size: nextSize });
      }
    }
  }
  if (wasArmed && !armed) {
    // Leaving Antigravity models ends the live conversation but keeps the
    // binding, so returning to an Antigravity model resumes it rather than
    // silently discarding its history.
    releaseConversation();
  }
  return armed;
}

export function ensurePipeSubscriptions(): void {
  if (pipeSubscriptionsBound) return;
  pipeSubscriptionsBound = true;

  PlanModeManager.getInstance().onModeChange(() => {
    if (!state.armed || state.running || !state.conversation) return;
    void state.conversation.configure({ mode: desiredAgyMode() }).catch(() => {
      // Next turn's ensureConversation retries and surfaces any mode error.
    });
  });

  EnhancedSettingsStore.getInstance().onChange((settings, changedKey) => {
    if (changedKey && changedKey !== "antigravity.toolPermission") return;
    state.detection = undefined;
    if (!state.running && state.conversation && state.conversationToolPermission !== settings["antigravity.toolPermission"]) {
      // Release the idle ACP process while keeping the session binding so the
      // next turn seamlessly resumes with the new `--cli_dir_name` preset.
      releaseConversation();
    }
  });
}

export async function handlePipeModelSelect(
  pi: ExtensionAPI,
  event: { model?: Model<Api> },
  ctx: ExtensionContext
): Promise<void> {
  ensurePipeSubscriptions();
  const armed = syncPipeModelState(event.model);
  if (armed) {
    if (!pipeSessionInitialized) {
      pipeSessionInitialized = true;
      state.cwd = ctx.cwd;
      setUiContext(ctx.ui);
      if (ctx.hasUI) {
        clearStepsWidget(ctx);
        ensureTuiProbed(ctx);
        installIdlePipeEditorHooks(pi, ctx);
      }
      rehydrateExternalStats(ctx);
    }
    await checkStaleBinding(pi, ctx);
  }
}

export async function handlePipeSessionStart(
  pi: ExtensionAPI,
  event: { reason?: string },
  ctx: ExtensionContext
): Promise<void> {
  ensurePipeSubscriptions();
  pipeSessionInitialized = true;
  state.cwd = ctx.cwd;
  state.detection = undefined;
  emittedToolCalls = new Set<string>();
  settledToolCalls = new Set<string>();
  setUiContext(ctx.ui);
  if (ctx.hasUI) {
    clearStepsWidget(ctx);
    ensureTuiProbed(ctx);
    installIdlePipeEditorHooks(pi, ctx);
  }
  clearPipeQueues(ctx);
  rehydrateExternalStats(ctx);
  // `/resume`, `/fork`, and `/reload` render transcript entries *before*
  // `session_start` fires, so only clear on fresh startup/new (outgoing
  // sessions already cleared in `session_shutdown`).
  if (event.reason === "startup" || event.reason === "new") {
    clearToolComponents();
    clearStreamBlocks();
    resetThinking();
  }
  releaseConversation();
  // Resuming an Antigravity session is automatic: the binding lives in the
  // transcript, so `pi -r`/`--continue`/`--session` continue where they left
  // off. A binding inherited through a fork is forked via `session/fork` on
  // the first turn so the fork keeps the parent's history on its own id.
  state.pendingResume = undefined;
  state.stalenessChecked = false;
  const bound = activeBinding(ctx);
  const owned = ownsBinding(ctx, bound);
  state.sessionBinding = owned ? bound : undefined;
  state.pendingForkFrom = !owned && bound ? bound.sessionId : undefined;
  await restorePipeSessionSelection(pi, ctx, event.reason);
  if (syncPipeModelState(ctx.model)) {
    if (ctx.hasUI) repaint();
    await checkStaleBinding(pi, ctx);
  }
}

export function handlePipeSessionTree(ctx: ExtensionContext): void {
  rehydrateExternalStats(ctx);
  clearToolComponents();
  clearStreamBlocks();
  resetThinking();
  clearStepsWidget(ctx);
  if (ctx.hasUI) repaint();
}

export async function handlePipeSessionShutdown(): Promise<void> {
  // Pi invalidates the extension ctx right after this handler returns
  // (`session_shutdown` → `dispose()` → `invalidate()`), and every access
  // to it then throws. A pipe turn can still be running (for example a
  // long `run_command` or an open elicitation), so stop it and tear down
  // the border spinner *now*: its animation timer reads the editor border
  // color (and through it `ctx.thinkingLevel`) on every frame, and a frame
  // after invalidation would crash Pi with an uncaught exception.
  state.controller?.abort();
  disposeInstalledSpinner();
  releaseConversation();
  pipeSessionInitialized = false;
  state.sessionBinding = undefined;
  state.pendingResume = undefined;
  state.pendingForkFrom = undefined;
  state.stalenessChecked = false;
  state.syncInFlight = undefined;
  state.armed = false;
  state.running = false;
  clearPipeQueues();
  emittedToolCalls = new Set<string>();
  settledToolCalls = new Set<string>();
  setUiContext(undefined);
  clearToolComponents();
  clearStreamBlocks();
  resetThinking();
  clearExternalTurnStats(AGY_PROVIDER_ID);
}

export async function handlePipeInput(
  pi: ExtensionAPI,
  event: { text: string; images?: ReadonlyArray<ImageContent> },
  ctx: ExtensionContext
): Promise<{ action: "continue" | "handled" }> {
  if (!state.armed) return { action: "continue" };
  const images = (event.images ?? []).filter(
    (image): image is ImageContent => Boolean(image?.data && image?.mimeType)
  );
  const text = event.text.trim();
  if (!text && images.length === 0) return { action: "continue" };

  const compact = images.length === 0 ? parseCompactCommand(text) : undefined;
  if (compact) {
    await runPipeCompact(pi, ctx, compact.instructions);
    return { action: "handled" };
  }

  await runPipeWithPlanLoop(pi, ctx, text, { images });
  return { action: "handled" };
}

/** Wire pipe-mode handlers. Call once at extension load. */
export function registerPipeMode(pi: ExtensionAPI): void {
  ensurePipeSubscriptions();
  registerExternalCompactor(AGY_PROVIDER_ID, async (rawCtx) => {
    const ctx = rawCtx as ExtensionContext;
    return await runPipeCompact(pi, ctx, undefined, {
      quietSpinner: true,
      silentStatus: true,
    });
  });

  pi.on("model_select", async (event, ctx) => {
    await handlePipeModelSelect(pi, event, ctx);
  });

  pi.on("session_start", async (event, ctx) => {
    await handlePipeSessionStart(pi, event, ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    handlePipeSessionTree(ctx);
  });

  pi.on("session_shutdown", async () => {
    await handlePipeSessionShutdown();
  });

  pi.on("input", async (event, ctx) => {
    return await handlePipeInput(pi, event, ctx);
  });
}

async function runPipeWithPlanLoop(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  options: RunPipeTurnOptions = {}
): Promise<void> {
  if (rejectIfPipeBusy(ctx)) return;

  // Consume the turn (including `/plan <prompt>`, `/implement <prompt>`, and
  // `.` continuation): Pi's agent loop must not start, or Antigravity would be
  // serving tokens to Pi's loop (§6(b)). Await it inside the handler — a
  // detached promise outlives the run and its extension ctx goes stale.
  let nextPrompt: string | undefined = prompt;
  let nextOptions: RunPipeTurnOptions = options;
  while (nextPrompt !== undefined && state.armed) {
    const outcome = await runPipeTurn(pi, ctx, nextPrompt, nextOptions);
    nextPrompt = undefined;
    nextOptions = {};
    if (outcome.error === "busy") {
      rejectIfPipeBusy(ctx);
      break;
    }
    if (outcome.aborted) {
      restorePipeQueuesToEditor(ctx, { silentIfEmpty: true });
      break;
    }
    if (outcome.error) {
      if (hasPendingPipeMessages()) {
        restorePipeQueuesToEditor(ctx, { silentIfEmpty: true });
      }
      break;
    }
    if (hasQueuedPipeFollowUps()) {
      if (!state.armed) {
        handoffFollowUpsToHost(pi, ctx);
        break;
      }
      const followUp = shiftPipeFollowUp(ctx);
      if (followUp !== undefined) {
        const compact = parseCompactCommand(followUp);
        if (compact) {
          const compactResult = await runPipeCompact(pi, ctx, compact.instructions);
          if (!compactResult.ok && hasPendingPipeMessages()) {
            restorePipeQueuesToEditor(ctx, { silentIfEmpty: true });
          }
          if (!compactResult.ok) break;
          continue;
        }
        if (followUp.trim() === "." && EnhancedSettingsStore.getInstance().get("continue.dotShortcut")) {
          nextPrompt = MANUAL_CONTINUE_PROMPT;
          nextOptions = { displayUserEntry: false };
        } else {
          nextPrompt = followUp;
        }
        continue;
      }
    }
    if (!ctx.hasUI || !outcome.text) break;
    const decision = await promptPlanApproval(outcome.text, ctx);
    if (decision?.action === "execute") {
      PlanModeManager.getInstance().disable(ctx, true);
      nextPrompt = "Execute the approved implementation plan. Start with step 1.";
    } else if (decision?.action === "refine") {
      nextPrompt = decision.feedback;
    }
  }
  if (!state.armed && hasQueuedPipeFollowUps()) {
    handoffFollowUpsToHost(pi, ctx);
  }
}

function handoffFollowUpsToHost(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const queued = drainAllPipeFollowUps(ctx);
  if (queued.length === 0) return;
  queueMicrotask(() => {
    for (let i = 0; i < queued.length; i += 1) {
      pi.sendUserMessage(queued[i]!, {
        expandPromptTemplates: true,
        ...(i > 0 ? { deliverAs: "followUp" as const } : {}),
      });
    }
  });
}

/**
 * Run an invisible continuation turn (`.` shortcut) through Antigravity pipe
 * mode without creating a user prompt bubble or hitting Pi's own model loop.
 */
export async function runPipeContinuation(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string
): Promise<void> {
  if (!state.armed) return;
  await runPipeWithPlanLoop(pi, ctx, prompt, { displayUserEntry: false });
}

export const PIPE_PROVIDER_ID = AGY_PROVIDER_ID;
