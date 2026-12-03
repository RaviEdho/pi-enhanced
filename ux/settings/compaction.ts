import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  COMPACTION_THRESHOLD_DEFAULT_VALUE,
  COMPACTION_THRESHOLD_MAX_PERCENT,
  COMPACTION_THRESHOLD_MIN_PERCENT,
  type CompactionThreshold,
} from "./types.js";

/** Native Pi default reserve, used before any percent override exists. */
export const PI_DEFAULT_RESERVE_TOKENS = 16384;

/**
 * The percent of the active model's context window at which automatic
 * compaction fires. For the canonical 200k models this is 90%, matching
 * Pi's native `window - 16384` (≈91.8%) to the nearest 5% step.
 */
export function defaultCompactionThresholdPercent(
  contextWindow: number | undefined,
  nativeReserveTokens: number | undefined
): number | undefined {
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0 ||
    typeof nativeReserveTokens !== "number" ||
    !Number.isFinite(nativeReserveTokens) ||
    nativeReserveTokens < 0 ||
    nativeReserveTokens >= contextWindow
  ) {
    return undefined;
  }
  const nativePercent = ((contextWindow - nativeReserveTokens) / contextWindow) * 100;
  // Nearest 5% step, clamped to the configurable range.
  const stepped = Math.round(nativePercent / 5) * 5;
  return Math.min(COMPACTION_THRESHOLD_MAX_PERCENT, Math.max(COMPACTION_THRESHOLD_MIN_PERCENT, stepped));
}

export function isCompactionThresholdPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= COMPACTION_THRESHOLD_MIN_PERCENT &&
    value <= COMPACTION_THRESHOLD_MAX_PERCENT &&
    value % 5 === 0
  );
}

export function isCompactionDefaultThreshold(value: unknown): value is "default" {
  return value === COMPACTION_THRESHOLD_DEFAULT_VALUE;
}

export function isCompactionThresholdSetting(
  value: unknown
): value is CompactionThreshold {
  return isCompactionThresholdPercent(value) || isCompactionDefaultThreshold(value);
}

export function formatThresholdPercent(value: CompactionThreshold): string {
  return value === COMPACTION_THRESHOLD_DEFAULT_VALUE
    ? "default"
    : `${value}%`;
}

export function formatThresholdSetting(value: CompactionThreshold): string {
  return formatThresholdPercent(value);
}

export function parseThresholdPercentValue(raw: unknown): CompactionThreshold | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase() === COMPACTION_THRESHOLD_DEFAULT_VALUE) {
      return COMPACTION_THRESHOLD_DEFAULT_VALUE;
    }
  }
  const text = typeof raw === "string" ? raw.trim().replace(/%$/, "").trim() : raw;
  const value = typeof text === "string" && /^\d+$/.test(text) ? Number(text) : text;
  if (typeof value !== "number") return undefined;
  return isCompactionThresholdPercent(value) ? value : undefined;
}

export function thresholdValues(): string[] {
  const values: string[] = [formatThresholdPercent(COMPACTION_THRESHOLD_DEFAULT_VALUE)];
  for (let pct = COMPACTION_THRESHOLD_MIN_PERCENT; pct <= COMPACTION_THRESHOLD_MAX_PERCENT; pct += 5) {
    values.push(formatThresholdPercent(pct));
  }
  return values;
}

/** Threshold in tokens for a context window at the given percent. */
export function thresholdTokensForPercent(percent: number, contextWindow: number): number {
  if (contextWindow <= 0) return 0;
  return Math.floor((percent / 100) * contextWindow);
}

/** Reserve tokens Pi should keep so compaction fires at the given percent. */
export function reserveTokensForThresholdPercent(percent: number, contextWindow: number): number {
  if (contextWindow <= 0) return 0;
  return Math.max(0, contextWindow - thresholdTokensForPercent(percent, contextWindow));
}

/**
 * Resolves where Pi keeps its native compaction settings. Mirrors Pi's own
 * resolution (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`) so the percent
 * override lands in the file Pi actually reads on the next session.
 */
export function nativeSettingsPath(agentDir?: string): string {
  const dir =
    agentDir ??
    (process.env.PI_CODING_AGENT_DIR ? process.env.PI_CODING_AGENT_DIR : join(homedir(), ".pi", "agent"));
  return join(dir, "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Removes the override written by `syncNativeReserveTokens`, restoring
 * Pi's native compaction limit. This is the `"default"` flow: the stored
 * value stays `"default"`, no `compaction.reserveTokens` is written, and
 * Pi's own SettingsManager (per-model override → ordinary → built-in
 * 16384) becomes authoritative again. Only the `reserveTokens` key is
 * removed; `enabled`/`keepRecentTokens`/`modelOverrides`-for-other-keys and
 * every unrelated setting are preserved. Malformed files are left
 * untouched and never throw.
 */
export async function clearNativeReserveTokens(
  options: { agentDir?: string; settingsPath?: string; lock?: boolean } = {}
): Promise<{ cleared?: boolean; skipped?: boolean; error?: string }> {
  const settingsPath = options.settingsPath ?? nativeSettingsPath(options.agentDir);
  const dir = dirname(settingsPath);

  let release: (() => void) | undefined;
  try {
    const { existsSync: fileExists, readFileSync, writeFileSync, mkdirSync: makeDir } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const useLock = options.lock !== false;
    if (useLock) {
      try {
        // Pi's own SettingsManager locks settings.json this way; mirror it so
        // our removal never races a Pi settings save.
        const lockfile = await import("proper-lockfile");
        release = lockfile.lockSync(settingsPath, { lockfilePath: `${settingsPath}.lock`, realpath: false });
      } catch {
        release = undefined; // lock unavailable; proceed unlocked rather than skip forever
      }
    }
    if (!fileExists(settingsPath)) {
      return { skipped: true };
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(readFileSync(settingsPath, "utf-8").replace(/^\uFEFF/, ""));
      if (!isRecord(raw)) return { skipped: true };
      parsed = { ...raw };
    } catch {
      return { skipped: true }; // malformed file: leave it alone
    }
    if (!isRecord(parsed.compaction) || parsed.compaction.reserveTokens === undefined) {
      return { skipped: true };
    }
    const nextCompaction = { ...parsed.compaction };
    delete nextCompaction.reserveTokens;
    if (Object.keys(nextCompaction).length > 0) {
      parsed.compaction = nextCompaction;
    } else {
      delete parsed.compaction;
    }
    if (!fileExists(dir)) makeDir(dir, { recursive: true, mode: 0o700 });
    const temporary = `${settingsPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
      const { renameSync } = await import("node:fs");
      renameSync(temporary, settingsPath);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(temporary, { force: true });
    }
    return { cleared: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      release?.();
    } catch {
      // Ignore release errors; the file was already updated or skipped.
    }
  }
}

/**
 * Writes `compaction.reserveTokens` into Pi's native settings.json so the
 * next session's auto-compaction fires at the pi-enhanced percent.
 *
 * The `"default"` sentinel must not call this function; see
 * `clearNativeReserveTokens` instead.
 *
 * The running session keeps Pi's in-memory threshold until it reloads; the
 * in-session `agent_settled` guard applies the same percent immediately (see
 * `./threshold.ts`), so the file write never blocks interactivity.
 *
 * The file is updated through Pi's own `proper-lockfile` (.lock sibling) and
 * only the `compaction` subtree is touched, preserving every other setting.
 * A malformed file is left untouched and never throws.
 */
export async function syncNativeReserveTokens(
  percent: number,
  contextWindow: number,
  options: { agentDir?: string; settingsPath?: string; lock?: boolean } = {}
): Promise<{ written?: number; skipped?: boolean; error?: string }> {
  if (!isCompactionThresholdPercent(percent) || !(contextWindow > 0)) {
    return { skipped: true };
  }
  const reserveTokens = reserveTokensForThresholdPercent(percent, contextWindow);
  const settingsPath = options.settingsPath ?? nativeSettingsPath(options.agentDir);
  const dir = dirname(settingsPath);

  let release: (() => void) | undefined;
  try {
    const { existsSync: fileExists, readFileSync, writeFileSync, mkdirSync: makeDir } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const useLock = options.lock !== false;
    if (useLock) {
      try {
        // Pi's own SettingsManager locks settings.json this way; mirror it so
        // our reserveTokens write never races a Pi settings save.
        const lockfile = await import("proper-lockfile");
        release = lockfile.lockSync(settingsPath, { lockfilePath: `${settingsPath}.lock`, realpath: false });
      } catch {
        release = undefined; // lock unavailable; proceed unlocked rather than skip forever
      }
    }
    let parsed: Record<string, unknown> = {};
    if (fileExists(settingsPath)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(settingsPath, "utf-8").replace(/^\uFEFF/, ""));
        if (!isRecord(raw)) return { skipped: true };
        parsed = { ...raw };
      } catch {
        return { skipped: true }; // malformed file: leave it alone
      }
    }
    const current = isRecord(parsed.compaction) ? parsed.compaction : {};
    const currentReserve = typeof current.reserveTokens === "number" ? current.reserveTokens : undefined;
    if (currentReserve === reserveTokens) {
      return { skipped: true };
    }
    parsed.compaction = { ...current, reserveTokens };
    if (!fileExists(dir)) makeDir(dir, { recursive: true, mode: 0o700 });
    const temporary = `${settingsPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
      const { renameSync } = await import("node:fs");
      renameSync(temporary, settingsPath);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(temporary, { force: true });
    }
    return { written: reserveTokens };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      release?.();
    } catch {
      // Ignore release errors; the file was already written or skipped.
    }
  }
}


