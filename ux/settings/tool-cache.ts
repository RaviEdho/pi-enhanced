import type { Api, Model } from "@earendil-works/pi-ai";
import { isFeedbackToolActive } from "../../tools/feedback/index.ts";
import { isSubagentActive } from "../../tools/subagent/register.ts";
import { isWebActive } from "../../tools/web/index.ts";
import { AGY_PROVIDER_ID as AGY_USAGE_PROVIDER_ID } from "../../tools/antigravity/catalog.ts";
import type { EnhancedSettingKey } from "./types.ts";

/** Fallback token threshold, used when the active model has no usable input pricing. */
export const TOOL_CACHE_WARNING_TOKENS = 10_000;
/** Warn only when a full cold-cache rewrite of the current context would cost at least this much (USD). */
export const TOOL_CACHE_WARNING_COST_USD = 0.01;

export const TOOL_CACHE_SETTINGS = {
  "feedback.askUser": { label: "Ask User Tools ('ask_user')", isActive: isFeedbackToolActive },
  "subagent.enabled": {
    label: "Subagent Tools ('subagent', 'subagent_status', 'subagent_list', 'subagent_cancel')",
    isActive: isSubagentActive,
  },
  "web.enabled": { label: "Web Access Tools ('web_search', 'web_fetch')", isActive: isWebActive },
};

export type ToolCacheSettingKey = keyof typeof TOOL_CACHE_SETTINGS;

/**
 * Result of checking whether a tool-definition change is worth warning about.
 * `byCost` is false when the check fell back to the token threshold because the
 * active model does not publish a usable input price.
 */
export interface ToolCacheWarning {
  tokens: number;
  /** Projected cold-cache cost in USD. Undefined when pricing is unknown. */
  costUsd?: number;
  byCost: boolean;
}

export function isToolCacheSetting(key: EnhancedSettingKey): key is ToolCacheSettingKey {
  return Object.hasOwn(TOOL_CACHE_SETTINGS, key);
}

/**
 * Projects the cost of re-sending the whole prompt as a cache write at the
 * model's full input price (cached prefixes are re-billed as regular input).
 */
export function projectColdCacheCostUsd(
  tokens: number,
  model?: Model<Api> | undefined
): number | undefined {
  if (tokens <= 0) return undefined;
  const inputPrice = model?.cost?.input;
  if (typeof inputPrice !== "number" || !Number.isFinite(inputPrice) || inputPrice <= 0) {
    return undefined;
  }
  return (tokens / 1_000_000) * inputPrice;
}

/**
 * Returns warning details when a mid-session tool-definition change would
 * invalidate a prompt cache that is expensive to rebuild, otherwise undefined.
 */
export function assessToolCacheWarning(
  tokens: number,
  model?: Model<Api> | undefined
): ToolCacheWarning | undefined {
  if (model?.provider === AGY_USAGE_PROVIDER_ID) return undefined;
  if (tokens <= 0) return undefined;
  const costUsd = projectColdCacheCostUsd(tokens, model);
  if (costUsd === undefined) {
    return tokens >= TOOL_CACHE_WARNING_TOKENS ? { tokens, byCost: false } : undefined;
  }
  return costUsd >= TOOL_CACHE_WARNING_COST_USD ? { tokens, costUsd, byCost: true } : undefined;
}

export function formatToolCacheCost(costUsd: number): string {
  if (costUsd >= 0.01) return `$${costUsd.toFixed(2)}`;
  return `$${costUsd.toFixed(4)}`;
}

export function describeToolCacheChange(key: ToolCacheSettingKey, enabled: boolean): string {
  const change = enabled ? "Enabling" : "Disabling";
  const effect = enabled ? "adds" : "removes";
  return `${change} ${TOOL_CACHE_SETTINGS[key].label} mid-session ${effect} tool definitions and can invalidate your prefix prompt cache.`;
}

/** One-line explanation of why the warning fired. */
export function describeToolCacheWarningReason(warning: ToolCacheWarning): string {
  const tokens = `~${(warning.tokens / 1000).toFixed(1)}k tokens`;
  if (warning.byCost && warning.costUsd !== undefined) {
    return `Active context is ${tokens}; a full cold-cache rewrite costs ~${formatToolCacheCost(warning.costUsd)} (≥ ${formatToolCacheCost(TOOL_CACHE_WARNING_COST_USD)} threshold).`;
  }
  return `Active context has ${tokens} (≥ ${TOOL_CACHE_WARNING_TOKENS / 1000}k threshold; model pricing unknown).`;
}
