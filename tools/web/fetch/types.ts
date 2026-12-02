/**
 * Type definitions for web fetch subsystem.
 */

export type FetchProviderId = "tinyfish" | "parallel" | "exa" | "tavily" | "jina";

/** Default fallback order for web_fetch (mirrors the historic built-in order). */
export const DEFAULT_FETCH_PROVIDER_ORDER: readonly FetchProviderId[] = [
  "tinyfish",
  "parallel",
  "exa",
  "tavily",
  "jina",
];

/** Display names for fetch providers (settings editor + tool rendering). */
export const FETCH_PROVIDER_LABELS: Record<FetchProviderId, string> = {
  tinyfish: "TinyFish",
  parallel: "Parallel",
  exa: "Exa",
  tavily: "Tavily",
  jina: "Jina Reader",
};

/**
 * Normalize a user-provided provider order against the known provider ids:
 * keep valid ids in order (deduped), then append any missing defaults so a
 * newly added provider still participates. Empty/invalid input falls back to
 * the default order. Delegates to the shared search-order resolver.
 */
export { resolveProviderOrder as resolveFetchProviderOrder } from "../types.js";

export interface FetchParams {
  url: string;
  purpose?: string;
  maxCharacters?: number;
  provider?: FetchProviderId;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface FetchResponse {
  provider: FetchProviderId | "none";
  url: string;
  title?: string;
  content: string;
  publishedDate?: string;
  durationMs?: number;
  truncated?: boolean;
  totalCharacters?: number;
}
