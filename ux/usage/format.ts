import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { EnhancedSettingsStore } from "../settings/store.ts";
import type { QuotaBarMode } from "../settings/types.ts";
import type { ProviderUsageReport, SessionUsageInfo } from "./types.ts";
import { balanceDisplayValue, bucketDisplayFraction, bucketDurationForOrdering, bucketTimeElapsed, hasValidReset, isValueBucket } from "./buckets.ts";
export { computeTimeElapsedFraction } from "./timing.ts";

/**
 * Pluggable theme interface compatible with Pi's active theme or fallback ANSI formatting.
 */
export interface UsageTheme {
  fg(name: string, text: string): string;
  bold(text: string): string;
  dim?(text: string): string;
}

/**
 * Creates a default ANSI-based theme for non-TUI CLI environments.
 */
export function createDefaultCliTheme(colorize = true): UsageTheme {
  if (!colorize) {
    return {
      fg: (_name, text) => text,
      bold: (text) => text,
      dim: (text) => text,
    };
  }
  return {
    fg: (name, text) => {
      switch (name) {
        case "accent":
          return `\x1b[36m${text}\x1b[39m`;
        case "success":
        case "userMessageText":
          return `\x1b[32m${text}\x1b[39m`;
        case "customMessageLabel":
          return `\x1b[35m${text}\x1b[39m`;
        case "warning":
          return `\x1b[33m${text}\x1b[39m`;
        case "error":
          return `\x1b[31m${text}\x1b[39m`;
        case "dim":
          return `\x1b[2m${text}\x1b[22m`;
        case "muted":
          return `\x1b[90m${text}\x1b[39m`;
        case "border":
          return `\x1b[90m${text}\x1b[39m`;
        default:
          return text;
      }
    },
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    dim: (text) => `\x1b[2m${text}\x1b[22m`,
  };
}

/**
 * Formats an ISO 8601 timestamp into a compact relative string like "1d22h", "3h46m", or "12m".
 */
export function formatRelativeTime(isoString?: string, now = Date.now()): string {
  if (!isoString) return "unknown";
  const target = new Date(isoString).getTime();
  const diffMs = Math.max(0, target - now);
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${minutes}m`;
}

/**
 * Creates a block progress bar like ████████░░░░┃░░░░░░░░░░░░░
 * with a vertical bar ┃ indicating reset-cycle pace progress.
 *
 * In `"remaining"` mode (default), `fraction` is remaining quota (100% → 0%) and
 * `┃` tracks remaining time (`1 - timeElapsedFraction`).
 * In `"used"` mode, `fraction` is used quota (0% → 100%) and `┃` tracks elapsed time.
 *
 * Fully supports Pi's native semantic theme or unstyled plain text.
 */
import { makeProgressBar } from "./bar.ts";
export { makeProgressBar };

export interface FormatUsageOptions {
  now?: number;
  sessionInfo?: SessionUsageInfo;
  colorize?: boolean;
  availableWidth?: number;
  /** Body rows available before providers flow into the next column. */
  availableHeight?: number;
  theme?: UsageTheme;
  quotaBarMode?: QuotaBarMode;
}

function formatAccountBadge(
  report: ProviderUsageReport,
  theme: UsageTheme,
  indentCount = 4
): string {
  const accent = (s: string) => theme.fg("accent", s);
  const dim = (s: string) => (theme.dim ? theme.dim(s) : theme.fg("dim", s));
  const bold = (s: string) => theme.bold(s);
  const warning = (s: string) => theme.fg("warning", s);

  const isSession = !!report.isSessionAccount;
  const bullet = isSession ? accent("●") : dim("○");

  const rawEmail = report.accountEmail || report.accountId || "account";
  const cleanEmail = rawEmail.replace(/\s*\[COOLDOWN[^\]]*\]/gi, "").trim();
  const emailStyled = isSession ? bold(accent(cleanEmail)) : cleanEmail;

  const badges: string[] = [];
  if (isSession) {
    badges.push(accent("[in use]"));
  }

  const cooldownMins =
    report.cooldownMinutes ??
    (rawEmail.match(/\[COOLDOWN\s*~?(\d+)m\]/i)?.[1]
      ? parseInt(rawEmail.match(/\[COOLDOWN\s*~?(\d+)m\]/i)![1], 10)
      : undefined);
  if (cooldownMins && cooldownMins > 0) {
    badges.push(warning(`[cooldown ~${cooldownMins}m]`));
  }

  if (report.planType) {
    badges.push(dim(`· ${report.planType.toLowerCase()}`));
  }

  if (report.resetCredits && report.resetCredits > 0) {
    badges.push(
      warning(`· ✦ ${report.resetCredits} reset${report.resetCredits === 1 ? "" : "s"}`)
    );
  }

  const badgeStr = badges.length > 0 ? " " + badges.join(" ") : "";
  const indent = indentCount > 0 ? " ".repeat(indentCount) : "";
  return `${indent}${bullet} ${emailStyled}${badgeStr}`;
}

function formatBucketEntry(
  report: ProviderUsageReport,
  bucket: import("./types.ts").QuotaBucket | undefined,
  barWidth: number,
  now: number,
  theme: UsageTheme,
  quotaBarMode: QuotaBarMode
): { bar: string; metric: string; full: string; visibleLen: number } {
  if (!bucket) {
    return { bar: "", metric: "", full: "", visibleLen: 0 };
  }

  const dim = (s: string) => (theme.dim ? theme.dim(s) : theme.fg("dim", s));
  const warning = (s: string) => theme.fg("warning", s);
  const error = (s: string) => theme.fg("error", s);

  // Value buckets (balances, credits, coupons) carry no consumed fraction, so a
  // progress bar would always render as an untouched `100% · ready` window.
  // Show the amount as plain text instead.
  if (isValueBucket(bucket)) {
    const valueText = balanceDisplayValue(bucket) || "—";
    const resetSuffix =
      hasValidReset(bucket) && !valueText.includes("expires")
        ? ` · ${formatRelativeTime(bucket.resetTime, now)}`
        : "";
    const metric = dim(`${valueText}${resetSuffix}`);
    return { bar: "", metric, full: metric, visibleLen: visibleWidth(metric) };
  }

  const displayFraction = bucketDisplayFraction(bucket, quotaBarMode);
  const timeElapsed = bucketTimeElapsed(bucket, now);
  const bar = makeProgressBar(displayFraction, barWidth, timeElapsed, theme, true, quotaBarMode);

  // Report the percentage matching the configured bar direction (remaining or used).
  const displayPct = displayFraction * 100;
  const pctStr = `${displayPct.toFixed(1)}%`.padStart(6);
  const usedFraction = quotaBarMode === "remaining" ? 1 - displayFraction : displayFraction;
  const pctColored =
    usedFraction >= 0.95
      ? error(pctStr)
      : usedFraction >= 0.8
        ? warning(pctStr)
        : dim(pctStr);

  let detailStr = "";
  if (!bucket.capacitySummary && bucket.usedFraction <= 0 && !bucket.windowStartedAt && bucket.bucketId !== "ollama-cloud-included"
    && !(bucket.bucketId === "opencode-go-monthly" && hasValidReset(bucket))) {
    detailStr = "ready";
  } else if (hasValidReset(bucket)) {
    detailStr = formatRelativeTime(bucket.resetTime, now);
  } else if (report.capacitySummary) {
    detailStr = report.capacitySummary;
  }

  const status = bucket.enabled === false ? "disabled" : bucket.exhausted === true ? "exhausted"
    : bucket.exhausted === false && bucket.usedFraction >= 1 ? "not exhausted" : undefined;
  if (status) detailStr = [status, detailStr === "ready" ? "" : detailStr].filter(Boolean).join(" · ");

  const metric = detailStr
    ? `${pctColored} ${dim("·")} ${dim(detailStr)}`
    : pctColored;

  const full = `${bar}   ${metric}`;
  const visibleLen = barWidth + 3 + visibleWidth(metric);

  return { bar, metric, full, visibleLen };
}

const MIN_PROVIDER_COLUMN_WIDTH = 52;
const PROVIDER_COLUMN_GAP = 4;

/** Wrap within one provider column without losing account identities or error text. */
function appendUsageLine(lines: string[], text: string, width: number): void {
  for (const rawLine of text.split(/\r?\n/)) {
    const leading = rawLine.match(/^ */)?.[0].length ?? 0;
    const indent = " ".repeat(Math.min(leading, Math.max(0, width - 4)));
    for (const line of wrapTextWithAnsi(rawLine.slice(leading), Math.max(1, width - indent.length))) {
      lines.push(truncateToWidth(indent + line, width));
    }
  }
}

/** One indivisible provider block: its accounts always run down the same column. */
function buildProviderLines(
  reports: ProviderUsageReport[],
  width: number,
  labelWidth: number,
  now: number,
  theme: UsageTheme,
  quotaBarMode: QuotaBarMode
): string[] {
  const lines: string[] = [];
  const dim = (text: string) => theme.dim ? theme.dim(text) : theme.fg("dim", text);
  const append = (text: string) => appendUsageLine(lines, text, width);
  const countTag = reports.length > 1 ? dim(` (${reports.length} accounts)`) : "";
  append(`  ${theme.bold(theme.fg("accent", reports[0].providerName))}${countTag}`);

  const stacked = width < labelWidth + 25;
  const metricStart = stacked ? 8 : 6 + labelWidth + 2;
  const barWidth = Math.max(4, Math.min(25, width - metricStart - 19));

  for (let index = 0; index < reports.length; index++) {
    const report = reports[index];
    if (index > 0) lines.push("");
    append(formatAccountBadge(report, theme, 4));
    if (report.error) {
      const isAuth = /401|revoked|expired|unauthorized|invalidated|authentication failed|invalid_grant|invalid token|credits check failed/i.test(report.error);
      const message = report.error.startsWith("Usage unavailable") ? report.error : isAuth
        ? `Session expired or revoked (run /login ${report.providerId.replace("openai-", "").replace("google-", "")})`
        : report.error.startsWith("Session") || report.error.startsWith("Token") || report.error.includes("/login")
          ? report.error
          : `Could not fetch usage: ${report.error}`;
      append(`      ${theme.fg("error", `⚠️  ${message}`)}`);
      if (report.staleAt && Number.isFinite(Date.parse(report.staleAt))) {
        const ageMinutes = Math.max(0, Math.floor((now - Date.parse(report.staleAt)) / 60_000));
        append(`      ${dim(`Last successful data: ${ageMinutes}m ago`)}`);
      }
    }
    if (!report.error || report.groups.length > 0) {
      if (report.quotaUnavailableReason) {
        append(`      ${dim(report.quotaUnavailableReason)}`);
        if (report.usageUrl) append(`      ${dim(`View usage: ${report.usageUrl}`)}`);
      }
      const accountBuckets = report.groups.flatMap((group) => group.buckets);
      if (accountBuckets.length === 0 && !report.quotaUnavailableReason) {
        append(`      ${dim(report.capacitySummary || "No active quota limits reported.")}`);
      } else if (accountBuckets.length > 0) {
        // Stable sorting keeps unknown-duration and value buckets in provider order.
        const sortedBuckets = [...accountBuckets].sort((a, b) => {
          return bucketDurationForOrdering(b) - bucketDurationForOrdering(a);
        });
        for (const bucket of sortedBuckets) {
          const label = bucket.displayName;
          const labelSize = visibleWidth(label);
          const separate = stacked || labelSize > labelWidth;
          if (separate) append(`      ${label}`);
          const prefix = separate ? " ".repeat(metricStart) : `      ${label}${" ".repeat(labelWidth - labelSize + 2)}`;
          const entry = formatBucketEntry(report, bucket, barWidth, now, theme, quotaBarMode);
          const summary = bucket.capacitySummary;
          if (summary && metricStart + entry.visibleLen + 3 + visibleWidth(summary) > width) {
            append(prefix + entry.full);
            append(`        ${dim(summary)}`);
          } else {
            append(prefix + entry.full + (summary ? dim(` · ${summary}`) : ""));
          }
        }
      }
    }
  }
  return lines;
}

/**
 * Fill columns top-to-bottom in provider order, keeping each provider's accounts together.
 */
export function buildUsageLines(
  reports: ProviderUsageReport[],
  options?: FormatUsageOptions
): string[] {
  const now = options?.now ?? Date.now();
  const theme: UsageTheme =
    options?.theme ?? createDefaultCliTheme(options?.colorize !== false);
  const quotaBarMode: QuotaBarMode =
    options?.quotaBarMode ?? EnhancedSettingsStore.getInstance().get("usage.quotaBarMode");
  const availableWidth = Math.max(1, Math.floor(
    options?.availableWidth ??
    (typeof process !== "undefined" && process.stdout?.columns ? process.stdout.columns : 120)
  ));

  const accent = (s: string) => theme.fg("accent", s);
  const dim = (s: string) => (theme.dim ? theme.dim(s) : theme.fg("dim", s));
  const bold = (s: string) => theme.bold(s);
  const lines: string[] = [];

  // Active Session context header if available
  if (options?.sessionInfo && (options.sessionInfo.accountEmail || options.sessionInfo.modelId)) {
    const parts: string[] = [];
    if (options.sessionInfo.modelId) {
      parts.push(bold(accent(options.sessionInfo.modelId)));
    }
    if (options.sessionInfo.accountEmail) {
      parts.push(options.sessionInfo.accountEmail);
    }
    appendUsageLine(lines, `  ${dim("Active Session:")} ${parts.join(dim(" → "))}`, availableWidth);
    lines.push("");
  }

  const byProvider = new Map<string, ProviderUsageReport[]>();
  let labelWidth = 16;
  for (const report of reports) {
    for (const group of report.groups) {
      for (const bucket of group.buckets) labelWidth = Math.max(labelWidth, Math.min(26, visibleWidth(bucket.displayName)));
    }
    const accounts = byProvider.get(report.providerId) ?? [];
    accounts.push(report);
    byProvider.set(report.providerId, accounts);
  }
  if (byProvider.size === 0) return lines;

  const maxColumns = Math.min(byProvider.size, Math.max(1,
    Math.floor((availableWidth + PROVIDER_COLUMN_GAP) / (MIN_PROVIDER_COLUMN_WIDTH + PROVIDER_COLUMN_GAP))));
  const heightBudget = Math.max(1, Math.floor(options?.availableHeight ?? Infinity) - lines.length);
  const buildColumns = (count: number) => {
    const usableWidth = availableWidth - PROVIDER_COLUMN_GAP * (count - 1);
    const baseWidth = Math.floor(usableWidth / count);
    const widths = Array.from({ length: count }, (_, index) =>
      baseWidth + (index < usableWidth % count ? 1 : 0));
    const columns: string[][] = Array.from({ length: count }, () => []);
    let target = 0;
    let fits = true;

    for (const accounts of byProvider.values()) {
      let block = buildProviderLines(accounts, widths[target], labelWidth, now, theme, quotaBarMode);
      const occupied = columns[target].length;
      if (occupied > 0 && occupied + 1 + block.length > heightBudget) {
        if (target < count - 1) {
          target++;
          block = buildProviderLines(accounts, widths[target], labelWidth, now, theme, quotaBarMode);
        } else {
          // No horizontal room remains: retain overflow for vertical scrolling.
          fits = false;
        }
      }
      if (columns[target].length > 0) columns[target].push("");
      // Oversized providers stay intact in their own column and remain scrollable.
      columns[target].push(...block);
    }
    return { columns, widths, fits };
  };

  // Use another column only when the preceding columns run out of body rows.
  // Re-render at each width because wrapping changes the height of a provider.
  let layout = buildColumns(1);
  for (let count = 2; !layout.fits && count <= maxColumns; count++) layout = buildColumns(count);
  const { columns, widths } = layout;
  const columnCount = columns.length;
  const rowCount = Math.max(...columns.map((column) => column.length));
  for (let row = 0; row < rowCount; row++) {
    let lastColumn = columnCount - 1;
    while (lastColumn >= 0 && visibleWidth(columns[lastColumn][row] ?? "") === 0) lastColumn--;
    let line = "";
    for (let column = 0; column <= lastColumn; column++) {
      const cell = columns[column][row] ?? "";
      line += cell;
      if (column < lastColumn) {
        line += " ".repeat(Math.max(0, widths[column] - visibleWidth(cell)) + PROVIDER_COLUMN_GAP);
      }
    }
    lines.push(line);
  }

  return lines;
}

/**
 * Formats usage reports into styled terminal text matching Pi's visual hierarchy.
 */
export function formatUsageText(
  reports: ProviderUsageReport[],
  options?: FormatUsageOptions
): string {
  const lines = buildUsageLines(reports, options);
  return lines.join("\n");
}
