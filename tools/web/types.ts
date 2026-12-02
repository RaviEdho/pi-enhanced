/**
 * Core type definitions for web search subsystem.
 */

export type SearchProviderId = "brave" | "tavily" | "antigravity" | "tinyfish" | "exa" | "parallel";

/** Default fallback order for web_search (mirrors the historic built-in order). */
export const DEFAULT_SEARCH_PROVIDER_ORDER: readonly SearchProviderId[] = [
  "brave",
  "tavily",
  "antigravity",
  "tinyfish",
  "exa",
  "parallel",
];

/** Display names for search providers (settings editor + tool rendering). */
export const SEARCH_PROVIDER_LABELS: Record<SearchProviderId, string> = {
  brave: "Brave",
  tavily: "Tavily",
  antigravity: "Google Antigravity",
  tinyfish: "TinyFish",
  exa: "Exa",
  parallel: "Parallel",
};

/**
 * Normalize a user-provided provider order against the known provider ids:
 * keep valid ids in order (deduped), then append any missing defaults so a
 * newly added provider still participates. Empty/invalid input falls back to
 * the default order.
 */
export function resolveProviderOrder(
  saved: readonly string[] | undefined,
  all: readonly string[],
  fallback: readonly string[],
): string[] {
  if (!saved?.length) return [...fallback];
  const seen = new Set<string>();
  const order: string[] = [];
  for (const id of saved) {
    if (all.includes(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  for (const id of fallback) {
    if (!seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  return order.length ? order : [...fallback];
}

export interface SearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
  ageSeconds?: number;
}

export interface SearchCitation {
  url: string;
  title?: string;
  citedText?: string;
}

export interface SearchResponse {
  provider: SearchProviderId | "none";
  query: string;
  answer?: string;
  sources: SearchSource[];
  citations?: SearchCitation[];
  searchQueries?: string[];
  durationMs?: number;
}

export interface SearchParams {
  query: string;
  recency?: "day" | "week" | "month" | "year";
  limit?: number;
  provider?: SearchProviderId;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SearchResultDetails {
  response: SearchResponse;
  error?: string;
}
