/**
 * Session-scoped telemetry for agent loops that Pi does not run itself.
 *
 * Pipe-style integrations (currently Antigravity over ACP) execute turns in an
 * external process, so Pi's own session stats stay empty: no assistant messages
 * are recorded, no usage entries are appended. This registry lets such an
 * integration report its totals, and lets the footer display them without
 * importing from `tools/`.
 *
 * Data is in-memory and session-scoped. It is reconstructed from the active
 * branch's persisted `antigravity-turn` entries on resume or tree navigation.
 */

export const EXTERNAL_TURN_SETTLED = "pi-enhanced:external-turn-settled";
export const EXTERNAL_AUTH_CHANGED = "pi-enhanced:external-auth-changed";

export interface ExternalContextUsage {
  used: number | null;
  size: number;
}

/** Cumulative telemetry for one provider's external agent loop. */
export interface ExternalTurnStats {
  /** Number of completed turns in this session. */
  turns: number;
  /** Total prompt tokens across all turns. */
  inputTokens: number;
  /** Total output tokens across all turns, including reasoning. */
  outputTokens: number;
  /** Total cached-read tokens across all turns. */
  cachedReadTokens: number;
  /** Total cached-write tokens across all turns. */
  cachedWriteTokens: number;
  /** Cumulative estimated USD cost across all turns. */
  costUsd: number;
  /** Cache hit percentage from the most recent turn with prompt tokens. */
  latestCacheHitRate?: number;
  /** Total wall-clock time spent in external turns. */
  elapsedMs: number;
  /** Provider-reported plan/tier identifier when known (e.g. `free-tier`). */
  tier?: string;
  /** Context consumption reported by the most recent turn. */
  context?: ExternalContextUsage;
  /** True when the session includes replayed turns whose per-turn usage ACP does not expose. */
  hasUnmeasuredTurns?: boolean;
}

export interface TotalExternalTurnStats {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  costUsd: number;
  latestCacheHitRate?: number;
  hasUnmeasuredTurns?: boolean;
}

export interface ExternalCompactionResult {
  ok: boolean;
  message?: string;
  error?: string;
}

export type ExternalCompactor = (ctx: unknown) => Promise<ExternalCompactionResult>;

const store = new Map<string, ExternalTurnStats>();
const compactors = new Map<string, ExternalCompactor>();

function emptyStats(): ExternalTurnStats {
  return {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    costUsd: 0,
    elapsedMs: 0,
  };
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Add one completed turn to a provider's running totals. */
export function recordExternalTurn(
  provider: string,
  turn: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    costUsd?: number;
    elapsedMs?: number;
    tier?: string;
    context?: ExternalContextUsage;
  }
): void {
  if (!provider) return;
  const current = store.get(provider) ?? emptyStats();
  const input = nonNegative(turn.inputTokens);
  const output = nonNegative(turn.outputTokens);
  const cacheRead = nonNegative(turn.cachedReadTokens);
  const cacheWrite = nonNegative(turn.cachedWriteTokens);
  current.turns += 1;
  current.inputTokens += input;
  current.outputTokens += output;
  current.cachedReadTokens += cacheRead;
  current.cachedWriteTokens += cacheWrite;
  current.costUsd += nonNegative(turn.costUsd);
  current.elapsedMs += nonNegative(turn.elapsedMs);
  if (turn.tier?.trim()) current.tier = turn.tier.trim();
  const promptTokens = input + cacheRead + cacheWrite;
  current.latestCacheHitRate = promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
  // Context is a gauge, not a counter: keep the most recent reading.
  if (turn.context && turn.context.size > 0) current.context = turn.context;
  // Re-insert so the most recently updated provider stays last in map order.
  store.delete(provider);
  store.set(provider, current);
}

/** Record the provider-reported plan/tier identifier for this session. */
export function setExternalProviderTier(provider: string, tier: string | undefined): void {
  const trimmed = tier?.trim();
  if (!provider || !trimmed) return;
  const current = store.get(provider) ?? emptyStats();
  current.tier = trimmed;
  store.set(provider, current);
}

/** Return the provider-reported plan/tier identifier for this session, if known. */
export function getExternalProviderTier(provider: string | undefined): string | undefined {
  return provider ? store.get(provider)?.tier : undefined;
}

/** Clear the cached provider-reported plan/tier identifier (e.g. on logout or account switch). */
export function clearExternalProviderTier(provider: string | undefined): void {
  if (!provider) return;
  const current = store.get(provider);
  if (current) {
    current.tier = undefined;
  }
}

/** Update only the live context gauge for an in-flight turn without counting a completed turn yet. */
export function updateExternalContext(provider: string, context: ExternalContextUsage | undefined): void {
  if (!provider || !context || context.size <= 0) return;
  const current = store.get(provider) ?? emptyStats();
  current.context = context;
  store.set(provider, current);
}

/** Mark that this session includes turns synced via ACP replay without per-turn usage metrics. */
export function markExternalUnmeasuredTurns(provider: string): void {
  if (!provider) return;
  const current = store.get(provider) ?? emptyStats();
  current.hasUnmeasuredTurns = true;
  store.set(provider, current);
}

/** Current totals for a provider, if it has run at least one turn or reported live context. */
export function getExternalTurnStats(provider: string | undefined): ExternalTurnStats | undefined {
  if (!provider) return undefined;
  const stats = store.get(provider);
  return stats && (stats.turns > 0 || stats.context !== undefined || stats.hasUnmeasuredTurns)
    ? stats
    : undefined;
}

/** Cumulative external token and estimated cost totals across all recorded providers in this session. */
export function getTotalExternalTurnStats(): TotalExternalTurnStats | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let costUsd = 0;
  let latestCacheHitRate: number | undefined;
  let hasTurns = false;
  let hasUnmeasuredTurns = false;
  for (const stats of store.values()) {
    if (stats.hasUnmeasuredTurns) hasUnmeasuredTurns = true;
    if (stats.turns <= 0) continue;
    hasTurns = true;
    inputTokens += stats.inputTokens;
    outputTokens += stats.outputTokens;
    cachedReadTokens += stats.cachedReadTokens;
    cachedWriteTokens += stats.cachedWriteTokens;
    costUsd += stats.costUsd;
    latestCacheHitRate = stats.latestCacheHitRate;
  }
  return hasTurns || hasUnmeasuredTurns
    ? {
        inputTokens,
        outputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        costUsd,
        latestCacheHitRate,
        ...(hasUnmeasuredTurns ? { hasUnmeasuredTurns: true } : {}),
      }
    : undefined;
}

/** Drop totals for one provider, or all providers when omitted. */
export function clearExternalTurnStats(provider?: string): void {
  if (provider) store.delete(provider);
  else store.clear();
}

/** Register a compaction handler for an external agent loop provider. */
export function registerExternalCompactor(provider: string, compactor: ExternalCompactor): void {
  if (!provider) return;
  compactors.set(provider, compactor);
}

/** Whether an external provider supports compaction from Pi's UI. */
export function hasExternalCompactor(provider: string | undefined): boolean {
  return Boolean(provider && compactors.has(provider));
}

/** Run the registered compactor for an external provider. */
export async function compactExternalContext(
  provider: string | undefined,
  ctx: unknown
): Promise<ExternalCompactionResult> {
  if (!provider) {
    return { ok: false, error: "No active provider." };
  }
  const compactor = compactors.get(provider);
  if (!compactor) {
    return { ok: false, error: "Compaction is managed externally." };
  }
  return await compactor(ctx);
}
