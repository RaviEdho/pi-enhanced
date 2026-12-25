import { spawn } from "node:child_process";
import { QuotaManager } from "../../accounts/quota.ts";
import { isProviderNetworkEnabled } from "../../providers/network.ts";
import { resolveAgyCommand } from "../../tools/antigravity/detect.ts";
import { getActiveAgyUsageIdentity, getAgyCliEnv } from "../../tools/antigravity/profiles.ts";
import { clearExternalProviderTier } from "./external-stats.ts";
import type { ProviderUsageReport, QuotaBucket, QuotaGroup } from "./types.ts";
import { normalizeWindowToken, QUOTA_WINDOW, quotaWindowLabel, quotaWindowSeconds } from "./windows.ts";

export const AGY_USAGE_PROVIDER_ID = "google-antigravity";
export const AGY_USAGE_PROVIDER_NAME = "Google Antigravity";
export const AGY_USAGE_IDENTITY = "agy";
export const AGY_QUOTA_CACHE_KEY = "google-antigravity:agy";
export const AGY_USAGE_TIMEOUT_MS = 15_000;
export const AGY_FOOTER_CACHE_TTL_MS = 60_000;

interface RawAgyUsageBucket {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawAgyUsageGroup {
  name?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface RawAgyUsageEnvelope {
  status?: unknown;
  error?: unknown;
  command?: {
    name?: unknown;
    error?: unknown;
    data?: {
      description?: unknown;
      groups?: unknown;
    };
  };
}

let lastFailure: ProviderUsageReport | undefined;
let failureGeneration = 0;

/** Latest transient Antigravity usage error, kept in memory so the footer does not spin forever. */
export function getAntigravityUsageFailure(): ProviderUsageReport | undefined {
  return lastFailure;
}

/** Clear cached transient failure state (primarily for tests/shutdown/login). */
export function clearAntigravityUsageFailure(): void {
  failureGeneration += 1;
  lastFailure = undefined;
}

/** Record an explicit signed-out state so the footer stops showing stale usage or loading dots after logout. */
export function markAntigravityUsageSignedOut(): void {
  failureGeneration += 1;
  lastFailure = {
    providerId: AGY_USAGE_PROVIDER_ID,
    providerName: AGY_USAGE_PROVIDER_NAME,
    accountEmail: getActiveAgyUsageIdentity(),
    fetchedAt: Date.now(),
    groups: [],
    error: "Antigravity CLI is not signed in (run `agy` to authenticate).",
  };
}

/** Drop cached Antigravity quota report, tier, and transient failure state on auth changes. */
export function clearAntigravityUsageState(options?: { signedOut?: boolean }): void {
  QuotaManager.getInstance().clearReport(AGY_QUOTA_CACHE_KEY);
  clearExternalProviderTier(AGY_USAGE_PROVIDER_ID);
  if (options?.signedOut) {
    markAntigravityUsageSignedOut();
  } else {
    clearAntigravityUsageFailure();
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatBucketDisplayName(
  bucketId: string,
  rawName: string | undefined,
  groupName: string | undefined,
  window: string,
): string {
  if (bucketId === "gemini-weekly") return "Gemini (Weekly)";
  if (bucketId === "gemini-5h") return "Gemini (5-Hour)";
  if (bucketId === "3p-weekly") return "Claude & GPT (Weekly)";
  if (bucketId === "3p-5h") return "Claude & GPT (5-Hour)";

  const windowLabel = window !== QUOTA_WINDOW.default ? quotaWindowLabel(window) : "";
  if (groupName && windowLabel) {
    const prefix = groupName.replace(/\s+Models$/i, "").trim();
    if (prefix) return `${prefix} (${windowLabel})`;
  }
  if (rawName) {
    const cleaned = rawName.replace(/\s+Limit\s+Remaining$/i, "").trim();
    if (cleaned) return cleaned;
  }
  return bucketId || "Quota";
}

function sanitizeErrorMessage(raw: string | undefined): string {
  const text = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "Antigravity quota check failed.";
  if (/auth|login|sign.?in|credential|unauthenticated|unauthorized|401|403/i.test(text)) {
    return "Antigravity CLI is not signed in (run `agy` to authenticate).";
  }
  if (/network|timeout|timed out|econn|enotfound|fetch|unavailable/i.test(text)) {
    return "Antigravity quota check failed (network error or timeout).";
  }
  // Never surface raw local paths or potential identity material from CLI output.
  if (/[/\\]|~/.test(text) || text.length > 160) {
    return "Antigravity quota check failed.";
  }
  return text;
}

function parseJsonEnvelope(stdout: string): RawAgyUsageEnvelope | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as RawAgyUsageEnvelope)
      : undefined;
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as RawAgyUsageEnvelope;
        }
      } catch {
        // Keep scanning earlier lines.
      }
    }
    return undefined;
  }
}

/**
 * Parse the structured `agy usage --json` / `agy -p "/usage" --output-format json` payload.
 * Fails closed (`report.error` set) when the command envelope is absent or unrecognized.
 */
export function parseAntigravityUsagePayload(
  payload: unknown,
  fetchedAt = Date.now(),
  accountEmail = getActiveAgyUsageIdentity(),
): ProviderUsageReport {
  const base: ProviderUsageReport = {
    providerId: AGY_USAGE_PROVIDER_ID,
    providerName: AGY_USAGE_PROVIDER_NAME,
    accountEmail,
    fetchedAt,
    groups: [],
  };

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ...base, error: "Antigravity CLI returned an unrecognized /usage response." };
  }

  const envelope = payload as RawAgyUsageEnvelope;
  const status = asNonEmptyString(envelope.status);
  if (status && status.toUpperCase() !== "SUCCESS") {
    const rawErr = asNonEmptyString(envelope.error) ?? asNonEmptyString(envelope.command?.error);
    return { ...base, error: sanitizeErrorMessage(rawErr) };
  }

  const command = envelope.command;
  if (!command || typeof command !== "object" || command.name !== "usage") {
    return { ...base, error: "Antigravity CLI returned an unrecognized /usage response." };
  }

  const data = command.data;
  if (!data || typeof data !== "object" || !Array.isArray(data.groups)) {
    return { ...base, error: "Antigravity CLI returned an unrecognized /usage response." };
  }

  const groups: QuotaGroup[] = [];
  for (const rawGroup of data.groups) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const g = rawGroup as RawAgyUsageGroup;
    const groupName = asNonEmptyString(g.name) ?? "Models";
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: QuotaBucket[] = [];

    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const b = rawBucket as RawAgyUsageBucket;
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
        continue;
      }

      const remainingFraction = Math.max(0, Math.min(1, b.remaining_fraction));
      const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
      const bucketId = asNonEmptyString(b.id) ?? "default";
      const rawName = asNonEmptyString(b.name);
      const window = normalizeWindowToken(typeof b.window === "string" ? b.window : undefined);
      const resolvedSeconds = quotaWindowSeconds(window);
      const windowSeconds = resolvedSeconds > 0 ? resolvedSeconds : undefined;
      const rawReset = asNonEmptyString(b.reset_time);
      const resetTime = rawReset && Number.isFinite(Date.parse(rawReset)) ? rawReset : undefined;

      buckets.push({
        bucketId,
        displayName: formatBucketDisplayName(bucketId, rawName, groupName, window),
        window,
        windowSeconds,
        remainingFraction,
        usedFraction,
        resetTime,
        description: asNonEmptyString(b.description),
      });
    }

    if (buckets.length > 0) {
      groups.push({
        displayName: groupName,
        description: asNonEmptyString(g.description),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return {
      ...base,
      quotaUnavailableReason: "Antigravity did not report any quota buckets.",
    };
  }

  return { ...base, groups };
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  notFound: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function runAgyCommand(command: string, args: string[], signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let notFound = false;
    let timedOut = false;
    let aborted = false;

    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", notFound: false, timedOut: false, aborted: true });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: getAgyCliEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        notFound: code === "ENOENT",
        timedOut: false,
        aborted: false,
      });
      return;
    }

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, notFound, timedOut, aborted });
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 300).unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
      finish(null);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish(null);
    }, AGY_USAGE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error?.code === "ENOENT") notFound = true;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

function isUnsupportedUsageSubcommand(result: ExecResult): boolean {
  if (result.code === 0 || result.notFound || result.timedOut || result.aborted) return false;
  if (parseJsonEnvelope(result.stdout)) return false;
  const combined = `${result.stdout}\n${result.stderr}`;
  return /unknown command|usage of agy|no help topic/i.test(combined);
}

/** Whether an error indicates the CLI is absent or unauthenticated (for hiding unconfigured entries). */
export function isAntigravityUnconfiguredError(error: string | undefined): boolean {
  if (!error) return false;
  return /was not found|not signed in/i.test(error);
}

/**
 * Fetch Antigravity quota buckets via the sanctioned `agy usage --json` interface,
 * falling back to `agy -p "/usage" --output-format json` on older CLI builds.
 */
export async function fetchAntigravityUsage(signal?: AbortSignal): Promise<ProviderUsageReport> {
  const generation = failureGeneration;
  const base: ProviderUsageReport = {
    providerId: AGY_USAGE_PROVIDER_ID,
    providerName: AGY_USAGE_PROVIDER_NAME,
    accountEmail: getActiveAgyUsageIdentity(),
    fetchedAt: Date.now(),
    groups: [],
  };

  const fail = (error: string): ProviderUsageReport => {
    const report = { ...base, fetchedAt: Date.now(), error };
    if (!signal?.aborted && generation === failureGeneration) lastFailure = report;
    return report;
  };

  if (!isProviderNetworkEnabled()) {
    return fail("Quota lookup is disabled in offline mode.");
  }

  const command = resolveAgyCommand();
  let result = await runAgyCommand(command, ["usage", "--json"], signal);
  if (isUnsupportedUsageSubcommand(result)) {
    result = await runAgyCommand(command, ["-p", "/usage", "--output-format", "json"], signal);
  }

  if (result.aborted) {
    return { ...base, fetchedAt: Date.now(), error: "Quota check cancelled." };
  }
  if (result.notFound) {
    return fail("Antigravity CLI ('agy') was not found.");
  }
  if (result.timedOut) {
    return fail("Antigravity quota lookup timed out.");
  }

  const parsed = parseJsonEnvelope(result.stdout);
  if (parsed) {
    const report = parseAntigravityUsagePayload(parsed);
    if (!report.error) {
      if (generation === failureGeneration) lastFailure = undefined;
      return report;
    }
    if (!signal?.aborted && generation === failureGeneration) lastFailure = report;
    return report;
  }

  // Classify stderr in memory without exposing raw stderr (can contain paths/identity).
  return fail(sanitizeErrorMessage(result.stderr || result.stdout));
}

/** Force an immediate Antigravity quota fetch into QuotaManager (bypassing cache TTL). */
export async function refreshAntigravityUsageNow(signal?: AbortSignal): Promise<ProviderUsageReport | undefined> {
  if (!isProviderNetworkEnabled()) {
    clearAntigravityUsageFailure();
    return undefined;
  }
  const timeoutSignal = AbortSignal.timeout(AGY_USAGE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  return QuotaManager.getInstance().refreshReport(
    AGY_QUOTA_CACHE_KEY,
    () => fetchAntigravityUsage(combinedSignal),
    0,
  );
}
