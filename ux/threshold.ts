import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGY_PROVIDER_ID as AGY_USAGE_PROVIDER_ID } from "../tools/antigravity/catalog.ts";
import { COMPACTION_THRESHOLD_DEFAULT_VALUE } from "./settings/types.ts";
import { EnhancedSettingsStore } from "./settings/store.ts";
import {
  PI_DEFAULT_RESERVE_TOKENS,
  clearNativeReserveTokens,
  isCompactionThresholdPercent,
  syncNativeReserveTokens,
  thresholdTokensForPercent,
  defaultCompactionThresholdPercent,
} from "./settings/compaction.ts";
import type { CompactionThreshold } from "./settings/types.ts";

/**
 * Applies the pi-enhanced compaction percent to Pi.
 *
 * A stored `"default"` selects Pi's native compaction limit: no native
 * override is written and no in-session guard is registered, so Pi's own
 * threshold (per-model override → ordinary `reserveTokens` → built-in
 * 16384) is authoritative. Manual `/compact` and overflow recovery always
 * pass through untouched in every mode.
 *
 * Otherwise, Pi's auto-compaction fires when `tokens > window - reserveTokens`
 * (SettingsManager, in-memory for the whole session). An extension cannot
 * mutate that in-memory value, so in-session enforcement here:
 *  - writes `reserveTokens` into Pi's native settings.json (next session),
 *  - cancels Pi's native *threshold* compaction when we are still below our
 *    percent (`session_before_compact` → `cancel`), and
 *  - triggers `ctx.compact()` from `agent_settled` when we have crossed our
 *    percent but Pi's native reserve has not fired yet.
 *
 * When the percent already equals Pi's native behavior the guard is inert.
 */
export function getCompactionThreshold(): CompactionThreshold {
  return EnhancedSettingsStore.getInstance().get("compaction.thresholdPercent");
}

export function getCompactionThresholdPercent(): CompactionThreshold {
  return getCompactionThreshold();
}

/** Window-aware check used by both the guard and /context display. */
export function shouldCompactAtPercent(
  percent: number,
  tokens: number,
  contextWindow: number
): boolean {
  if (!(contextWindow > 0) || tokens <= 0) return false;
  return tokens > thresholdTokensForPercent(percent, contextWindow);
}

/**
 * Converges the native file for one window. Fire-and-forget from settings UI
 * paths; awaited (best-effort) on session start / model switch.
 */
export async function syncCompactionThresholdForWindow(
  threshold: CompactionThreshold,
  contextWindow: number,
  agentDir?: string
): Promise<void> {
  if (!(contextWindow > 0)) return;
  if (threshold === COMPACTION_THRESHOLD_DEFAULT_VALUE) {
    await clearNativeReserveTokens({ agentDir }).catch(() => {
      // Best effort: the in-session guard simply stays out of the way.
    });
    return;
  }
  if (!isCompactionThresholdPercent(threshold)) return;
  await syncNativeReserveTokens(threshold, contextWindow, { agentDir }).catch(() => {
    // Next session will retry; in-session guard already enforces the percent.
  });
}

function isExternalCompactionModel(model: Model<any> | undefined): boolean {
  return model?.provider === AGY_USAGE_PROVIDER_ID;
}

function activeWindow(ctx: ExtensionContext): number | undefined {
  const windowFromModel =
    typeof ctx.model?.contextWindow === "number" && ctx.model.contextWindow > 0
      ? ctx.model.contextWindow
      : undefined;
  if (windowFromModel) return windowFromModel;
  const usage = ctx.getContextUsage?.();
  return usage && typeof usage.contextWindow === "number" && usage.contextWindow > 0
    ? usage.contextWindow
    : undefined;
}

function currentTokens(ctx: ExtensionContext): number | undefined {
  // Case 3 in Pi uses last-assistant usage; ctx.getContextUsage() is a
  // trailing-estimate that goes null right after compaction. Treat null as
  // unknown (do not compact) — matches Pi's stale pre-compaction guard.
  const usage = ctx.getContextUsage?.();
  if (usage && typeof usage.tokens === "number" && usage.tokens > 0) return usage.tokens;
  return undefined;
}

/** Native Pi reserve for the current model, as seen by Pi itself. */
function nativeReserveFor(pi: ExtensionAPI, model: Model<any> | undefined): number | undefined {
  try {
    const settings = pi.getSettings() as {
      compaction?: { reserveTokens?: number; modelOverrides?: Record<string, { reserveTokens?: number }> };
    };
    const compaction = settings?.compaction;
    if (!compaction) return undefined;
    const modelKey = model ? `${model.provider}/${model.id}` : undefined;
    const override = modelKey ? compaction.modelOverrides?.[modelKey]?.reserveTokens : undefined;
    const value = override ?? compaction.reserveTokens;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Registers the in-session enforcement hooks. Call from the UX entry point
 * next to the settings command so the guard lives for the full session.
 */
export function registerCompactionThreshold(pi: ExtensionAPI): () => void {
  const dispose: Array<() => void> = [];
  // pi.on() is overloaded by event name; a generic helper loses that
  // inference, so register each hook explicitly (as the other modules do)
  // and make `default` inert by reading the stored value per event.
  dispose.push(
    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
      if (isExternalCompactionModel(ctx.model)) return;
      const threshold = getCompactionThreshold();
      if (threshold === COMPACTION_THRESHOLD_DEFAULT_VALUE) {
        await clearNativeReserveTokens({ agentDir: getAgentDir() }).catch(() => {});
        return;
      }
      const window = activeWindow(ctx);
      if (!window) return;
      await syncCompactionThresholdForWindow(threshold, window, getAgentDir());
    })
  );

  dispose.push(
    pi.on("model_select", async (event) => {
      if (isExternalCompactionModel(event.model)) return;
      const threshold = getCompactionThreshold();
      if (threshold === COMPACTION_THRESHOLD_DEFAULT_VALUE) {
        await clearNativeReserveTokens({ agentDir: getAgentDir() }).catch(() => {});
        return;
      }
      const window = event.model?.contextWindow;
      if (window && window > 0) {
        await syncCompactionThresholdForWindow(threshold, window, getAgentDir());
      }
    })
  );

  // Defer Pi's native threshold compaction until we are at our percent.
  // Overflow and manual compaction are never deferred.
  dispose.push(
    pi.on("session_before_compact", async (event, ctx) => {
      if (isExternalCompactionModel(ctx.model)) return undefined;
      if (event.reason !== "threshold") return undefined;
      const threshold = getCompactionThreshold();
      if (threshold === COMPACTION_THRESHOLD_DEFAULT_VALUE) return undefined;
      const window = activeWindow(ctx);
      if (!window) return undefined;
      // Pi fixed the cut at its own preparation; a cancel simply skips this
      // round. If we are at/above our percent, let Pi proceed (it is correct).
      // Otherwise we are below our percent and Pi fired early → cancel.
      const thresholdTokens = thresholdTokensForPercent(threshold, window);
      const nativeReserve = nativeReserveFor(pi, ctx.model) ?? PI_DEFAULT_RESERVE_TOKENS;
      const nativeThreshold = Math.max(0, window - nativeReserve);
      // Only defer when native would fire strictly before our percent.
      if (nativeThreshold >= thresholdTokens) return undefined;
      const tokens = event.preparation?.tokensBefore ?? currentTokens(ctx);
      if (typeof tokens !== "number") return undefined;
      if (tokens <= thresholdTokens) {
        return { cancel: true };
      }
      return undefined;
    })
  );

  // Fire early when our percent is below Pi's native threshold and the
  // settled run crossed it without Pi compacting.
  dispose.push(
    pi.on("agent_settled", async (_event, ctx) => {
      try {
        if (isExternalCompactionModel(ctx.model)) return;
        const threshold = getCompactionThreshold();
        if (threshold === COMPACTION_THRESHOLD_DEFAULT_VALUE) return;
        const window = activeWindow(ctx);
        const tokens = currentTokens(ctx);
        if (!window || tokens === undefined) return;
        if (!shouldCompactAtPercent(threshold, tokens, window)) return;
        const nativeReserve = nativeReserveFor(pi, ctx.model) ?? PI_DEFAULT_RESERVE_TOKENS;
        const nativeThreshold = Math.max(0, window - nativeReserve);
        // Pi will handle it itself when native ≤ our threshold.
        if (nativeThreshold <= thresholdTokensForPercent(threshold, window)) return;
        // ExtensionContext.compact() exists in all modes; guard anyway so a
        // settled-run check can never break the agent loop.
        void ctx.compact?.();
      } catch {
        // A settled-run check must never break the agent loop.
      }
    })
  );

  return () => {
    for (const fn of dispose) {
      try { fn(); } catch { /* already disposed */ }
    }
  };
}

/** Percent implied by Pi's current native reserve for a window (if derivable). */
export function derivePercentFromNative(reserveTokens: number, contextWindow: number): number | undefined {
  return defaultCompactionThresholdPercent(contextWindow, reserveTokens);
}
