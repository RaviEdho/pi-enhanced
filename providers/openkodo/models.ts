import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Model, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { BASE_URL, MODELS_TIMEOUT_MS, MODELS_URL, PROVIDER_ID, PUBLIC_CATALOG_URL } from "./constants.ts";
import { openKodoCredentialHash } from "./credentials.ts";
import { fetchOpenKodoJson, record } from "./http.ts";

/** Pi reasoning levels, mapped only when OpenKodo advertises the exact name. */
const LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const SUPPORTED_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface OpenKodoPricing {
  inputMicros: number;
  outputMicros: number;
  cacheReadMicros: number;
  cacheWriteMicros: number;
}

export interface OpenKodoModelEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  vision: boolean;
  reasoningEfforts: string[];
  pricing?: OpenKodoPricing;
}

export interface OpenKodoCatalog {
  version: 1;
  credentialHash: string;
  fetchedAt: number;
  source: typeof MODELS_URL;
  entries: OpenKodoModelEntry[];
}

export interface OpenKodoModel extends Model<"openai-completions"> {
  openKodoReasoningEfforts: string[];
  metadataSource: { url: string; verifiedAt: number; pricingFromPublic: boolean };
}

const catalogs = new Map<string, OpenKodoCatalog>();
const root = () => join(homedir(), ".pi/agent/openkodo");
const pathFor = (key: string) => join(root(), `${openKodoCredentialHash(key)}.json`);

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const safeId = (value: unknown): value is string => typeof value === "string"
  && value.length > 0 && value.length <= 200
  && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/.test(value);

/** Only exact advertised effort names; unknown tiers are never invented. */
export function openKodoThinkingLevelMap(efforts: string[]): ThinkingLevelMap {
  const set = new Set(efforts);
  return Object.fromEntries(LEVELS.map(level => [level,
    level === "off" ? set.has("none") ? "none" : null
      : set.has(level) ? level : null,
  ])) as ThinkingLevelMap;
}

function supportedEfforts(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.filter((v): v is string => typeof v === "string" && SUPPORTED_EFFORTS.has(v)))];
}

/** Pricing restates standard rates in micro-dollars per 1M tokens. */
function publicPricing(value: unknown): OpenKodoPricing | undefined {
  const m = record(value);
  if (!m) return undefined;
  const micros = (standard: unknown, peak: unknown): number | undefined => {
    const base = typeof standard === "number" && Number.isFinite(standard) && standard > 0 ? standard : 0;
    const peakRate = typeof peak === "number" && Number.isFinite(peak) && peak > 0 ? peak : 0;
    return base || peakRate ? Math.max(base, peakRate) : undefined;
  };
  const input = micros(m.offpeak_input_price_micros_per_mtok, m.input_price_micros_per_mtok);
  const output = micros(m.offpeak_output_price_micros_per_mtok, m.output_price_micros_per_mtok);
  if (input === undefined && output === undefined) return undefined;
  return {
    inputMicros: input ?? 0,
    outputMicros: output ?? 0,
    cacheReadMicros: typeof m.cached_input_price_micros_per_mtok === "number" && m.cached_input_price_micros_per_mtok > 0
      ? m.cached_input_price_micros_per_mtok : 0,
    cacheWriteMicros: typeof m.cache_write_price_micros_per_mtok === "number" && m.cache_write_price_micros_per_mtok > 0
      ? m.cache_write_price_micros_per_mtok : 0,
  };
}

const microsToUsdPerMtok = (value: number) => value / 1_000_000;

export function buildOpenKodoModels(catalog: OpenKodoCatalog): OpenKodoModel[] {
  return catalog.entries.map(entry => {
    const reasoning = entry.reasoningEfforts.length > 0;
    const pricingFromPublic = !!entry.pricing;
    const cost = entry.pricing
      ? {
          input: microsToUsdPerMtok(entry.pricing.inputMicros),
          output: microsToUsdPerMtok(entry.pricing.outputMicros),
          cacheRead: microsToUsdPerMtok(entry.pricing.cacheReadMicros),
          cacheWrite: microsToUsdPerMtok(entry.pricing.cacheWriteMicros),
        }
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return {
      id: entry.id,
      name: entry.name || entry.id,
      provider: PROVIDER_ID,
      api: "openai-completions" as const,
      baseUrl: BASE_URL,
      input: entry.vision ? (["text", "image"] as const) : (["text"] as const),
      reasoning,
      thinkingLevelMap: reasoning ? openKodoThinkingLevelMap(entry.reasoningEfforts) : undefined,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: reasoning,
        thinkingFormat: "deepseek" as const,
        maxTokensField: "max_tokens" as const,
        supportsLongCacheRetention: false,
      },
      contextWindow: entry.contextWindow,
      maxTokens: entry.maxOutputTokens,
      cost,
      openKodoReasoningEfforts: [...entry.reasoningEfforts],
      metadataSource: { url: catalog.source, verifiedAt: catalog.fetchedAt, pricingFromPublic },
    };
  });
}

export function loadOpenKodoCatalog(key: string): OpenKodoCatalog | undefined {
  const hash = openKodoCredentialHash(key);
  const cached = catalogs.get(hash);
  if (cached) return cached;
  try {
    const value = record(JSON.parse(readFileSync(pathFor(key), "utf8")));
    if (value?.version !== 1 || value.credentialHash !== hash || value.source !== MODELS_URL
      || !positive(value.fetchedAt) || !Array.isArray(value.entries)) return undefined;
    const entries: OpenKodoModelEntry[] = [];
    for (const raw of value.entries) {
      const entry = normalizedEntry(raw, key);
      if (!entry) return undefined;
      entries.push(entry);
    }
    if (!entries.length) return undefined;
    const catalog: OpenKodoCatalog = { version: 1, credentialHash: hash, source: MODELS_URL,
      fetchedAt: value.fetchedAt, entries };
    catalogs.set(hash, catalog);
    return catalog;
  } catch { return undefined; }
}

export function saveOpenKodoCatalog(catalog: OpenKodoCatalog): void {
  catalogs.set(catalog.credentialHash, catalog);
  const path = join(root(), `${catalog.credentialHash}.json`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(catalog), { mode: 0o600 });
    renameSync(temporary, path);
  } catch { try { unlinkSync(temporary); } catch { /* Cache is best-effort. */ } }
}

export function removeOpenKodoCatalog(key: string): void {
  catalogs.delete(openKodoCredentialHash(key));
  try { unlinkSync(pathFor(key)); } catch { /* No snapshot. */ }
}

function normalizedEntry(value: unknown, key: string): OpenKodoModelEntry | undefined {
  const m = record(value);
  if (!m || !safeId(m.id) || m.id.includes(key)) return undefined;
  if (!positive(m.contextWindow) || !positive(m.maxOutputTokens)) return undefined;
  const pricing = m.pricing === undefined ? undefined : record(m.pricing);
  return {
    id: m.id as string,
    name: typeof m.name === "string" && m.name ? m.name.slice(0, 200) : m.id as string,
    contextWindow: m.contextWindow as number,
    maxOutputTokens: m.maxOutputTokens as number,
    vision: m.vision === true,
    reasoningEfforts: supportedEfforts(m.reasoningEfforts),
    pricing: pricing && Number.isFinite(pricing.inputMicros) && Number.isFinite(pricing.outputMicros)
      ? {
          inputMicros: pricing.inputMicros as number,
          outputMicros: pricing.outputMicros as number,
          cacheReadMicros: 0,
          cacheWriteMicros: 0,
        } : undefined,
  };
}

function authEntry(raw: unknown, key: string): OpenKodoModelEntry | undefined {
  const m = record(raw);
  if (!m || !safeId(m.id) || m.id.includes(key)) return undefined;
  const architecture = record(m.architecture);
  const modalities = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : [];
  const context = positive(m.context_length) ? m.context_length as number : undefined;
  const maxOutput = positive(m.max_output_tokens) ? m.max_output_tokens as number
    : positive(m.max_completion_tokens) ? m.max_completion_tokens as number : undefined;
  if (!context || !maxOutput) return undefined;
  return {
    id: m.id as string,
    name: typeof m.name === "string" && m.name ? m.name.slice(0, 200) : m.id as string,
    contextWindow: context,
    maxOutputTokens: maxOutput,
    vision: modalities.includes("image"),
    reasoningEfforts: supportedEfforts(m.reasoning_efforts),
    pricing: undefined,
  };
}

async function fetchPublicPricing(signal?: AbortSignal): Promise<Map<string, OpenKodoPricing>> {
  const out = new Map<string, OpenKodoPricing>();
  try {
    const value = record(await fetchOpenKodoJson(PUBLIC_CATALOG_URL, undefined, signal));
    if (!Array.isArray(value?.models)) return out;
    for (const raw of value.models) {
      const m = record(raw);
      if (!m || m.kind !== "chat" || !safeId(m.code)) continue;
      const pricing = publicPricing(m);
      if (pricing) out.set(m.code as string, pricing);
    }
  } catch { /* Pricing is optional enrichment. */ }
  return out;
}

/**
 * Account-filtered discovery with public pricing enrichment.
 * Catalog fallback policy: verified snapshots only (last cached catalog).
 */
export async function discoverOpenKodoModels(key: string, signal?: AbortSignal): Promise<OpenKodoCatalog> {
  const timeout = AbortSignal.timeout(MODELS_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const value = record(await fetchOpenKodoJson(MODELS_URL, key, combined));
  if (!Array.isArray(value?.data) || value.data.some(entry => typeof record(entry)?.id !== "string")) {
    throw new Error("OpenKodo returned an invalid model catalog.");
  }
  signal?.throwIfAborted();
  const pricing = await fetchPublicPricing(signal);
  const entries = value.data
    .map(entry => authEntry(entry, key))
    .filter((entry): entry is OpenKodoModelEntry => !!entry)
    .map(entry => ({ ...entry, pricing: pricing.get(entry.id) }));
  return { version: 1, credentialHash: openKodoCredentialHash(key), source: MODELS_URL,
    fetchedAt: Date.now(), entries: [...new Map(entries.map(entry => [entry.id, entry])).values()] };
}
