import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { EnhancedSettingsStore } from "../settings/store.ts";
import {
  PI_DEFAULT_RESERVE_TOKENS,
  isCompactionThresholdPercent,
  reserveTokensForThresholdPercent,
  thresholdTokensForPercent,
} from "../settings/compaction.ts";
import {
  COMPACTION_THRESHOLD_DEFAULT_PERCENT,
  COMPACTION_THRESHOLD_DEFAULT_VALUE,
  SETTING_DEFINITIONS,
} from "../settings/types.ts";
import type { CompactionThreshold } from "../settings/types.ts";
import {
  AGY_PROVIDER_ID as AGY_USAGE_PROVIDER_ID,
  resolveAgyPostCompactionTokens,
} from "../../tools/antigravity/catalog.ts";
import { getExternalTurnStats } from "../usage/external-stats.ts";
import type {
  CategoryBreakdown,
  CompactionInfo,
  ContextAnalysis,
  ContextItem,
  LastTurnMetrics,
} from "./types.ts";

const DEFAULT_CONTEXT_WINDOW = 200000;

/**
 * Stored compaction mode. `"default"` defers to Pi's native limit; a
 * percent overrides it. Invalid/missing values fall back to the numeric
 * default so display never fails.
 */
function activeCompactionThreshold(): CompactionThreshold {
  try {
    const value = EnhancedSettingsStore.getInstance().getAll()["compaction.thresholdPercent"];
    if (isCompactionThresholdPercent(value)) return value;
    if (value === COMPACTION_THRESHOLD_DEFAULT_VALUE) return COMPACTION_THRESHOLD_DEFAULT_VALUE;
  } catch {
    // Display must never fail; fall through to Pi's native default.
  }
  const def = SETTING_DEFINITIONS["compaction.thresholdPercent"].defaultValue;
  if (isCompactionThresholdPercent(def)) return def;
  if (def === COMPACTION_THRESHOLD_DEFAULT_VALUE) return COMPACTION_THRESHOLD_DEFAULT_VALUE;
  return COMPACTION_THRESHOLD_DEFAULT_PERCENT;
}

/**
 * Pi's own reserve for the active model, read from the native settings the
 * `/context` command context exposes. Mirrors `nativeReserveFor` in
 * `../threshold.js`: per-model override → ordinary `reserveTokens` →
 * Pi's built-in 16384. Only used when the setting is `"default"`.
 */
function nativeReserveForContext(ctx: ExtensionContext): number | undefined {
  const getSettings = (ctx as unknown as { getSettings?: unknown }).getSettings;
  if (typeof getSettings !== "function") return undefined;
  try {
    const settings = (getSettings as () => unknown).call(ctx) as {
      compaction?: {
        reserveTokens?: number;
        modelOverrides?: Record<string, { reserveTokens?: number }>;
      };
    } | null | undefined;
    const compaction = settings?.compaction;
    if (!compaction) return undefined;
    const model = ctx.model;
    const modelKey = model ? `${model.provider}/${model.id}` : undefined;
    const override = modelKey ? compaction.modelOverrides?.[modelKey]?.reserveTokens : undefined;
    const value = override ?? compaction.reserveTokens;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts a concise single-line preview string from arbitrary message content.
 */
function extractPreview(content: unknown, maxChars = 60): string {
  if (typeof content === "string") {
    const single = content.replace(/\s+/g, " ").trim();
    return single.length > maxChars ? `${single.slice(0, maxChars)}…` : single;
  }

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        if ("text" in block && typeof block.text === "string") {
          parts.push(block.text);
        } else if ("thinking" in block && typeof block.thinking === "string") {
          parts.push(block.thinking);
        } else if ("type" in block && block.type === "image") {
          parts.push("[Image]");
        } else if ("name" in block && typeof block.name === "string") {
          parts.push(`call: ${block.name}`);
        }
      }
    }
    const merged = parts.join(" ").replace(/\s+/g, " ").trim();
    return merged.length > maxChars ? `${merged.slice(0, maxChars)}…` : merged;
  }

  return "";
}

/**
 * Robustly estimates token count for any message or fallback text block.
 */
function safeEstimateTokens(msg: any): number {
  try {
    const tok = estimateTokens(msg);
    if (typeof tok === "number" && !Number.isNaN(tok) && tok >= 0) {
      return tok;
    }
  } catch {
    // Fallback chars / 4
  }

  if (typeof msg === "string") {
    return Math.ceil(msg.length / 4);
  }
  if (msg?.content) {
    if (typeof msg.content === "string") {
      return Math.ceil(msg.content.length / 4);
    }
    if (Array.isArray(msg.content)) {
      let chars = 0;
      for (const b of msg.content) {
        if (b?.text) chars += b.text.length;
        if (b?.thinking) chars += b.thinking.length;
        if (b?.arguments) chars += JSON.stringify(b.arguments).length;
        if (b?.type === "image") chars += 4800; // standard 1200 tokens
      }
      return Math.ceil(chars / 4);
    }
  }
  return 0;
}

interface ExternalTurnEntryData {
  model?: string;
  tier?: { name?: string; id?: string };
  tools?: Array<{ name?: string }>;
  context?: { used?: number; size?: number };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    totalTokens?: number;
  };
  compaction?: {
    tokensBefore?: number;
    tokensAfter?: number;
  };
  error?: string;
}

function computeThresholdMetrics(
  ctx: ExtensionContext,
  contextWindow: number,
  totalTokens: number
): {
  thresholdMode: CompactionThreshold;
  thresholdPercent: number;
  reserveTokens: number;
  compactionThresholdTokens: number;
  tokensUntilCompaction: number;
  autoCompactBufferTokens: number;
  freeTokens: number;
} {
  const thresholdMode = activeCompactionThreshold();
  // `thresholdPercent` is the effective percent for display: the stored
  // percent, or Pi's native percent derived from its reserve in "default"
  // mode. The stored sentinel itself is exposed as `thresholdMode`.
  const isNativeDefault = thresholdMode === COMPACTION_THRESHOLD_DEFAULT_VALUE;
  const nativeReserve = isNativeDefault
    ? (nativeReserveForContext(ctx) ?? PI_DEFAULT_RESERVE_TOKENS)
    : undefined;
  const thresholdPercent = isNativeDefault
    ? contextWindow > 0
      ? ((contextWindow - (nativeReserve ?? 0)) / contextWindow) * 100
      : 0
    : thresholdMode;
  const reserveTokens = isNativeDefault
    ? (nativeReserve ?? PI_DEFAULT_RESERVE_TOKENS)
    : reserveTokensForThresholdPercent(thresholdPercent, contextWindow);
  const compactionThresholdTokens = isNativeDefault
    ? Math.max(0, contextWindow - reserveTokens)
    : thresholdTokensForPercent(thresholdPercent, contextWindow);
  const tokensUntilCompaction = Math.max(0, compactionThresholdTokens - totalTokens);
  const autoCompactBufferTokens = Math.min(
    reserveTokens,
    Math.max(0, contextWindow - totalTokens)
  );
  const freeTokens = Math.max(0, contextWindow - totalTokens - autoCompactBufferTokens);
  return {
    thresholdMode,
    thresholdPercent,
    reserveTokens,
    compactionThresholdTokens,
    tokensUntilCompaction,
    autoCompactBufferTokens,
    freeTokens,
  };
}

function analyzeAntigravityContext(
  ctx: ExtensionContext,
  branchEntries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
  piMessageCount: number
): ContextAnalysis {
  const model = ctx.model;
  const modelId = model?.id ?? "unknown-model";
  const provider = model?.provider ?? AGY_USAGE_PROVIDER_ID;
  const extStats = getExternalTurnStats(provider);

  let turns = 0;
  let toolCalls = 0;
  let compactionCount = 0;
  let lastCompactionBefore: number | undefined;
  const toolCounts: Record<string, number> = {};
  let latestContext: { used: number | null; size: number } | undefined;
  let latestTier: string | undefined;
  let lastTurn: LastTurnMetrics | undefined;

  for (const entry of branchEntries) {
    if (entry.type !== "custom" || entry.customType !== "antigravity-turn") continue;
    const data = entry.data as ExternalTurnEntryData | undefined;
    if (!data || data.error) continue;
    turns += 1;
    if (data.compaction) {
      compactionCount += 1;
      if (typeof data.compaction.tokensBefore === "number") {
        lastCompactionBefore = data.compaction.tokensBefore;
      }
      const postTokens = resolveAgyPostCompactionTokens(
        data.compaction.tokensAfter ?? data.context?.used,
        data.compaction.tokensBefore,
        data.usage
      );
      const size =
        (typeof data.context?.size === "number" && data.context.size > 0 ? data.context.size : undefined) ??
        latestContext?.size ??
        model?.contextWindow ??
        DEFAULT_CONTEXT_WINDOW;
      latestContext = { used: postTokens ?? null, size };
    } else if (
      data.context &&
      typeof data.context.used === "number" &&
      typeof data.context.size === "number" &&
      data.context.size > 0
    ) {
      latestContext = { used: data.context.used, size: data.context.size };
    }

    if (Array.isArray(data.tools)) {
      for (const tool of data.tools) {
        const name = typeof tool?.name === "string" && tool.name.trim() ? tool.name.trim() : "tool";
        toolCalls += 1;
        toolCounts[name] = (toolCounts[name] || 0) + 1;
      }
    }

    const tier = data.tier?.id || data.tier?.name;
    if (tier?.trim()) latestTier = tier.trim();

    if (data.usage) {
      const promptTokens = data.usage.inputTokens ?? 0;
      const cachedTokens = data.usage.cachedReadTokens ?? 0;
      const cacheWriteTokens = data.usage.cachedWriteTokens ?? 0;
      const outputTokens = data.usage.outputTokens ?? 0;
      const totalPrompt = promptTokens + cachedTokens + cacheWriteTokens;
      const cacheHitRate = totalPrompt > 0 ? (cachedTokens / totalPrompt) * 100 : 0;
      lastTurn = {
        promptTokens,
        cachedTokens,
        cacheHitRate,
        cacheWriteTokens,
        outputTokens,
        totalTokens: data.usage.totalTokens || totalPrompt + outputTokens,
        model: data.model ?? modelId,
      };
    }
  }

  const effectiveContext = extStats?.context ?? latestContext;
  const reportedContextWindow =
    effectiveContext?.size || model?.contextWindow || DEFAULT_CONTEXT_WINDOW;
  const contextWindow =
    model?.contextWindow && model.contextWindow > 0 && reportedContextWindow > model.contextWindow
      ? model.contextWindow
      : reportedContextWindow;
  const usageUnknown = effectiveContext !== undefined && effectiveContext.used === null;
  const totalTokens = usageUnknown ? 0 : Math.max(0, effectiveContext?.used ?? 0);
  const percentUsed =
    !usageUnknown && contextWindow > 0 ? Math.min(100, (totalTokens / contextWindow) * 100) : 0;
  const remainingTokens = usageUnknown ? 0 : Math.max(0, contextWindow - totalTokens);
  const thresholdMetrics = computeThresholdMetrics(ctx, contextWindow, totalTokens);

  return {
    modelId,
    provider,
    contextWindow,
    totalTokens,
    ...(usageUnknown ? { usageUnknown: true } : {}),
    percentUsed,
    remainingTokens,
    ...thresholdMetrics,
    categories: [],
    topConsumers: [],
    allConsumers: [],
    messageCount: turns,
    lastTurn,
    compaction: {
      compacted: compactionCount > 0,
      compactionCount,
      tokensBefore: lastCompactionBefore,
    },
    external: {
      source: "Antigravity ACP",
      turns,
      toolCalls,
      toolCounts,
      tier: extStats?.tier ?? latestTier,
      piMessageCount: piMessageCount > 0 ? piMessageCount : undefined,
    },
    analyzedAt: Date.now(),
  };
}

/**
 * Analyzes active context usage and category breakdown for the current conversation.
 */
export function analyzeContext(ctx: ExtensionContext): ContextAnalysis {
  const model = ctx.model;
  const modelId = model?.id ?? "unknown-model";
  const provider = model?.provider ?? "unknown-provider";

  const usage = ctx.getContextUsage();
  const contextWindow = model?.contextWindow ?? usage?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

  const projection = ctx.sessionManager.buildSessionProjection();
  const branchEntries = ctx.sessionManager.getBranch();

  if (provider === AGY_USAGE_PROVIDER_ID) {
    return analyzeAntigravityContext(ctx, branchEntries, projection.messages.length);
  }

  // 1. Analyze Compaction History
  const compactionEntries = branchEntries.filter((e) => e.type === "compaction");
  const compacted = compactionEntries.length > 0;
  const latestCompaction: any = compacted ? compactionEntries[compactionEntries.length - 1] : undefined;
  const compaction: CompactionInfo = {
    compacted,
    compactionCount: compactionEntries.length,
    tokensBefore: latestCompaction?.tokensBefore,
    summaryTokens: latestCompaction?.summary ? Math.ceil(latestCompaction.summary.length / 4) : undefined,
  };

  // 2. Track Items & Category Accumulators
  const allItems: ContextItem[] = [];

  let systemTokens = 0;
  let userTokens = 0;
  let assistantTokens = 0;
  let toolTokens = 0;
  let compactionSummaryTokens = 0;

  let userCount = 0;
  let assistantCount = 0;
  let toolCount = 0;

  const toolCounts: Record<string, number> = {};
  const toolTokensMap: Record<string, number> = {};

  let thinkingTokens = 0;
  let textTokens = 0;
  let toolCallTokens = 0;

  // 3. System Prompt & Instructions
  let hasSystemMessageInProjection = false;
  for (const m of projection.messages) {
    if (m.role === "system") {
      hasSystemMessageInProjection = true;
      break;
    }
  }

  const effectiveSystemPrompt = ctx.getSystemPrompt?.() ?? "";

  if (!hasSystemMessageInProjection && effectiveSystemPrompt.length > 0) {
    const syntheticMsg = { role: "system", content: effectiveSystemPrompt };
    const sysTok = safeEstimateTokens(syntheticMsg);
    systemTokens += sysTok;
    allItems.push({
      id: "system-base",
      category: "system",
      label: "System Prompt & Instructions",
      preview: extractPreview(effectiveSystemPrompt, 65),
      tokens: sysTok,
      percentage: 0,
      subType: "system_prompt",
    });
  }

  // 4. Iterate over Projected Entries & Messages
  for (const entry of projection.entries) {
    const source = entry.sourceEntry;
    const isCompactionSource = source.type === "compaction";

    for (let msgIdx = 0; msgIdx < entry.messages.length; msgIdx++) {
      const msg: any = entry.messages[msgIdx];
      const tok = safeEstimateTokens(msg);
      const itemId = `${source.id}-${msgIdx}`;

      if (msg.role === "system") {
        systemTokens += tok;
        allItems.push({
          id: itemId,
          category: "system",
          label: "System Prompt / Instructions",
          preview: extractPreview(msg.content, 65),
          tokens: tok,
          percentage: 0,
          subType: "system",
        });
      } else if (isCompactionSource || msg.role === "branch_summary") {
        compactionSummaryTokens += tok;
        allItems.push({
          id: itemId,
          category: "compaction",
          label: "Compaction Summary",
          preview: extractPreview(msg.content, 65),
          tokens: tok,
          percentage: 0,
          subType: "summary",
        });
      } else if (msg.role === "user") {
        userTokens += tok;
        userCount++;
        const preview = extractPreview(msg.content, 60);
        allItems.push({
          id: itemId,
          category: "user",
          label: `User Prompt: "${preview}"`,
          preview,
          tokens: tok,
          percentage: 0,
          subType: "user_message",
        });
      } else if (msg.role === "assistant") {
        assistantTokens += tok;
        assistantCount++;

        // Sub-breakdown of assistant content (text vs thinking vs tool calls)
        let msgThinking = 0;
        let msgText = 0;
        let msgCalls = 0;

        if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (b?.type === "thinking" && b.thinking) {
              const tTok = Math.ceil(b.thinking.length / 4);
              msgThinking += tTok;
            } else if (b?.type === "text" && b.text) {
              const xTok = Math.ceil(b.text.length / 4);
              msgText += xTok;
            } else if (b?.type === "toolCall") {
              const cTok = Math.ceil((b.name.length + JSON.stringify(b.arguments || {}).length) / 4);
              msgCalls += cTok;
            }
          }
        }

        thinkingTokens += msgThinking;
        textTokens += msgText;
        toolCallTokens += msgCalls;

        const preview = extractPreview(msg.content, 60);
        const subLabel = msgThinking > 0 ? ` (incl. ${msgThinking.toLocaleString()} thinking)` : "";
        allItems.push({
          id: itemId,
          category: "assistant",
          label: `Assistant Response${subLabel}`,
          preview,
          tokens: tok,
          percentage: 0,
          subType: msgThinking > 0 ? "thinking" : "assistant_response",
        });
      } else if (msg.role === "toolResult" || msg.role === "custom" || msg.role === "bashExecution") {
        toolTokens += tok;
        toolCount++;
        const toolName = msg.toolName || (msg.role === "bashExecution" ? "bash" : "tool");
        toolCounts[toolName] = (toolCounts[toolName] || 0) + 1;
        toolTokensMap[toolName] = (toolTokensMap[toolName] || 0) + tok;

        const preview = extractPreview(msg.content || msg.output, 60);
        allItems.push({
          id: itemId,
          category: "tool_result",
          label: `Tool [${toolName}] Result: ${preview}`,
          preview,
          tokens: tok,
          percentage: 0,
          subType: toolName,
          isError: !!msg.isError,
        });
      }
    }
  }

  // 5. Total Token Reconciler
  // If Pi's canonical getContextUsage() provides tokens, use that as authoritative total.
  // Otherwise, use our computed estimated total.
  const estimatedSum = systemTokens + userTokens + assistantTokens + toolTokens + compactionSummaryTokens;
  const canonicalTotal = (usage?.tokens !== null && usage?.tokens !== undefined && usage.tokens > 0)
    ? usage.tokens
    : estimatedSum;

  if (canonicalTotal > 0 && estimatedSum > 0 && Math.abs(canonicalTotal - estimatedSum) > 5) {
    const scale = canonicalTotal / estimatedSum;
    systemTokens = Math.round(systemTokens * scale);
    userTokens = Math.round(userTokens * scale);
    assistantTokens = Math.round(assistantTokens * scale);
    toolTokens = Math.round(toolTokens * scale);
    compactionSummaryTokens = Math.round(compactionSummaryTokens * scale);
  }

  const totalTokens = Math.max(0, canonicalTotal);
  const percentUsed = contextWindow > 0 ? Math.min(100, (totalTokens / contextWindow) * 100) : 0;
  const remainingTokens = Math.max(0, contextWindow - totalTokens);
  const {
    thresholdMode,
    thresholdPercent,
    reserveTokens,
    compactionThresholdTokens,
    tokensUntilCompaction,
    autoCompactBufferTokens,
    freeTokens,
  } = computeThresholdMetrics(ctx, contextWindow, totalTokens);

  // 6. Compute percentages for items
  for (const item of allItems) {
    item.percentage = totalTokens > 0 ? (item.tokens / totalTokens) * 100 : 0;
  }

  // 7. Sort Top Consumers
  allItems.sort((a, b) => b.tokens - a.tokens);
  const topConsumers = allItems.slice(0, 5);

  // 8. Categories Breakdown
  const categories: CategoryBreakdown[] = [];

  if (toolTokens > 0 || toolCount > 0) {
    categories.push({
      category: "tool_result",
      label: "Tool Outputs",
      tokens: toolTokens,
      percentage: totalTokens > 0 ? (toolTokens / totalTokens) * 100 : 0,
      count: toolCount,
      toolCounts,
      toolTokens: toolTokensMap,
    });
  }

  if (assistantTokens > 0 || assistantCount > 0) {
    categories.push({
      category: "assistant",
      label: "Assistant Responses",
      tokens: assistantTokens,
      percentage: totalTokens > 0 ? (assistantTokens / totalTokens) * 100 : 0,
      count: assistantCount,
      subTokens: {
        thinkingTokens,
        textTokens,
        toolCallTokens,
      },
    });
  }

  if (systemTokens > 0) {
    categories.push({
      category: "system",
      label: "System Prompt",
      tokens: systemTokens,
      percentage: totalTokens > 0 ? (systemTokens / totalTokens) * 100 : 0,
      count: 1,
    });
  }

  if (userTokens > 0 || userCount > 0) {
    categories.push({
      category: "user",
      label: "User Messages",
      tokens: userTokens,
      percentage: totalTokens > 0 ? (userTokens / totalTokens) * 100 : 0,
      count: userCount,
    });
  }

  if (compactionSummaryTokens > 0) {
    categories.push({
      category: "compaction",
      label: "Compacted Summary",
      tokens: compactionSummaryTokens,
      percentage: totalTokens > 0 ? (compactionSummaryTokens / totalTokens) * 100 : 0,
      count: 1,
    });
  }

  // 9. Last Turn Metrics from the latest Assistant Message
  let lastTurn: LastTurnMetrics | undefined;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const u = entry.message.usage;
      const promptTokens = u.input ?? 0;
      const cachedTokens = u.cacheRead ?? 0;
      const cacheWriteTokens = u.cacheWrite ?? 0;
      const outputTokens = u.output ?? 0;
      const totalPrompt = promptTokens + cachedTokens + cacheWriteTokens;
      const cacheHitRate = totalPrompt > 0 ? (cachedTokens / totalPrompt) * 100 : 0;

      lastTurn = {
        promptTokens,
        cachedTokens,
        cacheHitRate,
        cacheWriteTokens,
        outputTokens,
        totalTokens: u.totalTokens || (totalPrompt + outputTokens),
        stopReason: entry.message.stopReason,
        model: entry.message.responseModel || entry.message.model,
      };
      break;
    }
  }

  return {
    modelId,
    provider,
    contextWindow,
    totalTokens,
    percentUsed,
    remainingTokens,
    thresholdMode,
    thresholdPercent,
    reserveTokens,
    compactionThresholdTokens,
    tokensUntilCompaction,
    freeTokens,
    autoCompactBufferTokens,
    categories,
    topConsumers,
    allConsumers: allItems,
    messageCount: projection.messages.length,
    lastTurn,
    compaction,
    analyzedAt: Date.now(),
  };
}
