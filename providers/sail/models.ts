import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
  BASE_URL,
  DOCS_CATALOG_TTL_MS,
  DOCS_MODELS_URL,
  DOCS_PRICING_URL,
  MODELS_URL,
  PROVIDER_ID,
} from "./constants.ts";
import { sailCredentialHash } from "./credentials.ts";
import { fetchSailText, probeSailKey, record } from "./http.ts";

export type SailServiceTier = "asap" | "balanced" | "flex";

export interface SailTierPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SailDocsModelEntry {
  baseId: string;
  name: string;
  contextWindow: number;
  vision: boolean;
  reasoning: boolean;
  alwaysOnReasoning: boolean;
  flexOnly: boolean;
  tiers: Partial<Record<SailServiceTier, SailTierPricing>>;
}

export interface SailDocsCatalog {
  version: 1;
  fetchedAt: number;
  modelsUrl: typeof DOCS_MODELS_URL;
  pricingUrl: typeof DOCS_PRICING_URL;
  entries: SailDocsModelEntry[];
}

export interface SailCatalog {
  version: 1;
  credentialHash: string;
  fetchedAt: number;
  source: typeof MODELS_URL;
  docsFetchedAt: number;
  liveIds: string[];
  entries: SailDocsModelEntry[];
  skipped: { id: string; reason: string }[];
}

export interface SailModel extends Model<"openai-completions"> {
  /** Base model ID expected on the wire by Sail's API (without tier suffix). */
  sailBaseModelId: string;
  sailServiceTier: SailServiceTier;
  sailAlwaysOnReasoning: boolean;
  /** Sail does not publish per-model output token caps; maxTokens=0 omits default max_completion_tokens. */
  sailMaxOutputTokensUnknown: true;
  metadataSource: {
    modelsApiUrl: string;
    docsModelsUrl: string;
    docsPricingUrl: string;
    verifiedAt: number;
  };
}

const SERVICE_TIERS: readonly SailServiceTier[] = ["asap", "balanced", "flex"];
const TIER_LABELS: Record<SailServiceTier, string> = {
  asap: "ASAP",
  balanced: "Balanced",
  flex: "Flex",
};

const catalogs = new Map<string, SailCatalog>();
let docsCatalogCache: SailDocsCatalog | undefined;

const root = () => join(homedir(), ".pi/agent/sail");
const catalogPathFor = (key: string) => join(root(), `${sailCredentialHash(key)}.json`);
const docsCatalogPath = () => join(root(), "docs-catalog.json");

const positiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const nonNegativePrice = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const safeId = (value: unknown): value is string =>
  typeof value === "string"
  && value.length > 0
  && value.length <= 200
  && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/.test(value);

function saveJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      /* Cache is best-effort. */
    }
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Parses human-readable token counts from Sail's model page (e.g. "1M", "256K", "262K"). */
export function parseSailContextWindow(raw: string): number | undefined {
  const match = raw.trim().replaceAll(",", "").match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const tokens = Math.round(num * multiplier);
  return positiveInt(tokens) ? tokens : undefined;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'")
    .replaceAll("&#x20;", " ")
    .trim();
}

function parseTierName(raw: string): SailServiceTier | undefined {
  const text = raw.toLowerCase();
  if (text.includes("asap") || text.includes("default")) return "asap";
  if (text.includes("balanced")) return "balanced";
  if (text.includes("flex")) return "flex";
  return undefined;
}

function parseUsdPrice(raw: string): number | undefined {
  const cleaned = raw.replace(/<[^>]+>/g, "").replace(/[$,\s]/g, "").trim();
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return nonNegativePrice(num) ? num : undefined;
}

/**
 * Parses Sail's official public model page (`https://docs.sailresearch.com/models`).
 * Extracts model name, ID, context window, vision, reasoning, always-on reasoning, and Flex-only status.
 */
export function parseSailModelsHtml(html: string): Map<string, Omit<SailDocsModelEntry, "tiers">> {
  const out = new Map<string, Omit<SailDocsModelEntry, "tiers">>();
  const flexHeadingIdx = html.search(/id=["']flex-only-models["']|>Flex-only models</i);

  const rowPattern = /<tr[^>]*class="[^"]*cap-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
  for (const match of html.matchAll(rowPattern)) {
    const rowHtml = match[1] ?? "";
    const rowIndex = match.index ?? 0;
    const flexOnly = flexHeadingIdx !== -1 && rowIndex > flexHeadingIdx;

    const nameMatch = rowHtml.match(/class="cap-model-name">([^<]+)</i);
    const idMatch = rowHtml.match(/aria-label="Copy ([^"]+)"/i)
      ?? rowHtml.match(/Copy ([a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@+-]+)/);
    const ctxMatch = rowHtml.match(
      /class="cap-expand-key">Context<\/span>\s*<span[^>]*class="cap-expand-val"[^>]*>\s*([^<]+?)\s*<\/span>/i,
    );

    const baseId = idMatch?.[1]?.trim();
    const name = nameMatch?.[1] ? decodeHtmlEntities(nameMatch[1]) : baseId;
    const contextWindow = ctxMatch?.[1] ? parseSailContextWindow(ctxMatch[1]) : undefined;
    if (!baseId || !safeId(baseId) || !contextWindow) continue;

    let vision = false;
    let reasoning = false;
    let alwaysOnReasoning = false;
    const capPattern = /<td[^>]*class="([^"]*cap-cell-bool[^"]*)"[^>]*data-cap="([^"]+)"[^>]*>([\s\S]*?)<\/td>/gi;
    for (const capMatch of rowHtml.matchAll(capPattern)) {
      const cls = capMatch[1] ?? "";
      const capName = (capMatch[2] ?? "").trim().toLowerCase();
      const body = capMatch[3] ?? "";
      const enabled = cls.includes("is-true");
      if (capName === "image") vision = enabled;
      if (capName === "reasoning") {
        reasoning = enabled;
        if (enabled && (cls.includes("has-reasoning-note-marker") || /always on/i.test(body))) {
          alwaysOnReasoning = true;
        }
      }
    }

    out.set(baseId, {
      baseId,
      name: name || baseId,
      contextWindow,
      vision,
      reasoning,
      alwaysOnReasoning,
      flexOnly,
    });
  }

  return out;
}

/**
 * Parses Sail's official public pricing markdown (`https://docs.sailresearch.com/pricing.md`).
 * Extracts per-model per-tier input, cached (cacheRead), and output USD/1M token rates.
 * Prompt cache writes are guaranteed and free ($0) on Sail.
 */
export function parseSailPricingMarkdown(markdown: string): Map<string, Partial<Record<SailServiceTier, SailTierPricing>>> {
  const out = new Map<string, Partial<Record<SailServiceTier, SailTierPricing>>>();

  // Scope strictly to the Inference section so Sailbox pricing tables are ignored.
  const inferenceStart = markdown.search(/^##\s+Inference\b/m);
  const sailboxStart = markdown.search(/^##\s+Sailbox\b/m);
  const section = inferenceStart === -1
    ? markdown
    : sailboxStart > inferenceStart
      ? markdown.slice(inferenceStart, sailboxStart)
      : markdown.slice(inferenceStart);

  const tbodyPattern = /<tbody>([\s\S]*?)<\/tbody>/gi;
  for (const tbodyMatch of section.matchAll(tbodyPattern)) {
    const tbody = tbodyMatch[1] ?? "";
    const idMatch = tbody.match(/`([a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@+-]+)`/)
      ?? tbody.match(/Copy ([a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@+-]+)/);
    const baseId = idMatch?.[1]?.trim();
    if (!baseId || !safeId(baseId)) continue;

    const tiers: Partial<Record<SailServiceTier, SailTierPricing>> = out.get(baseId) ?? {};
    const trPattern = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    for (const trMatch of tbody.matchAll(trPattern)) {
      const tr = trMatch[1] ?? "";
      const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m =>
        decodeHtmlEntities((m[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")),
      );
      // First row in a model tbody has 5 cells (Model, Tier, Input, Cached, Output); subsequent rows have 4.
      const offset = cells.length === 5 ? 1 : cells.length === 4 ? 0 : -1;
      if (offset === -1) continue;

      const tier = parseTierName(cells[offset] ?? "");
      const input = parseUsdPrice(cells[offset + 1] ?? "");
      const cacheRead = parseUsdPrice(cells[offset + 2] ?? "");
      const output = parseUsdPrice(cells[offset + 3] ?? "");
      if (!tier || input === undefined || cacheRead === undefined || output === undefined) continue;

      tiers[tier] = { input, output, cacheRead, cacheWrite: 0 };
    }

    if (Object.keys(tiers).length > 0) out.set(baseId, tiers);
  }

  return out;
}

function normalizeTierPricing(value: unknown): SailTierPricing | undefined {
  const r = record(value);
  if (!r) return undefined;
  if (
    !nonNegativePrice(r.input)
    || !nonNegativePrice(r.output)
    || !nonNegativePrice(r.cacheRead)
    || !nonNegativePrice(r.cacheWrite)
  ) {
    return undefined;
  }
  return {
    input: r.input,
    output: r.output,
    cacheRead: r.cacheRead,
    cacheWrite: r.cacheWrite,
  };
}

function normalizeDocsEntry(value: unknown, key?: string): SailDocsModelEntry | undefined {
  const r = record(value);
  if (!r || !safeId(r.baseId) || (key && r.baseId.includes(key))) return undefined;
  if (!positiveInt(r.contextWindow)) return undefined;
  if (typeof r.vision !== "boolean" || typeof r.reasoning !== "boolean") return undefined;
  if (typeof r.alwaysOnReasoning !== "boolean" || typeof r.flexOnly !== "boolean") return undefined;

  const rawTiers = record(r.tiers);
  if (!rawTiers) return undefined;
  const tiers: Partial<Record<SailServiceTier, SailTierPricing>> = {};
  for (const tier of SERVICE_TIERS) {
    if (rawTiers[tier] !== undefined) {
      const parsed = normalizeTierPricing(rawTiers[tier]);
      if (!parsed) return undefined;
      tiers[tier] = parsed;
    }
  }
  if (Object.keys(tiers).length === 0) return undefined;

  return {
    baseId: r.baseId,
    name: typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 200) : r.baseId,
    contextWindow: r.contextWindow,
    vision: r.vision,
    reasoning: r.reasoning,
    alwaysOnReasoning: r.alwaysOnReasoning,
    flexOnly: r.flexOnly,
    tiers,
  };
}

export function loadSailDocsCatalog(): SailDocsCatalog | undefined {
  if (docsCatalogCache) return docsCatalogCache;
  const raw = record(readJson(docsCatalogPath()));
  if (
    raw?.version !== 1
    || raw.modelsUrl !== DOCS_MODELS_URL
    || raw.pricingUrl !== DOCS_PRICING_URL
    || !positiveInt(raw.fetchedAt)
    || !Array.isArray(raw.entries)
  ) {
    return undefined;
  }
  const entries: SailDocsModelEntry[] = [];
  for (const item of raw.entries) {
    const normalized = normalizeDocsEntry(item);
    if (!normalized) return undefined;
    entries.push(normalized);
  }
  if (!entries.length) return undefined;
  docsCatalogCache = {
    version: 1,
    fetchedAt: raw.fetchedAt,
    modelsUrl: DOCS_MODELS_URL,
    pricingUrl: DOCS_PRICING_URL,
    entries,
  };
  return docsCatalogCache;
}

function saveSailDocsCatalog(catalog: SailDocsCatalog): void {
  docsCatalogCache = catalog;
  saveJsonAtomic(docsCatalogPath(), catalog);
}

export async function fetchSailDocsCatalog(signal?: AbortSignal, force = false): Promise<SailDocsCatalog> {
  const existing = loadSailDocsCatalog();
  if (!force && existing && Date.now() - existing.fetchedAt < DOCS_CATALOG_TTL_MS) {
    return existing;
  }
  try {
    const [modelsHtml, pricingMd] = await Promise.all([
      fetchSailText(DOCS_MODELS_URL, signal),
      fetchSailText(DOCS_PRICING_URL, signal),
    ]);
    const parsedModels = parseSailModelsHtml(modelsHtml);
    const parsedPricing = parseSailPricingMarkdown(pricingMd);

    const entries: SailDocsModelEntry[] = [];
    for (const [baseId, meta] of parsedModels.entries()) {
      const tiers = parsedPricing.get(baseId);
      if (!tiers) continue;
      // Enforce Flex-only restriction even if pricing text changes unexpectedly.
      const effectiveTiers: Partial<Record<SailServiceTier, SailTierPricing>> = meta.flexOnly
        ? (tiers.flex ? { flex: tiers.flex } : {})
        : tiers;
      if (Object.keys(effectiveTiers).length === 0) continue;
      entries.push({ ...meta, tiers: effectiveTiers });
    }
    if (entries.length === 0) {
      throw new Error("Sail documentation pages returned no parseable models.");
    }
    const catalog: SailDocsCatalog = {
      version: 1,
      fetchedAt: Date.now(),
      modelsUrl: DOCS_MODELS_URL,
      pricingUrl: DOCS_PRICING_URL,
      entries,
    };
    saveSailDocsCatalog(catalog);
    return catalog;
  } catch (error) {
    if (existing && !signal?.aborted) return existing;
    throw error;
  }
}

export function sailThinkingLevelMap(alwaysOnReasoning: boolean): ThinkingLevelMap {
  return {
    off: alwaysOnReasoning ? null : "none",
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  };
}

export function sailVariantModelId(baseId: string, tier: SailServiceTier): string {
  return tier === "asap" ? baseId : `${baseId}:${tier}`;
}

export function sailVariantDisplayName(name: string, tier: SailServiceTier): string {
  return tier === "asap" ? name : `${name} (${TIER_LABELS[tier]})`;
}

/** Expands each verified model on Sail's models page into its supported service-tier variants. */
export function buildSailModels(catalog: SailCatalog): SailModel[] {
  const models: SailModel[] = [];
  for (const entry of catalog.entries) {
    for (const tier of SERVICE_TIERS) {
      const cost = entry.tiers[tier];
      if (!cost) continue;
      models.push({
        id: sailVariantModelId(entry.baseId, tier),
        name: sailVariantDisplayName(entry.name, tier),
        provider: PROVIDER_ID,
        api: "openai-completions",
        baseUrl: BASE_URL,
        input: entry.vision ? ["text", "image"] : ["text"],
        reasoning: entry.reasoning,
        thinkingLevelMap: entry.reasoning ? sailThinkingLevelMap(entry.alwaysOnReasoning) : undefined,
        compat: {
          supportsStore: false,
          supportsDeveloperRole: true,
          supportsReasoningEffort: entry.reasoning,
          supportsUsageInStreaming: true,
          thinkingFormat: "openai",
          maxTokensField: "max_completion_tokens",
          promptCacheKeyMode: "enabled",
          supportsLongCacheRetention: false,
        },
        contextWindow: entry.contextWindow,
        maxTokens: 0,
        cost: { ...cost },
        sailBaseModelId: entry.baseId,
        sailServiceTier: tier,
        sailAlwaysOnReasoning: entry.alwaysOnReasoning,
        sailMaxOutputTokensUnknown: true,
        metadataSource: {
          modelsApiUrl: catalog.source,
          docsModelsUrl: DOCS_MODELS_URL,
          docsPricingUrl: DOCS_PRICING_URL,
          verifiedAt: Math.min(catalog.fetchedAt, catalog.docsFetchedAt),
        },
      });
    }
  }
  return models;
}

export function loadSailCatalog(key: string): SailCatalog | undefined {
  const hash = sailCredentialHash(key);
  const cached = catalogs.get(hash);
  if (cached) return cached;
  const raw = record(readJson(catalogPathFor(key)));
  if (
    raw?.version !== 1
    || raw.credentialHash !== hash
    || raw.source !== MODELS_URL
    || !positiveInt(raw.fetchedAt)
    || !positiveInt(raw.docsFetchedAt)
    || !Array.isArray(raw.liveIds)
    || !Array.isArray(raw.entries)
    || !Array.isArray(raw.skipped)
  ) {
    return undefined;
  }
  const liveIds = raw.liveIds.filter((id): id is string => safeId(id) && !id.includes(key));
  const entries: SailDocsModelEntry[] = [];
  for (const item of raw.entries) {
    const normalized = normalizeDocsEntry(item, key);
    if (!normalized) return undefined;
    entries.push(normalized);
  }
  const skipped: { id: string; reason: string }[] = [];
  for (const item of raw.skipped) {
    const r = record(item);
    if (r && typeof r.id === "string" && typeof r.reason === "string") {
      skipped.push({ id: r.id, reason: r.reason });
    }
  }
  const catalog: SailCatalog = {
    version: 1,
    credentialHash: hash,
    fetchedAt: raw.fetchedAt,
    source: MODELS_URL,
    docsFetchedAt: raw.docsFetchedAt,
    liveIds,
    entries,
    skipped,
  };
  catalogs.set(hash, catalog);
  return catalog;
}

export function saveSailCatalog(catalog: SailCatalog): void {
  catalogs.set(catalog.credentialHash, catalog);
  saveJsonAtomic(join(root(), `${catalog.credentialHash}.json`), catalog);
}

export function removeSailCatalog(key: string): void {
  catalogs.delete(sailCredentialHash(key));
  try {
    unlinkSync(catalogPathFor(key));
  } catch {
    /* No cached snapshot. */
  }
}

/**
 * Discovers live models for the key via GET /v1/models and restricts the catalog strictly
 * to models published on Sail's official models + pricing pages.
 */
export async function discoverSailModels(
  key: string,
  signal?: AbortSignal,
  forceDocs = false,
): Promise<SailCatalog> {
  const [liveIds, docsCatalog] = await Promise.all([
    probeSailKey(key, signal),
    fetchSailDocsCatalog(signal, forceDocs),
  ]);

  const docsById = new Map(docsCatalog.entries.map(entry => [entry.baseId, entry]));
  const liveSet = new Set(liveIds);
  const entries: SailDocsModelEntry[] = [];
  const skipped: { id: string; reason: string }[] = [];

  // Preserve the official models-page ordering while intersecting with runtime /v1/models availability.
  for (const docEntry of docsCatalog.entries) {
    if (liveSet.has(docEntry.baseId)) {
      entries.push(docEntry);
    }
  }
  for (const id of liveIds) {
    if (!docsById.has(id)) {
      skipped.push({ id, reason: "Not listed on https://docs.sailresearch.com/models" });
    }
  }

  return {
    version: 1,
    credentialHash: sailCredentialHash(key),
    fetchedAt: Date.now(),
    source: MODELS_URL,
    docsFetchedAt: docsCatalog.fetchedAt,
    liveIds,
    entries,
    skipped,
  };
}
