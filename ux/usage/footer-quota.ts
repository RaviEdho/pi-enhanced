import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AccountBalancer, isAccountEligibleForModel } from "../../accounts/balancer.ts";
import { DEFAULT_CACHE_TTL_MS, QuotaManager } from "../../accounts/quota.ts";
import { AccountStore } from "../../accounts/store.ts";
import { isProviderNetworkEnabled } from "../../providers/network.ts";
import { getOpenCodeGoEnvAccount, isOpenCodeGoEndpoint, OPENCODE_GO_ID } from "../../providers/opencode-go/credentials.ts";
import { getActiveAgyUsageIdentity } from "../../tools/antigravity/profiles.ts";
import {
  AGY_FOOTER_CACHE_TTL_MS,
  AGY_QUOTA_CACHE_KEY,
  AGY_USAGE_PROVIDER_ID,
  AGY_USAGE_TIMEOUT_MS,
  fetchAntigravityUsage,
  getAntigravityUsageFailure,
} from "./antigravity.ts";
import { balanceDisplayValue, isValueBucket } from "./buckets.ts";
import { fallbackUsageIdentity, usageAccountIdentity } from "./identity.ts";
import { fetchOllamaCloudUsage, getOllamaCredentialId, getOllamaFallbackAuth } from "./ollama-cloud.ts";
import { getOpenCodeGoUsageFailure } from "./opencode-go.ts";
import { getOpenKodoUsageFailure } from "./openkodo.ts";
import { getSailUsageFailure } from "./sail.ts";
import type { ProviderUsageReport, QuotaBucket } from "./types.ts";
import { quotaWindowSeconds as resolveWindowSeconds } from "./windows.ts";

export interface FooterUsage {
  account: string;
  primary?: QuotaBucket;
  secondary?: QuotaBucket[];
  details?: string[];
  message?: string;
}

interface KeyBuckets {
  primary?: QuotaBucket;
  secondary: QuotaBucket[];
  balances: QuotaBucket[];
}

function quotaWindowSeconds(bucket: QuotaBucket): number {
  return resolveWindowSeconds(bucket.window, bucket.windowSeconds);
}

function extractKeyBuckets(report: ProviderUsageReport, modelId?: string): KeyBuckets {
  const all = report.groups.flatMap((group) => group.buckets);
  let balances = all.filter((bucket) => isValueBucket(bucket) && (bucket.balanceAmount ?? bucket.balanceUsd) !== 0);
  if (report.providerId === "sail") {
    balances = balances.filter((bucket) => bucket.bucketId === "sail-credits");
  }
  let windows = all.filter((bucket) => !isValueBucket(bucket));

  if (report.providerId === AGY_USAGE_PROVIDER_ID) {
    const model = (modelId || "").toLowerCase();
    const prefix = model.includes("claude") || model.includes("gpt") ? "3p" : "gemini";
    const filtered = windows.filter((bucket) => bucket.bucketId.toLowerCase().includes(prefix));
    if (filtered.length > 0) windows = filtered;
  } else if (report.providerId === "openai-codex") {
    // Shared chat limits only, excluding feature-specific quotas.
    windows = windows.filter((bucket) => bucket.bucketId === "codex-primary" || bucket.bucketId === "codex-secondary");
  } else if (report.providerId === "tokenharbor") {
    // Account Pass usage is not evidence that a paid model is Pass-covered.
    // Keep free and Pass allowances distinct; never show a free budget for paid calls.
    const bucketId = modelId?.endsWith(":free") ? "tokenharbor-free" : "tokenharbor-pass";
    windows = windows.filter((bucket) => bucket.bucketId === bucketId);
  }

  windows.sort((a, b) => quotaWindowSeconds(b) - quotaWindowSeconds(a));
  return { primary: windows[0], secondary: windows.slice(1), balances };
}

/** Keep the account, windows and ancillary details separate for responsive layout. */
function describeUsageReport(report: ProviderUsageReport, account: string, modelId: string): FooterUsage {
  if (report.error && report.groups.length === 0) {
    return { account, message: "Quota unavailable" };
  }
  const { primary, secondary, balances } = extractKeyBuckets(report, modelId);
  const details: string[] = [];
  if (primary) {
    if (primary.enabled === false) details.push("disabled");
    else if (primary.exhausted === true) details.push("exhausted");
    else if (primary.exhausted === false && primary.usedFraction >= 1) details.push("not exhausted");
  }
  for (const balance of balances) {
    details.push(`${balance.displayName}: ${balanceDisplayValue(balance) || "unavailable"}`);
  }
  if (primary || details.length) {
    return { account, primary, secondary: secondary.filter((bucket) => bucket.usedFraction > 0), details };
  }
  const hasZeroBalance = report.groups.some((group) => group.buckets.some((bucket) =>
    isValueBucket(bucket) && (bucket.balanceAmount ?? bucket.balanceUsd) === 0
  ));
  if (hasZeroBalance || (report.providerId === "ollama-cloud" && report.groups.length > 0)) return { account };
  const summary = report.providerId === "ollama-cloud" ? undefined : report.capacitySummaryShort || report.capacitySummary;
  const message = summary || (report.error || report.quotaUnavailableReason ? "Quota unavailable" : "No quota limits reported");
  return { account, message };
}

/** Look up the active account's cached quota data; layout never triggers a refresh. */
export function getFooterUsage(ctx: ExtensionContext, now: number): FooterUsage | undefined {
  const model = ctx.model;
  if (!model) return;

  const isGo = model.provider === OPENCODE_GO_ID;
  if (isGo && !isOpenCodeGoEndpoint(model.baseUrl)) return;
  const balancer = AccountBalancer.getInstance();
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const account = balancer.getSessionAccount(model.provider, sessionId, model.id)
    ?? (isGo ? getOpenCodeGoEnvAccount() : undefined);

  if (!account) {
    if (model.provider === AGY_USAGE_PROVIDER_ID) {
      const accountLabel = getActiveAgyUsageIdentity({ compact: true });
      const report = QuotaManager.getInstance().getReport(AGY_QUOTA_CACHE_KEY)
        ?? getAntigravityUsageFailure();
      return report ? describeUsageReport(report, accountLabel, model.id)
        : { account: accountLabel, message: isProviderNetworkEnabled() ? "···" : "offline" };
    }
    if (model.provider !== "ollama-cloud") return;
    const auth = getOllamaFallbackAuth(250);
    if (!auth) return;
    const key = `ollama-cloud-fallback:${getOllamaCredentialId(auth.token)}`;
    const report = QuotaManager.getInstance().getReport(key);
    const identity = fallbackUsageIdentity(auth.label, auth.token);
    return report ? describeUsageReport(report, identity, model.id)
      : { account: identity, message: isProviderNetworkEnabled() ? "···" : "offline" };
  }

  const prefix = usageAccountIdentity(account);
  // Check 429 cooldown
  if (account.blockedUntil && account.blockedUntil > now) {
    const remainingSec = Math.ceil((account.blockedUntil - now) / 1000);
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    const cooldownStr = mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
    return { account: prefix, message: `[COOLDOWN ~${cooldownStr}]` };
  }

  const report = QuotaManager.getInstance().getReport(account.id)
    ?? (account.provider === "openkodo" && account.apiKey ? getOpenKodoUsageFailure(account.apiKey) : undefined)
    ?? (account.provider === "sail" && account.apiKey ? getSailUsageFailure(account.apiKey) : undefined)
    ?? (isGo && account.apiKey ? getOpenCodeGoUsageFailure(account.apiKey) : undefined);
  return report ? describeUsageReport(report, prefix, model.id)
    : { account: prefix, message: isProviderNetworkEnabled() ? "···" : "offline" };
}

export function onFooterQuotaUpdate(listener: () => void): () => void {
  return QuotaManager.getInstance().onQuotaUpdate(listener);
}

export function needsPostRefreshRender(provider?: string): boolean {
  return provider === OPENCODE_GO_ID || provider === AGY_USAGE_PROVIDER_ID;
}

async function refreshAntigravityQuota(maxAgeMs = AGY_FOOTER_CACHE_TTL_MS): Promise<void> {
  if (!isProviderNetworkEnabled()) return;
  await QuotaManager.getInstance().refreshReport(
    AGY_QUOTA_CACHE_KEY,
    () => fetchAntigravityUsage(AbortSignal.timeout(AGY_USAGE_TIMEOUT_MS)),
    maxAgeMs,
  );
}

async function refreshOllamaFallback(): Promise<void> {
  if (!isProviderNetworkEnabled()) return;
  const auth = getOllamaFallbackAuth();
  if (!auth) return;
  await QuotaManager.getInstance().refreshReport(
    `ollama-cloud-fallback:${getOllamaCredentialId(auth.token)}`,
    () => fetchOllamaCloudUsage(auth.token, fallbackUsageIdentity(auth.label, auth.token), AbortSignal.timeout(5000)), 60_000,
  );
}

/**
 * Triggers a non-blocking background quota refresh for all eligible candidate accounts
 * of the currently active model provider.
 */
export async function refreshCandidateAccounts(
  ctx: ExtensionContext,
  force: boolean = false
): Promise<void> {
  if (!isProviderNetworkEnabled()) return;
  let model;
  try {
    model = ctx.model;
  } catch {
    return;
  }
  if (!model) return;

  const store = AccountStore.getInstance();
  const balancer = AccountBalancer.getInstance();
  const allAccounts = store.list(model.provider);
  if (model.provider === OPENCODE_GO_ID) {
    if (!isOpenCodeGoEndpoint(model.baseUrl)) return;
    const envAccount = allAccounts.length === 0 ? getOpenCodeGoEnvAccount() : undefined;
    if (envAccount) allAccounts.push(envAccount);
  }
  const candidates = allAccounts.filter(
    (acc) => !acc.disabledCause && isAccountEligibleForModel(acc, model.id)
  );
  if (candidates.length === 0) {
    if (model.provider === "ollama-cloud") await refreshOllamaFallback();
    else if (model.provider === AGY_USAGE_PROVIDER_ID) await refreshAntigravityQuota(force ? 0 : AGY_FOOTER_CACHE_TTL_MS);
    return;
  }

  const quotaManager = QuotaManager.getInstance();
  const maxAgeMs = force ? 0 : DEFAULT_CACHE_TTL_MS;

  await Promise.allSettled(
    candidates.map(async (account) => {
      try {
        const token = account.provider === "ollama-cloud" && account.apiKey ? account.apiKey : await balancer.ensureFreshToken(account);
        await quotaManager.ensureFreshQuota(
          account,
          token,
          account.provider === OPENCODE_GO_ID ? undefined : AbortSignal.timeout(5000),
          maxAgeMs
        );
      } catch {
        // Non-fatal background refresh error
      }
    })
  );
}

/**
 * Triggers a non-blocking background quota refresh for the currently active session account.
 */
export async function refreshSessionAccountQuota(
  ctx: ExtensionContext,
  maxAgeMs: number = 0
): Promise<void> {
  if (!isProviderNetworkEnabled()) return;
  let model;
  try {
    model = ctx.model;
  } catch {
    return;
  }
  if (!model) return;

  const balancer = AccountBalancer.getInstance();
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const isGo = model.provider === OPENCODE_GO_ID;
  if (isGo && !isOpenCodeGoEndpoint(model.baseUrl)) return;
  const account = balancer.getSessionAccount(model.provider, sessionId, model.id)
    ?? (isGo ? getOpenCodeGoEnvAccount() : undefined);
  if (!account) {
    if (model.provider === "ollama-cloud") await refreshOllamaFallback();
    else if (model.provider === AGY_USAGE_PROVIDER_ID) await refreshAntigravityQuota(maxAgeMs);
    return;
  }

  const quotaManager = QuotaManager.getInstance();
  try {
    const token = account.provider === "ollama-cloud" && account.apiKey ? account.apiKey : await balancer.ensureFreshToken(account);
    await quotaManager.ensureFreshQuota(
      account,
      token,
      isGo ? undefined : AbortSignal.timeout(5000),
      maxAgeMs
    );
  } catch {
    // Non-fatal background refresh
  }
}
