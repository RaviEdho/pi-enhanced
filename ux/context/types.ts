/**
 * Context breakdown and analysis type definitions for the /context command.
 */

export type ContextCategory = "system" | "user" | "assistant" | "tool_result" | "compaction";

export interface ContextItem {
  id: string;
  category: ContextCategory;
  label: string;
  preview: string;
  tokens: number;
  percentage: number;
  subType?: string; // e.g. tool name ("bash", "read", "grep")
  isError?: boolean;
}

export interface CategoryBreakdown {
  category: ContextCategory;
  label: string;
  tokens: number;
  percentage: number;
  count: number;
  toolCounts?: Record<string, number>;
  toolTokens?: Record<string, number>;
  subTokens?: {
    thinkingTokens?: number;
    textTokens?: number;
    toolCallTokens?: number;
  };
}

export interface LastTurnMetrics {
  promptTokens: number;
  cachedTokens: number;
  cacheHitRate: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  stopReason?: string;
  model?: string;
}

export interface CompactionInfo {
  compacted: boolean;
  compactionCount: number;
  tokensBefore?: number;
  summaryTokens?: number;
}

export interface GridCategory {
  id: "systemPrompt" | "toolOutputs" | "messages" | "compaction";
  label: string;
  tokens: number;
  color: string;
  fallbackAnsi: string;
  glyph: string;
}

export interface CellSpec {
  glyph: string;
  color: string;
  fallbackAnsi: string;
}

export interface ExternalContextSummary {
  /** Harness managing this context, e.g. "Antigravity ACP". */
  source: string;
  /** Completed external turns on the active branch. */
  turns: number;
  /** Total external tool calls executed on the active branch. */
  toolCalls: number;
  /** Counts per tool name on the active branch. */
  toolCounts: Record<string, number>;
  /** Provider-reported plan/tier identifier, when known. */
  tier?: string;
  /** Number of native Pi messages also present on this branch, if mixed. */
  piMessageCount?: number;
}

export interface ContextAnalysis {
  modelId: string;
  provider: string;
  contextWindow: number;
  totalTokens: number;
  /** True when post-compaction token count is not reported until the next turn. */
  usageUnknown?: boolean;
  percentUsed: number;
  remainingTokens: number;
  /** Stored compaction mode: a percent (30–95) or "default" for Pi's native limit. */
  thresholdMode: number | "default";
  /** Effective percent for display: the stored percent, or Pi's native percent in "default" mode. */
  thresholdPercent: number;
  reserveTokens: number;
  compactionThresholdTokens: number;
  tokensUntilCompaction: number;
  freeTokens: number;
  autoCompactBufferTokens: number;
  categories: CategoryBreakdown[];
  topConsumers: ContextItem[];
  allConsumers: ContextItem[];
  messageCount: number;
  lastTurn?: LastTurnMetrics;
  compaction: CompactionInfo;
  /** Present when an external agent loop (e.g. Antigravity pipe mode) owns the context. */
  external?: ExternalContextSummary;
  analyzedAt: number;
}
