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

export interface ExternalContextUsage {
  used: number;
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
  /** Total wall-clock time spent in external turns. */
  elapsedMs: number;
  /** Context consumption reported by the most recent turn. */
  context?: ExternalContextUsage;
}

const store = new Map<string, ExternalTurnStats>();

/** Add one completed turn to a provider's running totals. */
export function recordExternalTurn(
  provider: string,
  turn: {
    inputTokens?: number;
    outputTokens?: number;
    elapsedMs?: number;
    context?: ExternalContextUsage;
  }
): void {
  if (!provider) return;
  const current = store.get(provider) ?? {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
  };
  current.turns += 1;
  current.inputTokens += Math.max(0, turn.inputTokens ?? 0);
  current.outputTokens += Math.max(0, turn.outputTokens ?? 0);
  current.elapsedMs += Math.max(0, turn.elapsedMs ?? 0);
  // Context is a gauge, not a counter: keep the most recent reading.
  if (turn.context && turn.context.size > 0) current.context = turn.context;
  store.set(provider, current);
}

/** Update only the live context gauge for an in-flight turn without counting a completed turn yet. */
export function updateExternalContext(provider: string, context: ExternalContextUsage | undefined): void {
  if (!provider || !context || context.size <= 0) return;
  const current = store.get(provider) ?? {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
  };
  current.context = context;
  store.set(provider, current);
}

/** Current totals for a provider, if it has run at least one turn or reported live context. */
export function getExternalTurnStats(provider: string | undefined): ExternalTurnStats | undefined {
  if (!provider) return undefined;
  const stats = store.get(provider);
  return stats && (stats.turns > 0 || stats.context !== undefined) ? stats : undefined;
}

/** Cumulative external token totals across all recorded providers in this session. */
export function getTotalExternalTurnStats(): { inputTokens: number; outputTokens: number } | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let hasTurns = false;
  for (const stats of store.values()) {
    if (stats.turns <= 0) continue;
    hasTurns = true;
    inputTokens += stats.inputTokens;
    outputTokens += stats.outputTokens;
  }
  return hasTurns ? { inputTokens, outputTokens } : undefined;
}

/** Drop totals for one provider, or all providers when omitted. */
export function clearExternalTurnStats(provider?: string): void {
  if (provider) store.delete(provider);
  else store.clear();
}
