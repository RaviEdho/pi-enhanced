import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { createLazyLoader } from "../../lazy-load.ts";
import { GIT_COMMAND_FINISHED } from "../../tools/git/events.ts";
import { PlanModeManager } from "../plan/manager.ts";
import { EnhancedSettingsStore } from "../settings/store.ts";
import { makeProgressBar } from "./format.ts";
import { FooterStatsCache, type FooterStats } from "./stats.ts";
import { formatGitStatus, GitStatusMonitor, type GitStatus } from "./git-status.ts";
import { bucketDisplayFraction, bucketTimeElapsed, hasValidReset } from "./buckets.ts";
import type { QuotaBucket } from "./types.ts";
import {
  EXTERNAL_AUTH_CHANGED,
  EXTERNAL_TURN_SETTLED,
  getExternalTurnStats,
  getTotalExternalTurnStats,
  type ExternalTurnStats,
  type TotalExternalTurnStats,
} from "./external-stats.ts";
import { normalizeWindowToken, quotaWindowSeconds as resolveWindowSeconds, quotaWindowShortLabel, QUOTA_WINDOW } from "./windows.ts";

const footerQuota = createLazyLoader(() => import("./footer-quota.ts"));

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function formatCost(cost: number): string {
  if (cost <= 0) return "$0";
  if (cost >= 0.001) {
    return `$${cost.toFixed(3)}`;
  }
  // For small costs under 0.001 (e.g. 0.0004), dynamically determine decimal places to show significant digits
  const decimals = Math.min(6, Math.max(4, -Math.floor(Math.log10(cost))));
  return `$${cost.toFixed(decimals)}`;
}

function formatCwd(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));

  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** Resolve durations for ordering only; never invent a marker interval. */
function quotaWindowSeconds(bucket: QuotaBucket): number {
  return resolveWindowSeconds(bucket.window, bucket.windowSeconds);
}

/** Fit mode, directory, Git and (with quota enabled) model on one line. */
function renderFooterLine1(
  ctx: ExtensionContext,
  gitStatus: GitStatus | undefined,
  fallbackBranch: string | null,
  theme: ExtensionContext["ui"]["theme"],
  width: number,
  showModel: boolean,
): string {
  if (width <= 0) return "";
  const manager = PlanModeManager.getInstance();
  const level = ctx.thinkingLevel;
  const modeIcon = () => manager.getModeIndicator(theme, level, true);
  let mode = manager.getModeIndicator(theme, level);
  let cwd = formatCwd(
    ctx.sessionManager?.getCwd?.() || process.cwd(),
    process.env.HOME || process.env.USERPROFILE,
  );
  let separator = " • ";
  let gitDetails = formatGitStatus(gitStatus, fallbackBranch, theme);
  let model = showModel ? ctx.model?.id || "" : "";
  let reasoning = model && level && level !== "off" ? ` • ${level}` : "";
  const gap = 2;

  const directory = () => cwd ? `${separator}${cwd}` : "";
  const leftWidth = () => visibleWidth(mode) + visibleWidth(directory()) + visibleWidth(gitDetails);
  const fits = () => leftWidth() + (model ? gap + visibleWidth(model + reasoning) : 0) <= width;

  // Drop optional elements whole, in order, before shortening either side.
  if (!fits() && !manager.isEnabled()) mode = modeIcon();
  if (!fits()) gitDetails = formatGitStatus(undefined, gitStatus?.branch || fallbackBranch, theme);
  if (!fits()) gitDetails = "";
  if (!fits()) reasoning = "";
  if (!fits()) separator = " ";

  if (!fits()) {
    // Preserve the final path component; only replace the parent path.
    const folder = basename(cwd) || cwd;
    const abbreviated = `...${sep}${folder}`;
    cwd = visibleWidth(abbreviated) < visibleWidth(cwd) ? abbreviated : folder;
    if (leftWidth() > width) cwd = folder;
    if (leftWidth() > width) mode = modeIcon();
    if (leftWidth() > width) cwd = "";
    if (!fits()) {
      const available = width - leftWidth() - gap;
      model = truncateToWidth(model, available, available > 1 ? "…" : "");
    }
  }

  const left = mode + (cwd ? theme.fg("dim", directory()) : "") + gitDetails;
  const right = model + reasoning;
  return right
    ? left + " ".repeat(width - leftWidth() - visibleWidth(right)) + theme.fg("dim", right)
    : left;
}

function formatFooterCountdown(resetTime: string, now: number): string {
  const totalMinutes = Math.floor(Math.max(0, Date.parse(resetTime) - now) / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days) return `${days}d${String(hours).padStart(2, "0")}h`;
  if (hours) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  return `${minutes}m`;
}

function bucketWindowLabel(bucket: QuotaBucket): string {
  const window = normalizeWindowToken(bucket.window);
  if (window === QUOTA_WINDOW.default && !quotaWindowSeconds(bucket)) return bucket.displayName;
  const label = quotaWindowShortLabel(window, bucket.windowSeconds) || bucket.displayName;
  return bucket.bucketId === "tokenharbor-pass" ? `Pass ${label}`
    : bucket.bucketId === "tokenharbor-free" ? `Free ${label}` : label;
}

function quotaTimer(bucket: QuotaBucket, now: number): string {
  return bucket.resetTime && hasValidReset(bucket) ? ` (${formatFooterCountdown(bucket.resetTime, now)})` : "";
}

interface FooterStatParts {
  tokens: string;
  cache: string;
  hitRate: string;
  cost: string;
  context: string;
}

function formatStats({ tokens, cache, hitRate, cost, context }: FooterStatParts): string {
  return [tokens, cache, hitRate, cost, context].filter(Boolean).join(" ");
}

/**
 * Merge external agent-loop totals into the footer stats.
 *
 * Pipe integrations run turns outside Pi, so Pi's session stats omit them.
 * Summing external turns onto Pi's totals preserves mixed-session counters,
 * while overriding context usage only when an external loop is currently active.
 */
function withExternalStats(
  stats: FooterStats,
  activeExternal: ExternalTurnStats | undefined,
  totalExternal: TotalExternalTurnStats | undefined,
): FooterStats {
  if (!activeExternal && !totalExternal) return stats;
  const contextUsage = activeExternal?.context
    ? {
        tokens: activeExternal.context.used,
        contextWindow: activeExternal.context.size,
        percent:
          activeExternal.context.size > 0
            ? (activeExternal.context.used / activeExternal.context.size) * 100
            : undefined,
      }
    : stats.contextUsage;
  const externalCost = totalExternal?.costUsd ?? 0;
  const latestCacheHitRate =
    activeExternal && activeExternal.turns > 0
      ? activeExternal.latestCacheHitRate ?? stats.latestCacheHitRate
      : stats.latestCacheHitRate ?? totalExternal?.latestCacheHitRate;
  return {
    ...stats,
    input: stats.input + (totalExternal?.inputTokens ?? 0),
    output: stats.output + (totalExternal?.outputTokens ?? 0),
    cacheRead: stats.cacheRead + (totalExternal?.cachedReadTokens ?? 0),
    cacheWrite: stats.cacheWrite + (totalExternal?.cachedWriteTokens ?? 0),
    cost: stats.cost + externalCost,
    costEstimated: stats.costEstimated || externalCost > 0,
    costPartial: stats.costPartial || Boolean(totalExternal?.hasUnmeasuredTurns),
    latestCacheHitRate,
    contextUsage: contextUsage as FooterStats["contextUsage"],
  };
}

function buildStatsParts(stats: FooterStats, theme: ExtensionContext["ui"]["theme"]): FooterStatParts {
  const { input, output, cacheRead, cacheWrite, cost, costEstimated, costPartial, latestCacheHitRate, contextUsage } = stats;
  const tokens = [input > 0 ? `↑${formatTokens(input)}` : "", output > 0 ? `↓${formatTokens(output)}` : ""];
  const cache = [cacheRead > 0 ? `R${formatTokens(cacheRead)}` : "", cacheWrite > 0 ? `W${formatTokens(cacheWrite)}` : ""];
  const parts: FooterStatParts = {
    tokens: tokens.filter(Boolean).join(" "),
    cache: cache.filter(Boolean).join(" "),
    hitRate: (cacheRead > 0 || cacheWrite > 0) && latestCacheHitRate !== undefined ? `CH${latestCacheHitRate.toFixed(1)}%` : "",
    cost: cost > 0 ? `${costEstimated ? "~" : ""}${formatCost(cost)}${costPartial ? "+" : ""}` : "",
    context: "",
  };
  const contextFormat = EnhancedSettingsStore.getInstance().get("usage.contextFormat");
  if (contextFormat !== "off") {
    if (contextUsage && contextUsage.contextWindow > 0) {
      const contextPercentValue = contextUsage.percent ?? 0;
      let displayStr: string;

      if (contextFormat === "pi") {
        // Native Pi format: percentage / capacity (e.g. 23.5%/200k)
        const pct =
          contextUsage.percent != null ? contextPercentValue.toFixed(1) : "?";
        displayStr = `${pct}%/${formatTokens(contextUsage.contextWindow)}`;
      } else {
        // pi-enhanced format: raw token count / capacity (e.g. 45k/200k)
        const tokensStr =
          contextUsage.tokens != null ? formatTokens(contextUsage.tokens) : "?";
        displayStr = `${tokensStr}/${formatTokens(contextUsage.contextWindow)}`;
      }

      // Colorize based on usage threshold (matching Pi native conventions)
      if (contextPercentValue > 90) {
        parts.context = theme.fg("error", displayStr);
      } else if (contextPercentValue > 70) {
        parts.context = theme.fg("warning", displayStr);
      } else {
        parts.context = displayStr;
      }
    }
  }

  return parts;
}

/** Builds the standard single-line status footer (matching Pi native layout),
 * displaying statistics on the left and active model/reasoning on the right.
 */
function renderStandardFooterLine(
  ctx: ExtensionContext,
  footerData: ReadonlyFooterDataProvider | undefined,
  theme: ExtensionContext["ui"]["theme"],
  width: number,
  stats: FooterStats
): string {
  const statsLeft = formatStats(buildStatsParts(stats, theme));
  const statsLeftWidth = visibleWidth(statsLeft);

  const model = ctx.model;
  const modelName = model?.id || "no-model";
  let rightSideWithoutProvider = modelName;

  if (model?.reasoning) {
    const thinkingLevel = ctx.thinkingLevel || "off";
    rightSideWithoutProvider =
      thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
  }

  let rightSide = rightSideWithoutProvider;
  if (footerData && footerData.getAvailableProviderCount() > 1 && model) {
    const candidate = `(${model.provider}) ${rightSideWithoutProvider}`;
    if (statsLeftWidth + 2 + visibleWidth(candidate) <= width) {
      rightSide = candidate;
    }
  }

  const rightSideWidth = visibleWidth(rightSide);
  const minPadding = 2;

  if (statsLeftWidth + minPadding + rightSideWidth <= width) {
    const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
    return theme.fg("dim", statsLeft) + padding + theme.fg("dim", rightSide);
  }

  const availRight = width - statsLeftWidth - minPadding;
  if (availRight > 10) {
    const truncatedRight = truncateToWidth(rightSide, availRight, "");
    const padding = " ".repeat(Math.max(1, width - statsLeftWidth - visibleWidth(truncatedRight)));
    return theme.fg("dim", statsLeft) + padding + theme.fg("dim", truncatedRight);
  }

  return theme.fg("dim", truncateToWidth(statsLeft, width));
}

/** Keep quota fields intact as the terminal narrows, then make room on the stats side. */
function renderFooterLine2(
  ctx: ExtensionContext,
  theme: ExtensionContext["ui"]["theme"],
  width: number,
  stats: FooterStats
): string {
  if (width <= 0) return "";
  const now = Date.now();
  const usage = footerQuota.peek()?.getFooterUsage(ctx, now);
  const statParts = buildStatsParts(stats, theme);
  const primary = usage?.primary;
  let left = formatStats(statParts);
  let account = usage?.account ?? "";
  let details = usage?.details ?? [];
  let message = usage?.message ?? "";
  const quotaBarMode = EnhancedSettingsStore.getInstance().get("usage.quotaBarMode");
  let primaryTimer = primary ? quotaTimer(primary, now) : "";
  const primaryLabel = primary ? bucketWindowLabel(primary) : "";
  const primaryFraction = primary ? bucketDisplayFraction(primary, quotaBarMode) : 0;
  const primaryPercent = primary ? `${Math.round(primaryFraction * 100)}%` : "";
  const elapsed = primary ? bucketTimeElapsed(primary, now) : undefined;
  let bar = primary ? makeProgressBar(primaryFraction, 10, elapsed, false, false, quotaBarMode) : "";
  let compact = false;
  const gap = 2;

  const secondary = (usage?.secondary ?? []).map((bucket) => {
    const fraction = bucketDisplayFraction(bucket, quotaBarMode);
    const used = quotaBarMode === "remaining" ? 1 - fraction : fraction;
    return {
      text: `${bucketWindowLabel(bucket)}: ${Math.round(fraction * 100)}%`,
      timer: quotaTimer(bucket, now),
      color: used >= 0.95 ? "error" as const : used >= 0.8 ? "warning" as const : undefined,
    };
  });
  const renderRight = () => {
    const parts = primary ? [compact ? `${primaryLabel}${bar}${primaryPercent}`
      : `${primaryLabel} [${bar}] ${primaryPercent}${primaryTimer}`] : [];
    for (const { text, timer, color } of secondary) parts.push(color ? theme.fg(color, text + timer) : text + timer);
    if (message) parts.push(message);
    return [account, parts.concat(details).join(" · ")].filter(Boolean).join("  ");
  };
  let right = "";
  const fits = () => {
    right = renderRight();
    return visibleWidth(left) + (left && right ? gap : 0) + visibleWidth(right) <= width;
  };
  const shrinkStats = (fitsStats: () => boolean) => {
    for (const field of ["hitRate", "cache", "tokens", "cost"] as const) {
      if (fitsStats()) break;
      statParts[field] = "";
      left = formatStats(statParts);
    }
  };

  if (!fits()) account = "";
  if (!fits()) details = [];
  while (secondary.length && !fits()) {
    const shortest = secondary[secondary.length - 1];
    if (shortest.timer) shortest.timer = "";
    else secondary.pop();
  }
  if (primary && !fits()) primaryTimer = "";

  if (primary) {
    shrinkStats(fits);
    if (!fits()) {
      // First shrink the standard widget, then use an unbracketed widget on tiny
      // terminals. Keep the full label and percentage even on the compact bar.
      for (let size = 9; size >= 4 && !fits(); size--) bar = makeProgressBar(primaryFraction, size, elapsed, false, false, quotaBarMode);
      if (!fits()) {
        compact = true;
        for (let size = 4; size >= 1; size--) {
          bar = makeProgressBar(primaryFraction, size, elapsed, false, false, quotaBarMode);
          if (fits()) break;
        }
      }
    }
    if (!fits()) right = ""; // The terminal cannot fit both: keep context size.
  } else if (!fits()) {
    shrinkStats(() => visibleWidth(left) <= width);
    message = truncateToWidth(message, width - visibleWidth(left) - (left ? gap : 0));
    right = renderRight();
  }

  // Style the two sides separately so that a context warning's reset cannot
  // cancel the foreground style of the quota on the right.
  if (!right) return theme.fg("dim", truncateToWidth(left, width));
  const pad = " ".repeat(width - visibleWidth(left) - visibleWidth(right));
  return (left ? theme.fg("dim", left) : "") + pad + theme.fg("dim", right);
}

const RUNNING_CACHE_TTL_MS = 15 * 1000; // 15 seconds cache TTL while model is active
const TOOL_CALL_THROTTLE_MS = 15 * 1000; // Throttle tool call quota checks to once every 15s
const IDLE_POLL_INTERVAL_MS = 2 * 60 * 1000; // Background idle quota poll every 2 minutes

/**
 * Registers the custom footer displaying:
 * - Line 1: Directory on left, Model ID & thinking level on far right.
 * - Line 2: Token stats on left, Active account usage bar on far right (under model).
 * Also registers automated background quota monitoring (idle polling, tool_call throttled checks,
 * turn settlement refreshes, and model selection updates).
 */
export function registerUsageFooter(pi: ExtensionAPI): void {
  let activeTui: { requestRender: () => void } | undefined;
  let gitMonitor: GitStatusMonitor | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let startupTimer: NodeJS.Timeout | undefined;
  let currentCtx: ExtensionContext | undefined;
  let lastToolCheckAt = 0;
  const statsCache = new FooterStatsCache();
  pi.on("message_end", () => { statsCache.invalidate(); });
  // A virtual model can route to a different context limit without model_select.
  pi.on("before_provider_request", () => { statsCache.invalidate(); });
  pi.on("session_compact", () => { statsCache.invalidate(); });
  pi.on("session_tree", () => { statsCache.invalidate(); });

  let unsubscribeQuota: (() => void) | undefined;
  let unsubscribeSettings: (() => void) | undefined;
  let unsubscribeMode: (() => void) | undefined;
  let unsubscribeGitCommand: (() => void) | undefined;
  let unsubscribeExternalTurn: (() => void) | undefined;
  let unsubscribeExternalAuth: (() => void) | undefined;

  function unbindListeners(): void {
    unsubscribeQuota?.();
    unsubscribeQuota = undefined;
    unsubscribeSettings?.();
    unsubscribeSettings = undefined;
    unsubscribeMode?.();
    unsubscribeMode = undefined;
    unsubscribeGitCommand?.();
    unsubscribeGitCommand = undefined;
    unsubscribeExternalTurn?.();
    unsubscribeExternalTurn = undefined;
    unsubscribeExternalAuth?.();
    unsubscribeExternalAuth = undefined;
  }

  function bindQuotaListener(quotaMod: Awaited<ReturnType<typeof footerQuota.load>>): void {
    if (unsubscribeQuota || !currentCtx) return;
    unsubscribeQuota = quotaMod.onFooterQuotaUpdate(() => {
      if (EnhancedSettingsStore.getInstance().get("usage.showFooter")) {
        activeTui?.requestRender();
      }
    });
  }

  function bindListeners(): void {
    unbindListeners();

    const loaded = footerQuota.peek();
    if (loaded) bindQuotaListener(loaded);

    unsubscribeSettings = EnhancedSettingsStore.getInstance().onChange((_settings, changedKey) => {
      if (
        !changedKey ||
        changedKey === "usage.showFooter" ||
        changedKey === "usage.contextFormat" ||
        changedKey === "usage.quotaBarMode"
      ) {
        activeTui?.requestRender();
      }
    });

    // Re-render UI immediately whenever Plan Mode / Implement Mode changes
    unsubscribeMode = PlanModeManager.getInstance().onModeChange(() => {
      activeTui?.requestRender();
    });

    unsubscribeGitCommand = pi.events.on(GIT_COMMAND_FINISHED, () => {
      gitMonitor?.scheduleRefresh();
    });

    unsubscribeExternalTurn = pi.events.on(EXTERNAL_TURN_SETTLED, () => {
      gitMonitor?.scheduleRefresh();
      statsCache.invalidate();
      if (currentCtx) refreshQuota(currentCtx, (mod) => mod.refreshSessionAccountQuota(currentCtx!, 0));
    });

    unsubscribeExternalAuth = pi.events.on(EXTERNAL_AUTH_CHANGED, () => {
      if (EnhancedSettingsStore.getInstance().get("usage.showFooter")) {
        activeTui?.requestRender();
      }
    });
  }

  function refreshQuota(
    ctx: ExtensionContext,
    run: (mod: Awaited<ReturnType<typeof footerQuota.load>>) => Promise<void>,
  ): void {
    void footerQuota.load().then(async (mod) => {
      if (currentCtx !== ctx) return;
      const wasUnbound = !unsubscribeQuota;
      bindQuotaListener(mod);
      if (wasUnbound && EnhancedSettingsStore.getInstance().get("usage.showFooter")) {
        activeTui?.requestRender();
      }
      await run(mod);
      // A failed first Go/Antigravity lookup doesn't publish a successful cache update.
      if (currentCtx === ctx && mod.needsPostRefreshRender(ctx.model?.provider)) {
        activeTui?.requestRender();
      }
    }).catch(() => {});
  }

  function applyFooter(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;

    ctx.ui.setFooter((tui, theme, footerData) => {
      activeTui = tui;
      gitMonitor?.dispose();
      const monitor = new GitStatusMonitor(ctx.sessionManager.getCwd(), () => tui.requestRender());
      gitMonitor = monitor;
      // Defer initial git spawn until after first paint and input readiness.
      const startGit = setTimeout(() => {
        if (gitMonitor === monitor) monitor.start();
      }, 50);
      startGit.unref?.();
      const unsub = footerData?.onBranchChange?.(() => {
        monitor.scheduleRefresh();
        tui.requestRender();
      });

      return {
        dispose() {
          clearTimeout(startGit);
          statsCache.invalidate();
          unsub?.();
          monitor.dispose();
          if (gitMonitor === monitor) gitMonitor = undefined;
          if (activeTui === tui) {
            activeTui = undefined;
          }
        },
        invalidate() {
          tui.requestRender();
        },
        render(width: number): string[] {
          const settings = EnhancedSettingsStore.getInstance();
          const showQuotaFooter = settings.get("usage.showFooter");
          const stats = withExternalStats(
            statsCache.read(ctx, settings.get("usage.contextFormat") !== "off"),
            getExternalTurnStats(ctx.model?.provider),
            getTotalExternalTurnStats(),
          );
          const line1 = renderFooterLine1(
            ctx, monitor.status, footerData?.getGitBranch?.() ?? null, theme, width, showQuotaFooter,
          );
          const line2 = showQuotaFooter
            ? renderFooterLine2(ctx, theme, width, stats)
            : renderStandardFooterLine(ctx, footerData, theme, width, stats);
          const lines = [line1, line2];

          // Include other extension statuses if present
          const extensionStatuses = footerData?.getExtensionStatuses?.();
          if (extensionStatuses && extensionStatuses.size > 0) {
            const sorted = Array.from(extensionStatuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => text);
            lines.push(theme.fg("dim", truncateToWidth(sorted.join(" "), width)));
          }

          return lines;
        },
      };
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    statsCache.invalidate();
    currentCtx = ctx;
    bindListeners();
    applyFooter(ctx);

    // Defer loading heavy quota scrapers & initial account polling past the
    // initial TUI paint and input poll phase so first keystrokes are never blocked.
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (currentCtx === ctx) {
        refreshQuota(ctx, (mod) => mod.refreshCandidateAccounts(ctx, true));
      }
    }, 150);
    startupTimer.unref?.();

    // Periodic idle background check every 2 minutes
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = setInterval(() => {
      if (currentCtx && currentCtx.isIdle()) {
        const active = currentCtx;
        refreshQuota(active, (mod) => mod.refreshCandidateAccounts(active, false));
      }
    }, IDLE_POLL_INTERVAL_MS);
    idleTimer.unref?.();
  });

  pi.on("before_agent_start", (_event, ctx) => {
    statsCache.invalidate();
    currentCtx = ctx;
  });

  pi.on("tool_call", (_event, ctx) => {
    currentCtx = ctx;
    const now = Date.now();
    if (now - lastToolCheckAt >= TOOL_CALL_THROTTLE_MS) {
      lastToolCheckAt = now;
      refreshQuota(ctx, (mod) => mod.refreshSessionAccountQuota(ctx, RUNNING_CACHE_TTL_MS));
    }
    return undefined;
  });

  pi.on("tool_execution_end", () => { gitMonitor?.scheduleRefresh(); });

  pi.on("agent_settled", (_event, ctx) => {
    gitMonitor?.scheduleRefresh();
    statsCache.invalidate();
    currentCtx = ctx;
    // Turn completed: always trigger fresh quota fetch to capture latest token consumption
    refreshQuota(ctx, (mod) => mod.refreshSessionAccountQuota(ctx, 0));
  });

  pi.on("model_select", (_event, ctx) => {
    statsCache.invalidate();
    currentCtx = ctx;
    // Non-blocking fresh parallel check for new model's candidate accounts
    refreshQuota(ctx, (mod) => mod.refreshCandidateAccounts(ctx, true));
  });

  pi.on("session_shutdown", () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    gitMonitor?.dispose();
    gitMonitor = undefined;
    statsCache.invalidate();
    unbindListeners();
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = undefined;
    }
    currentCtx = undefined;
    activeTui = undefined;
  });
}
