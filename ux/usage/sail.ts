import { isProviderNetworkEnabled } from "../../providers/network.ts";
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  USAGE_DASHBOARD_URL,
  USAGE_SUMMARY_URL,
} from "../../providers/sail/constants.ts";
import { sailCredentialHash } from "../../providers/sail/credentials.ts";
import { fetchSailJson, record, SailHttpError } from "../../providers/sail/http.ts";
import type { ProviderUsageReport, QuotaBucket } from "./types.ts";
import { QUOTA_WINDOW } from "./windows.ts";

// Display-only failure memory; never persisted as successful quota reports.
const failures = new Map<string, ProviderUsageReport>();

export function getSailUsageFailure(key: string): ProviderUsageReport | undefined {
  return failures.get(sailCredentialHash(key));
}

function formatUsd(dollars: number): string {
  const abs = Math.abs(dollars).toFixed(2);
  return dollars < 0 ? `-$${abs}` : `$${abs}`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface ParsedSailUsage {
  buckets: QuotaBucket[];
  quotaUnavailableReason?: string;
  capacitySummary?: string;
  capacitySummaryShort?: string;
}

/**
 * Parses GET /v2/usage/summary (monetary fields are fractional USD cents).
 * Never invents a plan name from `effective_range` or coerces unknown balances to zero.
 */
export function parseSailUsageSummary(payload: unknown): ParsedSailUsage | undefined {
  const r = record(payload);
  if (!r || r.object !== "usage.summary") return undefined;

  if (r.has_metronome_customer === false) {
    return {
      buckets: [],
      quotaUnavailableReason: "No billing account configured.",
    };
  }

  const buckets: QuotaBucket[] = [];
  let quotaUnavailableReason: string | undefined;
  let capacitySummary: string | undefined;
  let capacitySummaryShort: string | undefined;

  const balanceUnavailable = r.balance_unavailable === true;
  const balanceCents = finiteNumber(r.balance);
  if (!balanceUnavailable && balanceCents !== undefined) {
    const balanceUsd = balanceCents / 100;
    const display = formatUsd(balanceUsd);
    buckets.push({
      bucketId: "sail-credits",
      displayName: "Credits",
      window: QUOTA_WINDOW.balance,
      displayMode: "value",
      balanceUsd,
      usedFraction: 0,
      remainingFraction: 1,
      description: display,
    });
    capacitySummary = `${display} credits`;
    capacitySummaryShort = display;
  } else if (balanceUnavailable) {
    quotaUnavailableReason = "Credit balance temporarily unavailable.";
  }

  const productSpend = record(r.product_spend);
  const inferenceCents = finiteNumber(productSpend?.inference);
  if (inferenceCents !== undefined && inferenceCents >= 0) {
    const inferenceUsd = inferenceCents / 100;
    const rawRange = typeof r.effective_range === "string" && r.effective_range.trim()
      ? r.effective_range.trim()
      : typeof r.range === "string" && r.range.trim()
        ? r.range.trim()
        : "30d";
    const rangeLabel = rawRange === "period" ? "period" : rawRange;
    buckets.push({
      bucketId: "sail-inference-spend",
      displayName: `Inference (${rangeLabel})`,
      window: QUOTA_WINDOW.default,
      displayMode: "value",
      usedFraction: 0,
      remainingFraction: 1,
      description: formatUsd(inferenceUsd),
    });
  }

  if (buckets.length === 0 && !quotaUnavailableReason) {
    quotaUnavailableReason = "Usage summary unavailable.";
  }

  return { buckets, quotaUnavailableReason, capacitySummary, capacitySummaryShort };
}

export async function fetchSailUsage(
  apiKey: string,
  label?: string,
  signal?: AbortSignal,
): Promise<ProviderUsageReport> {
  const base: ProviderUsageReport = {
    providerId: PROVIDER_ID,
    providerName: PROVIDER_NAME,
    accountEmail: label,
    fetchedAt: Date.now(),
    groups: [],
    usageUrl: USAGE_DASHBOARD_URL,
  };
  if (signal?.aborted) return { ...base, error: "Sail usage refresh cancelled." };
  if (!isProviderNetworkEnabled()) return { ...base, error: "Sail usage refresh is unavailable offline." };
  const key = apiKey.trim();
  if (!key) return { ...base, error: "No Sail API key; run /login sail." };

  try {
    const parsed = parseSailUsageSummary(await fetchSailJson(USAGE_SUMMARY_URL, key, { signal }));
    if (!parsed) throw new Error("Sail returned an invalid usage summary response.");
    failures.delete(sailCredentialHash(key));
    return {
      ...base,
      fetchedAt: Date.now(),
      groups: parsed.buckets.length > 0 ? [{ displayName: "Credits", buckets: parsed.buckets }] : [],
      quotaUnavailableReason: parsed.quotaUnavailableReason,
      capacitySummary: parsed.capacitySummary,
      capacitySummaryShort: parsed.capacitySummaryShort,
    };
  } catch (error) {
    let message: string;
    if (signal?.aborted) {
      message = "Sail usage refresh cancelled.";
    } else if (error instanceof SailHttpError) {
      if (error.status === 401) {
        message = "Sail usage: unauthorized (401); run /login sail.";
      } else if (error.status === 402) {
        message = "Insufficient Sail credits; add credits at https://app.sailresearch.com/billing.";
      } else {
        message = error.message;
      }
    } else {
      message = error instanceof Error ? error.message : "Sail usage lookup failed.";
    }
    const failure: ProviderUsageReport = { ...base, error: message };
    if (!signal?.aborted) {
      failures.set(sailCredentialHash(key), failure);
      if (failures.size > 128) failures.delete(failures.keys().next().value!);
    }
    return failure;
  }
}
