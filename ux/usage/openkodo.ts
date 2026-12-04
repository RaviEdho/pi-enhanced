import { openKodoCredentialHash } from "../../providers/openkodo/credentials.js";
import { fetchOpenKodoJson, record } from "../../providers/openkodo/http.js";
import { PROVIDER_ID, PROVIDER_NAME, USAGE_URL } from "../../providers/openkodo/constants.js";
import { isProviderNetworkEnabled } from "../../providers/network.js";
import type { ProviderUsageReport, QuotaBucket } from "./types.js";
import { QUOTA_WINDOW, quotaWindowLabel } from "./windows.js";

const MICROS = 1_000_000;
const FIVE_HOUR_SECONDS = 5 * 3600;
const WEEK_SECONDS = 7 * 86400;
const MONTH_SECONDS = 30 * 86400;

// Display-only failure memory; never persisted as successful quota reports.
const failures = new Map<string, ProviderUsageReport>();
export function getOpenKodoUsageFailure(key: string): ProviderUsageReport | undefined {
  return failures.get(openKodoCredentialHash(key));
}

const windows = (r: Record<string, unknown>, key: string) => {
  const value = r[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
};

const validTime = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
};

function microBucket(id: string, window: string, windowSeconds: number,
  usedRaw: unknown, capRaw: unknown, resetTime?: string, windowStartedAt?: string): QuotaBucket | undefined {
  const used = typeof usedRaw === "number" && Number.isFinite(usedRaw) && usedRaw >= 0 ? usedRaw : undefined;
  const cap = typeof capRaw === "number" && Number.isFinite(capRaw) && capRaw > 0 ? capRaw : undefined;
  if (used === undefined || cap === undefined) return undefined;
  const usedFraction = Math.min(1, Math.max(0, used / cap));
  return {
    bucketId: `${PROVIDER_ID}-${id}`, displayName: quotaWindowLabel(window), window, windowSeconds,
    usedFraction, remainingFraction: 1 - usedFraction, exhausted: usedFraction >= 1,
    resetTime, windowStartedAt,
    description: `$${(used / MICROS).toFixed(2)} / $${(cap / MICROS).toFixed(2)} used`,
  };
}

/** Parent pool plus rolling windows; the oldest-spend expiry is never shown as a reset. */
export function parseOpenKodoUsage(payload: unknown): { buckets: QuotaBucket[]; plan?: string } | undefined {
  const r = record(payload);
  if (!r || typeof r.plan_code !== "string" || typeof r.plan !== "string") return undefined;
  const buckets: QuotaBucket[] = [];
  const periodEnd = validTime(r.period_end);
  const included = windows(r, "credits_included_micros");
  const remaining = windows(r, "credits_remaining_micros");
  const monthlyUsed = included !== undefined && remaining !== undefined && remaining <= included
    ? included - remaining : undefined;
  const monthly = microBucket("monthly", QUOTA_WINDOW.monthly, MONTH_SECONDS,
    monthlyUsed, r.credits_included_micros, periodEnd);
  if (monthly) buckets.push(monthly);
  const oldest5h = validTime(r.oldest_5h);
  const oldest7d = validTime(r.oldest_7d);
  const fiveHour = microBucket("5hour", QUOTA_WINDOW.fiveHour, FIVE_HOUR_SECONDS,
    r.cost_5h_micros, r.credits_per_5h_micros, undefined,
    oldest5h ? new Date(Date.parse(oldest5h) - FIVE_HOUR_SECONDS * 1000).toISOString() : undefined);
  if (fiveHour) buckets.push(fiveHour);
  const weekly = microBucket("weekly", QUOTA_WINDOW.weekly, WEEK_SECONDS,
    r.cost_7d_micros, r.credits_per_week_micros, undefined,
    oldest7d ? new Date(Date.parse(oldest7d) - WEEK_SECONDS * 1000).toISOString() : undefined);
  if (weekly) buckets.push(weekly);
  return buckets.length ? { buckets, plan: r.plan_code } : undefined;
}

export async function fetchOpenKodoUsage(key: string, label?: string, signal?: AbortSignal): Promise<ProviderUsageReport> {
  const base: ProviderUsageReport = { providerId: PROVIDER_ID, providerName: PROVIDER_NAME,
    accountEmail: label, fetchedAt: Date.now(), groups: [], usageUrl: "https://openkodo.dev/pricing" };
  if (signal?.aborted) return { ...base, error: "OpenKodo quota refresh cancelled." };
  if (!isProviderNetworkEnabled()) return { ...base, error: "OpenKodo quota refresh is unavailable offline." };
  if (!key.trim()) return { ...base, error: "No OpenKodo API key; run /login openkodo." };
  try {
    const parsed = parseOpenKodoUsage(await fetchOpenKodoJson(USAGE_URL, key.trim(), signal));
    if (!parsed) throw new Error("OpenKodo returned an invalid quota response.");
    failures.delete(openKodoCredentialHash(key));
    const remaining = parsed.buckets.find(b => b.window === QUOTA_WINDOW.monthly);
    const remainingText = remaining?.description?.match(/\$[\d.]+/g)?.[1];
    return { ...base, fetchedAt: Date.now(), planType: parsed.plan,
      capacitySummary: remainingText ? `${remainingText} left (${parsed.plan})` : `${parsed.plan} plan`,
      capacitySummaryShort: remainingText ? `${remainingText} bal` : parsed.plan,
      groups: [{ displayName: `Plan credits (${parsed.plan})`, buckets: parsed.buckets }] };
  } catch (error) {
    const failure = { ...base, error: signal?.aborted ? "OpenKodo quota refresh cancelled."
      : error instanceof Error ? error.message : "OpenKodo quota lookup failed." };
    if (!signal?.aborted) {
      failures.set(openKodoCredentialHash(key), failure);
      if (failures.size > 128) failures.delete(failures.keys().next().value!);
    }
    return failure;
  }
}
