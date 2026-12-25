import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import { DialogFrame } from "../dialog.ts";
import { createLazyLoader } from "../../lazy-load.ts";
import { monitoring } from "../../tools/web/monitoring-loader.ts";
import type { WebReport } from "./web.ts";
import { AccountBalancer } from "../../accounts/balancer.ts";
import { QuotaManager } from "../../accounts/quota.ts";
import { AccountStore } from "../../accounts/store.ts";
import {
  AGY_QUOTA_CACHE_KEY,
  AGY_USAGE_PROVIDER_ID,
  AGY_USAGE_TIMEOUT_MS,
  clearAntigravityUsageState,
  fetchAntigravityUsage,
  isAntigravityUnconfiguredError,
} from "./antigravity.ts";
import { isAgyInstalled } from "../../tools/antigravity/detect.ts";
import { hasActiveAgyModelsCache } from "../../tools/antigravity/profiles.ts";
import { getExternalProviderTier } from "./external-stats.ts";
import { isGatewayChildProcess } from "../../tools/antigravity/catalog.ts";
import { fetchCodexUsage } from "./codex.ts";
import { fetchCommandCodeUsage } from "./commandcode.ts";
import { fetchKenariUsage } from "./kenari.ts";
import { fetchTokenHarborUsage } from "./tokenharbor.ts";
import { fetchOpenKodoUsage } from "./openkodo.ts";
import { fetchSailUsage } from "./sail.ts";
import { getOpenCodeGoEnvAccount, OPENCODE_GO_ID, OPENCODE_GO_NAME } from "../../providers/opencode-go/credentials.ts";
import { fetchOpenCodeGoUsage } from "./opencode-go.ts";
import { USAGE_TTL_MS as OPENKODO_USAGE_TTL_MS } from "../../providers/openkodo/constants.ts";
import { USAGE_TTL_MS as SAIL_USAGE_TTL_MS } from "../../providers/sail/constants.ts";
import { ALLOWANCE_TTL_MS } from "../../providers/tokenharbor/constants.ts";
import { fetchOllamaCloudUsage, getOllamaCredentialId, getOllamaFallbackAuth } from "./ollama-cloud.ts";
import { fallbackUsageIdentity, usageAccountIdentity } from "./identity.ts";
import { buildUsageLines, formatUsageText } from "./format.ts";
import type { ProviderUsageReport, SessionUsageInfo } from "./types.ts";

function fallbackCacheKey(provider: string, ...parts: string[]): string {
  return `usage-fallback:${provider}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

interface StoredAuthEntry {
  type?: string;
  access?: string;
  refresh?: string;
  expires?: number;
  key?: string;
  projectId?: string;
  email?: string;
  accountId?: string;
}

function isAuthRevocationError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("revoked") ||
    msg.includes("invalid_grant") ||
    msg.includes("unauthorized_client") ||
    msg.includes("token has invalid claims") ||
    msg.includes("token is expired") ||
    msg.includes("authentication_error") ||
    msg.includes("token_revoked") ||
    msg.includes("invalidated oauth token") ||
    msg.includes("authentication failed") ||
    msg.includes("401")
  );
}

function formatUsageErrorMessage(err: unknown, provider: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (isAuthRevocationError(msg)) {
    return `Session expired or revoked (run /login ${provider})`;
  }
  return msg;
}

export interface CollectUsageOptions {
  signal?: AbortSignal;
  sessionId?: string;
  currentProvider?: string;
  currentModelId?: string;
}

export interface CollectUsageResult {
  reports: ProviderUsageReport[];
  sessionInfo?: SessionUsageInfo;
}

/**
 * Loads all configured credentials from ~/.pi/agent/auth.json as fallback.
 */
function loadConfiguredAuth(): Record<string, StoredAuthEntry> {
  const authPath = join(homedir(), ".pi/agent/auth.json");
  if (!existsSync(authPath)) return {};
  try {
    const raw = readFileSync(authPath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, StoredAuthEntry>;
    }
  } catch {
    // Ignore read errors
  }
  return {};
}

/**
 * Fetches usage reports for all active and standby accounts across providers,
 * identifying the account in use for the current session.
 */
export async function collectUsageReports(
  options?: CollectUsageOptions
): Promise<CollectUsageResult> {
  const store = AccountStore.getInstance();
  store.sync();
  const balancer = AccountBalancer.getInstance();
  const reports: ProviderUsageReport[] = [];
  const signal = options?.signal;

  const codexAccounts = store.list("openai-codex");
  const commandcodeAccounts = store.list("commandcode");
  const kenariAccounts = store.list("kenari");
  const tokenHarborAccounts = store.list("tokenharbor");

  // 1. OpenAI Codex multi-account fetch in parallel
  const isCodexActive = options?.currentProvider === "openai-codex";
  const codexPromises: Promise<ProviderUsageReport>[] = [];
  if (codexAccounts.length > 0) {
    const sessionAccount = isCodexActive
      ? balancer.getSessionAccount(
          "openai-codex",
          options?.sessionId,
          options?.currentModelId
        )
      : undefined;
    for (const acc of codexAccounts) {
      if (signal?.aborted) break;
      const isSession = isCodexActive && sessionAccount?.id === acc.id;
      const isCooldown = acc.blockedUntil && acc.blockedUntil > Date.now();
      const mins = isCooldown ? Math.max(1, Math.ceil((acc.blockedUntil! - Date.now()) / 60000)) : 0;
      const label = usageAccountIdentity(acc);

      if (acc.disabledCause) {
        codexPromises.push(
          Promise.resolve({
            providerId: "openai-codex",
            providerName: "OpenAI Codex",
            accountEmail: label,
            accountId: acc.id,
            isSessionAccount: isSession,
            planType: acc.planType,
            cooldownMinutes: isCooldown ? mins : undefined,
            fetchedAt: Date.now(),
            groups: [],
            error: acc.disabledCause,
          })
        );
        continue;
      }

      codexPromises.push(
        (async (): Promise<ProviderUsageReport> => {
          try {
            const token = await balancer.ensureFreshToken(acc);
            const report = { ...await QuotaManager.getInstance().refreshReport(acc.id, () => fetchCodexUsage({
              accessToken: token,
              accountId: acc.accountId,
              email: label,
              refreshToken: acc.refresh,
              signal: AbortSignal.timeout(15000),
            }), 0) };
            report.isSessionAccount = isSession;
            report.accountId = acc.id;
            report.accountEmail = label;
            report.cooldownMinutes = isCooldown ? mins : undefined;
            if (report.error && isAuthRevocationError(report.error)) {
              acc.disabledCause = `Session expired or revoked (run /login openai-codex)`;
              acc.updatedAt = Date.now();
              store.upsert(acc);
              report.error = acc.disabledCause;
            }
            return report;
          } catch (err) {
            return {
              providerId: "openai-codex",
              providerName: "OpenAI Codex",
              accountEmail: label,
              accountId: acc.id,
              isSessionAccount: isSession,
              planType: acc.planType,
              cooldownMinutes: isCooldown ? mins : undefined,
              fetchedAt: Date.now(),
              groups: [],
              error: formatUsageErrorMessage(err, "openai-codex"),
            };
          }
        })()
      );
    }
  } else {
    // Fallback to auth.json
    const authMap = loadConfiguredAuth();
    const codex = authMap["openai-codex"];
    if (codex?.access) {
      codexPromises.push(
        (async (): Promise<ProviderUsageReport> => {
          const report = await QuotaManager.getInstance().refreshReport(
            fallbackCacheKey("openai-codex", codex.access!, codex.accountId || ""),
            () => fetchCodexUsage({ accessToken: codex.access!, accountId: codex.accountId, email: codex.email, refreshToken: codex.refresh, signal: AbortSignal.timeout(15000) }), 0,
          );
          return { ...report, isSessionAccount: isCodexActive };
        })()
      );
    }
  }

  // 2. Command Code multi-account fetch in parallel
  const isCommandCodeActive = options?.currentProvider === "commandcode";
  const commandcodePromises: Promise<ProviderUsageReport>[] = [];
  if (commandcodeAccounts.length > 0) {
    const sessionAccount = isCommandCodeActive
      ? balancer.getSessionAccount(
          "commandcode",
          options?.sessionId,
          options?.currentModelId
        )
      : undefined;
    for (const acc of commandcodeAccounts) {
      if (signal?.aborted) break;
      const isSession = isCommandCodeActive && sessionAccount?.id === acc.id;
      const isCooldown = acc.blockedUntil && acc.blockedUntil > Date.now();
      const mins = isCooldown ? Math.max(1, Math.ceil((acc.blockedUntil! - Date.now()) / 60000)) : 0;
      const label = usageAccountIdentity(acc);

      if (acc.disabledCause) {
        commandcodePromises.push(
          Promise.resolve({
            providerId: "commandcode",
            providerName: "Command Code",
            accountEmail: label,
            accountId: acc.id,
            isSessionAccount: isSession,
            planType: acc.planType,
            cooldownMinutes: isCooldown ? mins : undefined,
            fetchedAt: Date.now(),
            groups: [],
            error: acc.disabledCause,
          })
        );
        continue;
      }

      commandcodePromises.push(
        (async (): Promise<ProviderUsageReport> => {
          try {
            const token = acc.apiKey || (await balancer.ensureFreshToken(acc));
            const report = { ...await QuotaManager.getInstance().refreshReport(acc.id, () => fetchCommandCodeUsage(
              token,
              label,
              AbortSignal.timeout(15000),
              acc.planType
            ), 0) };
            report.isSessionAccount = isSession;
            report.accountId = acc.id;
            report.accountEmail = label;
            report.cooldownMinutes = isCooldown ? mins : undefined;
            if (report.planType && report.planType !== acc.planType) {
              acc.planType = report.planType;
              acc.updatedAt = Date.now();
              store.upsert(acc);
            }
            return report;
          } catch (err) {
            return {
              providerId: "commandcode",
              providerName: "Command Code",
              accountEmail: label,
              accountId: acc.id,
              isSessionAccount: isSession,
              planType: acc.planType,
              cooldownMinutes: isCooldown ? mins : undefined,
              fetchedAt: Date.now(),
              groups: [],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        })()
      );
    }
  } else {
    // Fallback to auth.json or COMMANDCODE_API_KEY
    const authMap = loadConfiguredAuth();
    const ccAuth = authMap["commandcode"];
    const fallbackToken = ccAuth?.key || ccAuth?.access || (ccAuth as any)?.apiKey || process.env.COMMANDCODE_API_KEY;
    if (fallbackToken) {
      commandcodePromises.push(
        (async (): Promise<ProviderUsageReport> => {
          const report = await QuotaManager.getInstance().refreshReport(
            fallbackCacheKey("commandcode", fallbackToken),
            () => fetchCommandCodeUsage(fallbackToken, fallbackUsageIdentity(ccAuth?.email || "default", fallbackToken), AbortSignal.timeout(15000)), 0,
          );
          return { ...report, isSessionAccount: isCommandCodeActive };
        })()
      );
    }
  }

  // 3. Kenari multi-account fetch in parallel
  const isKenariActive = options?.currentProvider === "kenari";
  const kenariPromises: Promise<ProviderUsageReport>[] = [];
  if (kenariAccounts.length > 0) {
    const sessionAccount = isKenariActive
      ? balancer.getSessionAccount(
          "kenari",
          options?.sessionId,
          options?.currentModelId
        )
      : undefined;
    for (const acc of kenariAccounts) {
      if (signal?.aborted) break;
      const isSession = isKenariActive && sessionAccount?.id === acc.id;
      const isCooldown = acc.blockedUntil && acc.blockedUntil > Date.now();
      const mins = isCooldown ? Math.max(1, Math.ceil((acc.blockedUntil! - Date.now()) / 60000)) : 0;
      const label = usageAccountIdentity(acc);

      if (acc.disabledCause) {
        kenariPromises.push(
          Promise.resolve({
            providerId: "kenari",
            providerName: "Kenari",
            accountEmail: label,
            accountId: acc.id,
            isSessionAccount: isSession,
            planType: acc.planType,
            cooldownMinutes: isCooldown ? mins : undefined,
            fetchedAt: Date.now(),
            groups: [],
            error: acc.disabledCause,
          })
        );
        continue;
      }

      kenariPromises.push(
        (async (): Promise<ProviderUsageReport> => {
          try {
            const token = acc.apiKey || (await balancer.ensureFreshToken(acc));
            const report = { ...await QuotaManager.getInstance().refreshReport(acc.id, () => fetchKenariUsage(
              token,
              label,
              AbortSignal.timeout(15000),
              acc.planType
            ), 0) };
            report.isSessionAccount = isSession;
            report.accountId = acc.id;
            report.accountEmail = label;
            report.cooldownMinutes = isCooldown ? mins : undefined;
            if (report.planType && report.planType !== acc.planType) {
              acc.planType = report.planType;
              acc.updatedAt = Date.now();
              store.upsert(acc);
            }
            return report;
          } catch (err) {
            return {
              providerId: "kenari",
              providerName: "Kenari",
              accountEmail: label,
              accountId: acc.id,
              isSessionAccount: isSession,
              planType: acc.planType,
              cooldownMinutes: isCooldown ? mins : undefined,
              fetchedAt: Date.now(),
              groups: [],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        })()
      );
    }
  } else {
    // Fallback to auth.json or KENARI_API_KEY
    const authMap = loadConfiguredAuth();
    const kenariAuth = authMap["kenari"];
    const fallbackToken = kenariAuth?.key || kenariAuth?.access || (kenariAuth as any)?.apiKey || process.env.KENARI_API_KEY;
    if (fallbackToken) {
      kenariPromises.push(
        (async (): Promise<ProviderUsageReport> => {
          const report = await QuotaManager.getInstance().refreshReport(
            fallbackCacheKey("kenari", fallbackToken),
            () => fetchKenariUsage(fallbackToken, fallbackUsageIdentity(kenariAuth?.email || "default", fallbackToken), AbortSignal.timeout(15000)), 0,
          );
          return { ...report, isSessionAccount: isKenariActive };
        })()
      );
    }
  }

  // Read-only API-key allowances; share the one-minute cache with the footer.
  const tokenHarborSession = options?.currentProvider === "tokenharbor"
    ? balancer.getSessionAccount("tokenharbor", options.sessionId, options.currentModelId) : undefined;
  const tokenHarborPromises: Promise<ProviderUsageReport>[] = [];
  for (const account of tokenHarborAccounts) {
    if (signal?.aborted) break;
    tokenHarborPromises.push((async (): Promise<ProviderUsageReport> => {
      const base = {
        providerId: "tokenharbor", providerName: "Token Harbor", accountId: account.id,
        accountEmail: usageAccountIdentity(account), planType: account.planType,
        isSessionAccount: account.id === tokenHarborSession?.id,
        isActiveAccount: account.id === store.getActive("tokenharbor")?.id,
        cooldownMinutes: account.blockedUntil && account.blockedUntil > Date.now()
          ? Math.max(1, Math.ceil((account.blockedUntil - Date.now()) / 60_000)) : undefined,
      };
      if (account.disabledCause) return { ...base, fetchedAt: Date.now(), groups: [], error: account.disabledCause };
      const token = account.apiKey || account.access || "";
      const report = await QuotaManager.getInstance().refreshReport(account.id,
        () => fetchTokenHarborUsage(token, base.accountEmail, signal, account.planType), ALLOWANCE_TTL_MS);
      if (!report.error && report.planType !== account.planType) {
        account.planType = report.planType;
        account.updatedAt = Date.now();
        store.upsert(account);
      }
      return { ...report, ...base, planType: report.planType };
    })());
  }

  const openKodoSession = options?.currentProvider === "openkodo"
    ? balancer.getSessionAccount("openkodo", options.sessionId, options.currentModelId) : undefined;
  const openKodoPromises: Promise<ProviderUsageReport>[] = [];
  for (const account of store.list("openkodo")) {
    if (signal?.aborted) break;
    openKodoPromises.push((async (): Promise<ProviderUsageReport> => {
      const base = {
        providerId: "openkodo", providerName: "OpenKodo", accountId: account.id,
        accountEmail: usageAccountIdentity(account), isSessionAccount: account.id === openKodoSession?.id,
        isActiveAccount: account.id === store.getActive("openkodo")?.id,
      };
      if (account.disabledCause) return { ...base, fetchedAt: Date.now(), groups: [], error: account.disabledCause };
      const report = await QuotaManager.getInstance().refreshReport(account.id,
        () => fetchOpenKodoUsage(account.apiKey || "", base.accountEmail, signal), OPENKODO_USAGE_TTL_MS);
      if (!report.error && report.planType !== account.planType) {
        account.planType = report.planType;
        account.updatedAt = Date.now();
        store.upsert(account);
      }
      return { ...report, ...base, planType: report.planType };
    })());
  }

  const sailSession = options?.currentProvider === "sail"
    ? balancer.getSessionAccount("sail", options.sessionId, options.currentModelId) : undefined;
  const sailPromises: Promise<ProviderUsageReport>[] = [];
  for (const account of store.list("sail")) {
    if (signal?.aborted) break;
    sailPromises.push((async (): Promise<ProviderUsageReport> => {
      const base = {
        providerId: "sail",
        providerName: "Sail Research",
        accountId: account.id,
        accountEmail: usageAccountIdentity(account),
        isSessionAccount: account.id === sailSession?.id,
        isActiveAccount: account.id === store.getActive("sail")?.id,
        cooldownMinutes: account.blockedUntil && account.blockedUntil > Date.now()
          ? Math.max(1, Math.ceil((account.blockedUntil - Date.now()) / 60_000)) : undefined,
      };
      if (account.disabledCause) return { ...base, fetchedAt: Date.now(), groups: [], error: account.disabledCause };
      const report = await QuotaManager.getInstance().refreshReport(
        account.id,
        () => fetchSailUsage(account.apiKey || "", base.accountEmail, signal),
        SAIL_USAGE_TTL_MS,
      );
      return { ...report, ...base };
    })());
  }

  const openCodeGoAccounts = store.list(OPENCODE_GO_ID);
  const openCodeGoActive = store.getActive(OPENCODE_GO_ID) ?? getOpenCodeGoEnvAccount();
  if (openCodeGoAccounts.length === 0 && openCodeGoActive) openCodeGoAccounts.push(openCodeGoActive);
  const openCodeGoSession = options?.currentProvider === OPENCODE_GO_ID
    ? balancer.getSessionAccount(OPENCODE_GO_ID, options.sessionId, options.currentModelId) ?? openCodeGoActive
    : undefined;
  const openCodeGoPromises = signal?.aborted ? [] : openCodeGoAccounts.map(async (account): Promise<ProviderUsageReport> => {
    const accountEmail = usageAccountIdentity(account);
    const status = {
      accountEmail, accountId: account.id,
      isSessionAccount: account.id === openCodeGoSession?.id,
      isActiveAccount: account.id === openCodeGoActive?.id,
      cooldownMinutes: account.blockedUntil && account.blockedUntil > Date.now()
        ? Math.ceil((account.blockedUntil - Date.now()) / 60_000) : undefined,
    };
    if (!account.apiKey || account.disabledCause) return {
      ...status, providerId: OPENCODE_GO_ID, providerName: OPENCODE_GO_NAME,
      fetchedAt: Date.now(), groups: [], error: account.disabledCause ?? "No API key configured.",
    };
    const report = await QuotaManager.getInstance().refreshReport(account.id,
      () => fetchOpenCodeGoUsage(account.apiKey!, accountEmail, signal), 0);
    return { ...report, ...status };
  });

  // Ollama's balance endpoint recommends polling no more often than once a minute.
  const ollamaAccounts = store.list("ollama-cloud");
  const isOllamaActive = options?.currentProvider === "ollama-cloud";
  const ollamaPromises: Promise<ProviderUsageReport>[] = [];
  if (ollamaAccounts.length) {
    const sessionAccount = isOllamaActive ? balancer.getSessionAccount("ollama-cloud", options?.sessionId, options?.currentModelId) : undefined;
    for (const acc of ollamaAccounts) {
      if (signal?.aborted) break;
      const label = usageAccountIdentity(acc);
      const isSession = isOllamaActive && sessionAccount?.id === acc.id;
      ollamaPromises.push((async () => {
        const base: ProviderUsageReport = { providerId: "ollama-cloud", providerName: "Ollama Cloud", accountEmail: label, accountId: acc.id, isSessionAccount: isSession, fetchedAt: Date.now(), groups: [] };
        if (acc.blockedUntil && acc.blockedUntil > Date.now()) base.cooldownMinutes = Math.max(1, Math.ceil((acc.blockedUntil - Date.now()) / 60000));
        if (acc.disabledCause) return { ...base, error: acc.disabledCause };
        try {
          const token = acc.apiKey || await balancer.ensureFreshToken(acc);
          const quota = QuotaManager.getInstance();
          const report = await quota.refreshReport(acc.id, () => fetchOllamaCloudUsage(token, label, AbortSignal.timeout(15000)), 60_000);
          return { ...report, accountEmail: label, accountId: acc.id, isSessionAccount: isSession, cooldownMinutes: base.cooldownMinutes };
        } catch {
          return { ...base, error: "Unable to access Ollama Cloud credentials" };
        }
      })());
    }
  } else {
    const auth = getOllamaFallbackAuth();
    if (auth) ollamaPromises.push(QuotaManager.getInstance().refreshReport(
      `ollama-cloud-fallback:${getOllamaCredentialId(auth.token)}`,
      () => fetchOllamaCloudUsage(auth.token, fallbackUsageIdentity(auth.label, auth.token), AbortSignal.timeout(15000)), 60_000,
    ).then(report => ({ ...report, isSessionAccount: isOllamaActive })));
  }

  // Antigravity runs through the local `agy` CLI rather than AccountStore.
  // Skip inside Discord/WhatsApp gateway children (Antigravity is disabled there per ToS §6(c)).
  // Hide the section entirely when the CLI is not installed, even if stale caches remain.
  const isAntigravityActive = options?.currentProvider === AGY_USAGE_PROVIDER_ID;
  const agyInstalled = isAgyInstalled();
  if (!agyInstalled && !isGatewayChildProcess()) clearAntigravityUsageState();
  const antigravityPromise = signal?.aborted || isGatewayChildProcess() || !agyInstalled ? undefined : (async (): Promise<ProviderUsageReport | undefined> => {
    const quota = QuotaManager.getInstance();
    const hadCached = Boolean(quota.getReport(AGY_QUOTA_CACHE_KEY));
    const hasModelsCache = hasActiveAgyModelsCache();
    const report = await quota.refreshReport(
      AGY_QUOTA_CACHE_KEY,
      () => fetchAntigravityUsage(AbortSignal.timeout(AGY_USAGE_TIMEOUT_MS)),
      0,
    );
    if (!isAntigravityActive && !hadCached && !hasModelsCache && report.groups.length === 0 && isAntigravityUnconfiguredError(report.error)) {
      return undefined;
    }
    const tier = getExternalProviderTier(AGY_USAGE_PROVIDER_ID);
    return {
      ...report,
      isSessionAccount: isAntigravityActive,
      planType: report.planType ?? tier,
    };
  })();

  // Await all provider account queries concurrently
  const settled = await Promise.allSettled([
    ...(antigravityPromise ? [antigravityPromise] : []),
    ...codexPromises,
    ...commandcodePromises,
    ...kenariPromises,
    ...tokenHarborPromises,
    ...openKodoPromises,
    ...sailPromises,
    ...openCodeGoPromises,
    ...ollamaPromises,
  ]);
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) {
      reports.push(s.value);
    }
  }

  // Compute active session account info
  let sessionInfo: SessionUsageInfo | undefined;
  if (options?.currentProvider) {
    const account = balancer.getSessionAccount(
      options.currentProvider,
      options.sessionId,
      options.currentModelId
    );
    sessionInfo = {
      sessionId: options.sessionId,
      providerId: options.currentProvider,
      modelId: options.currentModelId,
      accountEmail: reports.find((report) => report.isSessionAccount && report.providerId === options.currentProvider)?.accountEmail || (account ? usageAccountIdentity(account) : undefined),
      accountId: (options.currentProvider === OPENCODE_GO_ID ? openCodeGoSession : account)?.id,
    };
  }

  return { reports, sessionInfo };
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function formatKeyHint(theme: any, key: string, label: string): string {
  const dim = theme?.fg ? theme.fg("dim", key) : `\x1b[2m${key}\x1b[22m`;
  const muted = theme?.fg ? theme.fg("muted", ` ${label}`) : `\x1b[90m ${label}\x1b[39m`;
  return `${dim}${muted}`;
}

const webUsage = createLazyLoader(() => import("./web.ts"));
type UsageTab = "models" | "web";
interface TabState {
  pending?: boolean;
  fetchedAt?: number;
  error?: string;
}

export interface UsageViewerOptions {
  tab?: UsageTab;
  sessionId?: string;
  currentProvider?: string;
  currentModelId?: string;
}

/**
 * Height-bounded dialog rendering provider quotas and rate limits
 * with live in-place refresh, keyboard scrolling, and native Pi visual hierarchy.
 */
export class UsageViewerComponent implements Component {
  private tui: TUI;
  private theme: any;
  private keybindings?: any;
  private onDone: (action?: "configure") => void;
  private options: UsageViewerOptions;

  private tab: UsageTab;
  private states: Record<UsageTab, TabState> = { models: {}, web: {} };
  private webReports: WebReport[] = [];
  private reports: ProviderUsageReport[] = [];
  private sessionInfo?: SessionUsageInfo;
  private frameIndex = 0;
  private spinnerTimer?: NodeJS.Timeout;
  private ageTimer?: NodeJS.Timeout;
  private abortController = new AbortController();
  private frame: DialogFrame;

  constructor(
    tui: TUI,
    theme: any,
    keybindings: any,
    onDone: (action?: "configure") => void,
    options: UsageViewerOptions
  ) {
    this.tui = tui;
    this.theme = theme;
    this.frame = new DialogFrame(tui, theme);
    this.keybindings = keybindings;
    this.onDone = onDone;
    this.options = options;

    this.tab = options.tab ?? "models";
    void this.fetchReports();
  }

  private startSpinner(): void {
    if (this.spinnerTimer) return;
    this.spinnerTimer = setInterval(() => {
      this.frameIndex = (this.frameIndex + 1) % SPINNER_FRAMES.length;
      this.tui.requestRender();
    }, 80);
    this.spinnerTimer.unref?.();
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  private startAgeTimer(): void {
    if (this.ageTimer) return;
    this.ageTimer = setInterval(() => {
      this.tui.requestRender();
    }, 1000);
    this.ageTimer.unref?.();
  }

  private stopAgeTimer(): void {
    if (this.ageTimer) {
      clearInterval(this.ageTimer);
      this.ageTimer = undefined;
    }
  }

  dispose(): void {
    this.abortController.abort();
    this.stopSpinner();
    this.stopAgeTimer();
  }

  private updateView(): void {
    if (this.states[this.tab].pending) {
      this.stopAgeTimer();
      this.startSpinner();
    } else {
      this.stopSpinner();
      this.startAgeTimer();
    }
    this.tui.requestRender();
  }

  private async fetchReports(refresh = false): Promise<void> {
    const tab = this.tab;
    const state = this.states[tab];
    if (state.pending || (!refresh && (state.fetchedAt || state.error))) return;
    state.pending = true;
    state.error = undefined;
    this.updateView();
    const { signal } = this.abortController;
    try {
      if (tab === "web") {
        const { collectWebUsage } = await webUsage.load();
        if (!signal.aborted) this.webReports = await collectWebUsage(signal, refresh);
      } else {
        const res = await collectUsageReports({ ...this.options, signal });
        this.reports = res.reports;
        this.sessionInfo = res.sessionInfo;
      }
      state.fetchedAt = Date.now();
    } catch {
      state.error = "Failed to load usage. Press r to retry.";
    } finally {
      state.pending = false;
      if (!signal.aborted && this.tab === tab) this.updateView();
    }
  }

  private scrollBy(delta: number): void {
    this.frame.scrollBy(delta);
  }

  invalidate(): void {}

  handleInput(data: string): boolean {
    if (
      matchesKey(data, "enter") ||
      matchesKey(data, "escape") ||
      matchesKey(data, "esc") ||
      data === "q" ||
      data === "\x1b" ||
      data === "\x03" ||
      (this.keybindings &&
        typeof this.keybindings.matches === "function" &&
        (this.keybindings.matches(data, "app.interrupt") ||
          this.keybindings.matches(data, "app.clear") ||
          this.keybindings.matches(data, "tui.select.cancel") ||
          this.keybindings.matches(data, "cancel")))
    ) {
      this.dispose();
      this.onDone();
      return true;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.tab = this.tab === "models" ? "web" : "models";
      this.frame.resetScroll();
      this.updateView();
      void this.fetchReports();
      return true;
    }

    if (this.tab === "web" && data.toLowerCase() === "c") {
      this.dispose();
      this.onDone("configure");
      return true;
    }

    if (data.toLowerCase() === "r") {
      void this.fetchReports(true);
      return true;
    }

    // Navigation & scrolling
    if (matchesKey(data, "up") || data.toLowerCase() === "k") {
      this.scrollBy(-1);
      return true;
    }

    if (matchesKey(data, "down") || data.toLowerCase() === "j") {
      this.scrollBy(1);
      return true;
    }

    if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
      this.scrollBy(-this.frame.bodyHeight);
      return true;
    }

    if (
      matchesKey(data, "pageDown") ||
      matchesKey(data, "ctrl+d") ||
      matchesKey(data, "space")
    ) {
      this.scrollBy(this.frame.bodyHeight);
      return true;
    }

    if (matchesKey(data, "home") || data === "g") {
      this.frame.scrollTo(0);
      return true;
    }

    if (matchesKey(data, "end") || data === "G") {
      this.frame.scrollTo(Number.MAX_SAFE_INTEGER);
      return true;
    }

    return false;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.frame.handleMouse(event);
  }

  render(width: number): string[] {
    const accentFn = (s: string) => (this.theme?.fg ? this.theme.fg("accent", s) : s);
    const dimFn = (s: string) => (this.theme?.fg ? this.theme.fg("dim", s) : s);

    const web = this.tab === "web";
    const { pending, fetchedAt, error } = this.states[this.tab];
    const compact = width < 35;
    const tabLabel = (tab: UsageTab, label: string): string =>
      tab === this.tab ? accentFn(compact ? `[${label}]` : `[ ${label} ]`) : dimFn(label);
    const titleText = compact
      ? `${tabLabel("models", "Models")}  ${tabLabel("web", "Web")}`
      : `Usage   ${tabLabel("models", "Models")}   ${tabLabel("web", "Web Providers")}`;
    let rightBadge = "";
    if (pending && !fetchedAt) {
      const spinner = accentFn(SPINNER_FRAMES[this.frameIndex]);
      rightBadge = `${spinner} fetching...`;
    } else if (pending) {
      const spinner = accentFn(SPINNER_FRAMES[this.frameIndex]);
      rightBadge = `${spinner} refreshing...`;
    } else if (fetchedAt) {
      const ageMs = Math.max(0, Date.now() - fetchedAt);
      const ageSec = Math.floor(ageMs / 1000);
      let ageStr: string;
      if (ageSec < 1) {
        ageStr = "just now";
      } else if (ageSec < 60) {
        ageStr = `${ageSec}s ago`;
      } else {
        const mins = Math.floor(ageSec / 60);
        const secs = ageSec % 60;
        ageStr = secs > 0 ? `${mins}m ${secs}s ago` : `${mins}m ago`;
      }
      rightBadge = `${web ? "checked" : "fetched"} ${ageStr}`;
    }

    const lines: string[] = [];
    const availableHeight = Math.max(1, this.frame.maxHeight - (this.frame.maxHeight >= 8 ? 6 : 3));

    if (error) lines.push(`  ${this.theme?.fg ? this.theme.fg("error", error) : error}`);
    if (!fetchedAt) {
      if (pending) lines.push(`  ${dimFn(web ? "Fetching web provider usage..." : "Fetching provider quotas across configured accounts...")}`);
    } else if (web) {
      lines.push(...webUsage.peek()!.formatWebUsage(this.webReports, width, this.theme, availableHeight));
    } else if (this.reports.length === 0) {
      lines.push(
        `  ${this.theme?.fg ? this.theme.fg("warning", "No active provider accounts found to report usage for.") : "No active provider accounts found to report usage for."}`
      );
    } else {
      const allContentLines = buildUsageLines(this.reports, {
        sessionInfo: this.sessionInfo,
        availableWidth: width,
        availableHeight,
        theme: this.theme,
        now: Date.now(),
      });

      lines.push(...allContentLines);
    }

    const hints = [formatKeyHint(this.theme, "Tab", "switch")];
    if (web) hints.push(formatKeyHint(this.theme, "c", "configure"));
    if (!pending) hints.push(formatKeyHint(this.theme, "r", error ? "retry" : "refresh"));
    hints.push(formatKeyHint(this.theme, "Esc", "close"));
    return this.frame.render(width, {
      title: titleText,
      metadata: rightBadge,
      content: lines,
      hints,
      scrollKeys: "↑↓",
    });
  }
}

/**
 * Renders the usage breakdown in a bounded TUI dialog with in-modal loading state.
 */
async function showUsageTui(ctx: ExtensionCommandContext, tab: UsageTab): Promise<void> {
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const currentModel = ctx.model;
  const currentProvider = currentModel?.provider;
  const currentModelId = currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined;

  while (!ctx.signal?.aborted) {
    const action = await ctx.ui.custom<"configure" | undefined>((tui, theme, kb, done) =>
      new UsageViewerComponent(tui, theme, kb, done, { tab, sessionId, currentProvider, currentModelId })
    );
    if (action !== "configure") return;
    tab = "web";
    try {
      await (await monitoring.load()).configureMonitoring(ctx);
    } catch {
      ctx.ui.notify("Could not configure web usage monitoring.", "error");
    }
  }
}

export async function handleUsageCommand(ctx: ExtensionCommandContext, tab: UsageTab = "models"): Promise<void> {
  if (ctx.hasUI && ctx.mode === "tui") {
    await showUsageTui(ctx, tab);
  } else if (tab === "web") {
    try {
      const { collectWebUsage, formatWebUsage } = await webUsage.load();
      console.log(formatWebUsage(await collectWebUsage(ctx.signal), process.stdout.columns || 120).join("\n"));
    } catch {
      console.error("Failed to fetch web usage reports.");
    }
  } else {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const currentModel = ctx.model;
    const currentProvider = currentModel?.provider;
    const currentModelId = currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined;

    try {
      const result = await collectUsageReports({
        signal: ctx.signal,
        sessionId,
        currentProvider,
        currentModelId,
      });
      if (result.reports.length === 0) {
        console.log("No active provider accounts found to report usage for.");
        return;
      }
      const text = formatUsageText(result.reports, {
        sessionInfo: result.sessionInfo,
        availableWidth: process.stdout.columns || 120,
      });
      console.log(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Failed to fetch usage reports: ${msg}`);
    }
  }
}
