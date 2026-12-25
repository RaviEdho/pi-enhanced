import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const AGY_SESSION_ENTRY_TYPE = "antigravity-session";
const AGY_TURN_ENTRY_TYPE = "antigravity-turn";

export interface PipeSharedState {
  armed: boolean;
  running: boolean;
  conversationEffort?: string;
  hasSessionBinding: boolean;
  hasPendingResume: boolean;
  hasPendingForkFrom: boolean;
}

export const pipeSharedState: PipeSharedState = {
  armed: false,
  running: false,
  conversationEffort: undefined,
  hasSessionBinding: false,
  hasPendingResume: false,
  hasPendingForkFrom: false,
};

export function isPipeArmed(): boolean {
  return pipeSharedState.armed;
}

export function isPipeRunning(): boolean {
  return pipeSharedState.running;
}

/**
 * If Antigravity pipe mode is currently executing a turn, warn the user and
 * return `true` so callers do not start a concurrent turn.
 */
export function rejectIfPipeBusy(ctx: ExtensionContext): boolean {
  if (!pipeSharedState.running) return false;
  const message = "Antigravity is already running a turn. Wait for it to finish or cancel it first.";
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else console.warn(message);
  return true;
}

/**
 * The thinking level the currently running turn was configured with, clamped to
 * what the model offers. Only defined while a turn is actively running.
 */
export function currentPipeEffort(): string | undefined {
  return pipeSharedState.running ? pipeSharedState.conversationEffort : undefined;
}

function hasActiveSessionBindingEntry(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== AGY_SESSION_ENTRY_TYPE) continue;
    const data = entry.data as { sessionId?: unknown; cleared?: unknown } | undefined;
    if (!data || data.cleared === true) return false;
    return typeof data.sessionId === "string" && data.sessionId.trim().length > 0;
  }
  return false;
}

/** Whether the active transcript branch has prior Antigravity activity to continue from. */
export function hasPriorPipeTurn(ctx: ExtensionContext): boolean {
  if (
    pipeSharedState.hasSessionBinding ||
    pipeSharedState.hasPendingResume ||
    pipeSharedState.hasPendingForkFrom ||
    hasActiveSessionBindingEntry(ctx)
  ) {
    return true;
  }
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  return branch.some(
    (entry) => entry.type === "custom" && entry.customType === AGY_TURN_ENTRY_TYPE
  );
}

/** Whether the active transcript branch contains any Antigravity session or turn entries. */
export function hasAntigravityTranscriptActivity(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  return branch.some(
    (entry) =>
      entry.type === "custom" &&
      (entry.customType === AGY_SESSION_ENTRY_TYPE || entry.customType === AGY_TURN_ENTRY_TYPE)
  );
}
