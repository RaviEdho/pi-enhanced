import { createHash } from "node:crypto";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolveSearchApiKey } from "../../tools/web/auth.ts";
import { monitoringId, monitoringToken } from "../../tools/web/monitoring/store.ts";
import { supportsMonitoring } from "../../tools/web/monitoring-loader.ts";
import { DEFAULT_SEARCH_PROVIDER_ORDER, SEARCH_PROVIDER_LABELS, type SearchProviderId } from "../../tools/web/types.ts";
import { EnhancedSettingsStore } from "../settings/store.ts";
import { buildUsageLines, createDefaultCliTheme, type UsageTheme } from "./format.ts";
import type { ProviderUsageReport, QuotaBucket } from "./types.ts";
import { maskedKeyIdentity } from "./identity.ts";
import { fetchWebMetrics, type WebMetric } from "./web/collect.ts";

export interface WebReport {
  provider: SearchProviderId;
  identity: string;
  metrics: WebMetric[];
  fetchedAt?: number;
  error?: string;
}

const cache = new Map<SearchProviderId, { fingerprint: string; report: WebReport }>();
const ttl = 5 * 60_000;

async function collectProvider(provider: SearchProviderId, key: string, refresh: boolean, signal?: AbortSignal): Promise<WebReport> {
  const empty: WebReport = { provider, identity: maskedKeyIdentity(key), metrics: [] };
  let previous: WebReport | undefined;
  try {
    signal?.throwIfAborted();
    const connection = supportsMonitoring(provider) ? monitoringId(provider) : provider;
    if (!connection) {
      cache.delete(provider);
      return { ...empty, error: "Monitoring not configured" };
    }
    const fingerprint = createHash("sha256").update(JSON.stringify([key, connection])).digest("hex");
    const hit = cache.get(provider);
    if (hit?.fingerprint === fingerprint) previous = hit.report;
    if (!refresh && previous?.fetchedAt && Date.now() - previous.fetchedAt < ttl) return previous;
    const token = supportsMonitoring(provider) ? await monitoringToken(provider, signal) : key;
    if (!token || (supportsMonitoring(provider) && monitoringId(provider) !== connection)) {
      return { ...empty, error: "Monitoring connection changed" };
    }
    const metrics = await fetchWebMetrics(provider, token, signal);
    signal?.throwIfAborted();
    const report = { ...empty, metrics, fetchedAt: Date.now() };
    cache.set(provider, { fingerprint, report });
    return report;
  } catch (err) {
    signal?.throwIfAborted();
    const status = err instanceof Error && /^HTTP \d{3}$/.test(err.message) ? ` (${err.message})` : "";
    return { ...(previous ?? empty), error: `Usage unavailable${status}` };
  }
}

export async function collectWebUsage(signal?: AbortSignal, refresh = false): Promise<WebReport[]> {
  const jobs: Promise<WebReport>[] = [];
  for (const provider of DEFAULT_SEARCH_PROVIDER_ORDER) {
    const key = resolveSearchApiKey(provider);
    if (key) jobs.push(collectProvider(provider, key, refresh, signal));
    else cache.delete(provider);
  }
  return Promise.all(jobs);
}

export function formatWebUsage(reports: WebReport[], width: number, theme: UsageTheme = createDefaultCliTheme(false), availableHeight?: number): string[] {
  if (!reports.length) return wrapTextWithAnsi("  No search providers configured. Use /login to add a search key.", Math.max(1, width));
  const mode = EnhancedSettingsStore.getInstance().get("usage.quotaBarMode");
  const providers = reports.map((report): ProviderUsageReport => {
    const providerName = report.provider === "brave" ? "Brave Search" : SEARCH_PROVIDER_LABELS[report.provider];
    const buckets = report.metrics.map((metric, index): QuotaBucket => {
      const base = { bucketId: `${report.provider}-${index}`, displayName: metric.label, window: "" };
      if ("value" in metric) {
        return { ...base, displayMode: "value", description: metric.value, usedFraction: 0, remainingFraction: 1 };
      }
      const { used, limit, unit } = metric;
      const value = mode === "remaining" ? Math.max(0, limit - used) : used;
      const usedFraction = Math.min(1, used / limit);
      return { ...base, usedFraction, remainingFraction: 1 - usedFraction, capacitySummary: `${value} / ${limit} ${unit.toLowerCase()} ${mode}` };
    });
    const unconfigured = report.error === "Monitoring not configured";
    return {
      providerId: report.provider,
      providerName,
      accountId: report.identity,
      fetchedAt: report.fetchedAt ?? Date.now(),
      staleAt: report.error && report.fetchedAt ? new Date(report.fetchedAt).toISOString() : undefined,
      error: unconfigured ? undefined : report.error,
      quotaUnavailableReason: unconfigured ? report.error : undefined,
      groups: buckets.length ? [{ displayName: providerName, buckets }] : [],
    };
  });
  return buildUsageLines(providers, { availableWidth: width, availableHeight, theme, quotaBarMode: mode });
}
