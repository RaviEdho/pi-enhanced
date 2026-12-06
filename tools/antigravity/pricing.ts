/**
 * API-equivalent cost estimation for Antigravity turns.
 *
 * `agy` reports token counts per turn (input, output including thoughts,
 * cached read, cached write) without per-token pricing or currency totals.
 * When a model matches an entry in Pi's built-in catalog (`@earendil-works/pi-ai`),
 * this computes a reference USD estimate using `calculateCost` so the footer
 * can display `~$...`. Models without a verified catalog entry return `undefined`.
 */

import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { AGY_PROVIDER_ID, splitModelId } from "./catalog.js";
import type { PromptUsage } from "./types.js";

const REFERENCE_PROVIDERS = ["google", "google-vertex", "anthropic"] as const;
type ReferenceProvider = (typeof REFERENCE_PROVIDERS)[number];

let catalogByProvider: Map<ReferenceProvider, Map<string, Model<Api>>> | undefined;

function getReferenceCatalogs(): Map<ReferenceProvider, Map<string, Model<Api>>> {
  if (catalogByProvider) return catalogByProvider;
  catalogByProvider = new Map();
  for (const provider of REFERENCE_PROVIDERS) {
    const byId = new Map<string, Model<Api>>();
    for (const model of getBuiltinModels(provider)) {
      byId.set(model.id, model as Model<Api>);
    }
    catalogByProvider.set(provider, byId);
  }
  return catalogByProvider;
}

function nonNegativeTokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Resolve a verified reference model from Pi's built-in catalogs, or undefined when unknown. */
export function resolveReferenceModel(modelId: string | undefined): Model<Api> | undefined {
  if (!modelId) return undefined;
  let trimmed = modelId.trim();
  if (!trimmed) return undefined;

  let explicitProvider: ReferenceProvider | undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const prefix = trimmed.slice(0, slash);
    trimmed = trimmed.slice(slash + 1);
    if (prefix !== AGY_PROVIDER_ID) {
      if (!(REFERENCE_PROVIDERS as readonly string[]).includes(prefix)) return undefined;
      explicitProvider = prefix as ReferenceProvider;
    }
  }

  const baseId = splitModelId(trimmed).base;
  if (!baseId) return undefined;

  const catalogs = getReferenceCatalogs();
  if (explicitProvider) return catalogs.get(explicitProvider)?.get(baseId);
  for (const provider of REFERENCE_PROVIDERS) {
    const match = catalogs.get(provider)?.get(baseId);
    if (match) return match;
  }
  return undefined;
}

function resolveTieredModel(model: Model<Api>, contextUsed: number | undefined): Model<Api> {
  const tiers = model.cost.tiers;
  if (!tiers?.length || typeof contextUsed !== "number" || !Number.isFinite(contextUsed) || contextUsed <= 0) {
    return model;
  }
  // Multi-step ACP turns sum input tokens across steps; evaluate per-request
  // tier thresholds against the turn's reported context size instead.
  let rates: Omit<Model<Api>["cost"], "tiers"> = {
    input: model.cost.input,
    output: model.cost.output,
    cacheRead: model.cost.cacheRead,
    cacheWrite: model.cost.cacheWrite,
  };
  let matchedThreshold = -1;
  for (const tier of tiers) {
    if (contextUsed > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
      rates = {
        input: tier.input,
        output: tier.output,
        cacheRead: tier.cacheRead,
        cacheWrite: tier.cacheWrite,
      };
      matchedThreshold = tier.inputTokensAbove;
    }
  }
  return { ...model, cost: rates };
}

/**
 * Estimate API-equivalent USD cost for one Antigravity ACP turn.
 *
 * Expects ACP `PromptUsage` semantics where `inputTokens` excludes cached tokens
 * and `outputTokens` already includes `thoughtTokens`.
 */
export function estimateTurnCost(
  modelId: string | undefined,
  usage: PromptUsage | undefined,
  context?: { used: number; size: number }
): number | undefined {
  if (!usage) return undefined;
  const input = nonNegativeTokens(usage.inputTokens);
  const output = nonNegativeTokens(usage.outputTokens);
  const cacheRead = nonNegativeTokens(usage.cachedReadTokens);
  const cacheWrite = nonNegativeTokens(usage.cachedWriteTokens);
  if (input + output + cacheRead + cacheWrite <= 0) return undefined;

  const model = resolveReferenceModel(modelId);
  if (!model) return undefined;

  const payload: Usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const computed = calculateCost(resolveTieredModel(model, context?.used), payload);
  return typeof computed.total === "number" && Number.isFinite(computed.total) && computed.total >= 0
    ? computed.total
    : undefined;
}
