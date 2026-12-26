/**
 * Antigravity model catalog.
 *
 * Models are discovered from the `agy acp` handshake, never invented. They are
 * registered as *virtual* models so they appear in `/model` without this
 * extension becoming a model provider: selecting one arms pipe mode, which
 * routes the turn to `agy` instead of streaming tokens through Pi.
 *
 * The `route()` here is a guard rail, not a router. A request reaching it means
 * something bypassed pipe mode, and streaming Antigravity through Pi would make
 * Pi a raw model proxy — exactly what Section 6(b) prohibits. It fails closed.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { getAgyModelsCachePath } from "./profiles.ts";
import type { SessionNewResult } from "./types.ts";

const acpDiscovery = createLazyLoader(async () => {
  const [{ AcpClient }, { resolveAcpLaunchConfig }] = await Promise.all([
    import("./acp-client.ts"),
    import("./detect.ts"),
  ]);
  return { AcpClient, resolveAcpLaunchConfig };
});

export const AGY_PROVIDER_ID = "google-antigravity";
export const AGY_PROVIDER_NAME = "Google Antigravity";

const HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const MAX_OUTPUT_TOKENS = 65_536;
/**
 * Verified Antigravity-specific context window caps that differ from the
 * default 1M window (source: https://antigravity.google/docs/models).
 */
const MODEL_CONTEXT_WINDOW_CAPS: Readonly<Record<string, number>> = {
  "gemini-4-neon": 512_000,
};
const EFFORT_SUFFIXES = ["low", "medium", "high", "xhigh"] as const;

export type AgyEffort = (typeof EFFORT_SUFFIXES)[number];

export interface AgyModelEntry {
  /** Selectable id: the base model id the agent expects (e.g. `gemini-4-hydrogen`). */
  id: string;
  /** Display name with any effort qualifier removed. */
  name: string;
  /**
   * Reasoning efforts the agent offers for this model. `agy` publishes them as
   * separate catalog entries with `-low`/`-high` suffixes, but they are the same
   * model on a second axis (`thought_level`), so they collapse into one
   * selectable model with Pi thinking levels.
   */
  efforts: AgyEffort[];
}

interface CacheFile {
  fetchedAt: number;
  models: AgyModelEntry[];
}

function getCachePath(): string {
  return getAgyModelsCachePath();
}

const EFFORT_ORDER: AgyEffort[] = ["low", "medium", "high", "xhigh"];

function sortEfforts(efforts: AgyEffort[]): AgyEffort[] {
  return [...new Set(efforts)].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

/** Split an `agy` catalog id into base model and effort. */
export function splitModelId(id: string): { base: string; effort?: AgyEffort } {
  const match = id.match(/^(.*)-(low|medium|high|xhigh)$/);
  if (match) return { base: match[1]!, effort: match[2] as AgyEffort };
  return { base: id };
}

/** Drop a trailing effort qualifier from a display name. */
function stripEffort(name: string): string {
  return name.replace(/\s*[（(]\s*(low|medium|high|xhigh|extra)\s*[)）]\s*$/i, "").trim();
}

/** Collapse published per-effort entries into one entry per base model. */
export function groupModels(
  published: Array<{ id: string; name?: string }>
): AgyModelEntry[] {
  const byBase = new Map<string, AgyModelEntry>();
  for (const item of published) {
    if (!item.id) continue;
    const { base, effort } = splitModelId(item.id);
    const existing = byBase.get(base);
    const displayName = stripEffort(item.name ?? item.id) || base;
    if (existing) {
      if (effort && !existing.efforts.includes(effort)) existing.efforts.push(effort);
      continue;
    }
    byBase.set(base, {
      id: base,
      name: displayName,
      efforts: effort ? [effort] : [],
    });
  }
  for (const entry of byBase.values()) entry.efforts = sortEfforts(entry.efforts);
  return [...byBase.values()];
}

export function loadCachedModels(): AgyModelEntry[] | undefined {
  const path = getCachePath();
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as CacheFile;
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) return undefined;
    const cached = parsed.models as Array<Partial<AgyModelEntry> & { base?: string; effort?: AgyEffort }>;
    // Current shape already carries `efforts`; return it untouched.
    if (cached.every((model) => Array.isArray(model.efforts) && model.id && !model.effort)) {
      return cached as AgyModelEntry[];
    }
    // Normalise older caches that stored one entry per effort suffix.
    return groupModels(
      cached.map((model) => {
        const base = model.id ?? model.base ?? "";
        const effort = model.effort;
        return { id: effort ? `${base}-${effort}` : base, name: model.name };
      })
    );
  } catch {
    return undefined;
  }
}

function saveCachedModels(models: AgyModelEntry[]): void {
  try {
    const path = getCachePath();
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: CacheFile = { fetchedAt: Date.now(), models };
    writeFileSync(path, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch {
    // Cache writes are best-effort.
  }
}

/** Remove the local Antigravity model cache (for example on `/antigravity logout`). */
export function clearCachedModels(): void {
  try {
    const path = getCachePath();
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Best-effort cleanup.
  }
}

/** Discover selectable models via one short-lived ACP handshake. */
export async function discoverModels(cwd: string, signal?: AbortSignal): Promise<AgyModelEntry[] | undefined> {
  if (signal?.aborted) return undefined;
  const { AcpClient, resolveAcpLaunchConfig } = await acpDiscovery.load();
  if (signal?.aborted) return undefined;
  const launch = await resolveAcpLaunchConfig();
  if (signal?.aborted) return undefined;
  const client = AcpClient.spawn(launch.command, launch.args, { env: launch.env });
  const onAbort = () => client.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      HANDSHAKE_TIMEOUT_MS
    );
    if (signal?.aborted) return undefined;
    const session = await client.request<SessionNewResult>(
      "session/new",
      { cwd, mcpServers: [] },
      HANDSHAKE_TIMEOUT_MS
    );
    const published = (session.models?.availableModels ?? [])
      .filter((entry): entry is { modelId: string; name?: string } => Boolean(entry.modelId))
      .map((entry) => ({ id: entry.modelId, name: entry.name }));
    const models = groupModels(published);
    return models.length > 0 ? models : undefined;
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    client.close();
  }
}

/** Whether two discovered catalogs describe the exact same selectable models and efforts. */
export function catalogsEqual(a: readonly AgyModelEntry[], b: readonly AgyModelEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.id !== right.id || left.name !== right.name || left.efforts.length !== right.efforts.length) {
      return false;
    }
    for (let j = 0; j < left.efforts.length; j += 1) {
      if (left.efforts[j] !== right.efforts[j]) return false;
    }
  }
  return true;
}

/** Discover models via ACP and update the local cache when discovery succeeds. */
export async function discoverAndCacheModels(
  cwd: string,
  signal?: AbortSignal
): Promise<AgyModelEntry[] | undefined> {
  const discovered = await discoverModels(cwd, signal);
  if (!discovered || signal?.aborted) return undefined;
  saveCachedModels(discovered);
  return discovered;
}

/** Refresh the cache; returns the models that are now selectable. */
export async function refreshModels(cwd: string, signal?: AbortSignal): Promise<AgyModelEntry[]> {
  return (await discoverAndCacheModels(cwd, signal)) ?? loadCachedModels() ?? [];
}

/** Resolve the known Antigravity context window cap for a model id, if any. */
export function getAgyContextWindowCap(modelId: string | undefined): number | undefined {
  if (!modelId) return undefined;
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const withoutProvider = trimmed.startsWith(`${AGY_PROVIDER_ID}/`)
    ? trimmed.slice(AGY_PROVIDER_ID.length + 1)
    : trimmed;
  const { base } = splitModelId(withoutProvider);
  return MODEL_CONTEXT_WINDOW_CAPS[base];
}

/** Resolve the context window to advertise for a discovered Antigravity model. */
export function getAgyContextWindow(modelId: string | undefined): number {
  return getAgyContextWindowCap(modelId) ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * Clamp ACP-reported context window size to any known Antigravity model cap.
 * `agy acp` can still report the underlying 1M API window for models whose
 * Antigravity surface window is capped lower (e.g. Gemini 4 Neon at 512K).
 */
export function clampAgyContextUsage(
  modelId: string | undefined,
  context: { used: number; size: number } | undefined
): { used: number; size: number } | undefined {
  if (!context) return undefined;
  const cap = getAgyContextWindowCap(modelId);
  if (cap && context.size > cap) {
    return { used: context.used, size: cap };
  }
  return context;
}

export interface AgyCompactionUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

/**
 * Filter out ACP `usage_update` totals emitted by `/compact`'s own summarization
 * call (`CHECKPOINT`), which report pre-compaction input + summary output rather
 * than the compacted context size.
 */
export function resolveAgyPostCompactionTokens(
  reportedTokens: number | undefined,
  tokensBefore: number | undefined,
  usage: AgyCompactionUsageLike | undefined
): number | undefined {
  if (typeof reportedTokens !== "number" || !Number.isFinite(reportedTokens) || reportedTokens <= 0) {
    return undefined;
  }
  if (
    typeof tokensBefore === "number" &&
    Number.isFinite(tokensBefore) &&
    tokensBefore > 0 &&
    reportedTokens >= tokensBefore
  ) {
    return undefined;
  }
  if (usage) {
    const positive = (value: number | undefined) =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    const promptTokens =
      positive(usage.inputTokens) + positive(usage.cachedReadTokens) + positive(usage.cachedWriteTokens);
    const computedTotal = promptTokens + positive(usage.outputTokens);
    const totalTokens = positive(usage.totalTokens) || computedTotal;
    if (
      (totalTokens > 0 && reportedTokens === totalTokens) ||
      (computedTotal > 0 && reportedTokens === computedTotal) ||
      (promptTokens > 0 && reportedTokens === promptTokens)
    ) {
      return undefined;
    }
  }
  return reportedTokens;
}

/** Whether a model selection belongs to the Antigravity pipe. */
export function isAgyModel(model: { provider?: string } | undefined): boolean {
  return model?.provider === AGY_PROVIDER_ID;
}

/** Whether a `<provider>/<id>` model ref string targets Antigravity. */
export function isAgyModelRef(modelRef: string | undefined): boolean {
  return typeof modelRef === "string" && modelRef.startsWith(`${AGY_PROVIDER_ID}/`);
}

/**
 * Whether this Pi process is running as a child of a multi-user chat gateway
 * (Discord or WhatsApp). Google Antigravity Additional Terms §6(c) prohibit
 * sharing individual entitlements across multiple users, so Antigravity stays
 * disabled inside gateway child processes.
 */
export function isGatewayChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.PI_ENHANCED_DISCORD_GATEWAY_CHILD === "1" ||
    env.PI_ENHANCED_WHATSAPP_GATEWAY_CHILD === "1"
  );
}

/**
 * Clamp a requested thinking level to one this model actually offers.
 *
 * Pi can hold a level the model does not advertise (for example `max` on a
 * model whose catalog stops at `xhigh`). Both the color and the value sent to
 * `agy` must use the same clamped level, or the spinner would show one tier
 * while the agent runs at another.
 */
export function clampEffort(
  level: string | undefined,
  efforts: readonly AgyEffort[] | undefined
): AgyEffort | undefined {
  if (!efforts || efforts.length === 0) return undefined;
  if (level && efforts.includes(level as AgyEffort)) return level as AgyEffort;
  if (!level) return undefined;
  // Nearest supported level at or below the request, else the highest offered.
  const order = EFFORT_ORDER;
  const requested = order.indexOf(level as AgyEffort);
  if (requested >= 0) {
    for (let i = requested; i >= 0; i -= 1) {
      const candidate = order[i]!;
      if (efforts.includes(candidate)) return candidate;
    }
  }
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const candidate = order[i]!;
    if (efforts.includes(candidate)) return candidate;
  }
  return undefined;
}

/** Map the agent's two axes from a selectable model plus Pi's thinking level. */
export function toAgentConfig(
  entry: AgyModelEntry | undefined,
  thinkingLevel?: string
): { model?: string; effort?: string } {
  if (!entry) return {};
  return { model: entry.id, effort: clampEffort(thinkingLevel, entry.efforts) };
}

/**
 * Register discovered models as virtual models.
 * Existing registrations with the same id are replaced.
 */
export function registerModelCatalog(
  pi: ExtensionAPI,
  models: AgyModelEntry[],
  previous: AgyModelEntry[] = []
): AgyModelEntry[] {
  const currentIds = new Set(models.map((model) => model.id));
  for (const stale of previous) {
    if (!currentIds.has(stale.id)) {
      try {
        pi.unregisterVirtualModel(AGY_PROVIDER_ID, stale.id);
      } catch {
        // Ignore unknown ids.
      }
    }
  }

  for (const model of models) {
    pi.registerVirtualModel({
      provider: AGY_PROVIDER_ID,
      id: model.id,
      name: model.name,
      // Reasoning effort is its own axis; expose it through Pi thinking levels
      // instead of encoding it in the model id.
      thinkingLevels: (model.efforts.length > 0 ? model.efforts : ["high"]) as never,
      contextWindow: getAgyContextWindow(model.id),
      maxTokens: MAX_OUTPUT_TOKENS,
      input: ["text", "image"],
      route() {
        const err = new Error(
          `'${AGY_PROVIDER_ID}/${model.id}' is handled by Antigravity's own agent loop (pipe mode), not by Pi. ` +
            "Pi never streams this model. If this appears, the turn bypassed pipe mode — report it."
        );
        err.name = "AcpError";
        throw err;
      },
    });
  }

  return models;
}
