/**
 * Central web search orchestration pipeline.
 *
 * Resolves candidate search providers, executes with automatic failover,
 * and post-filters results leniently.
 */

import { AntigravitySearchProvider } from "./providers/antigravity.js";
import { SearchProvider } from "./providers/base.js";
import { BraveSearchProvider } from "./providers/brave.js";
import { ExaSearchProvider } from "./providers/exa.js";
import { ParallelSearchProvider } from "./providers/parallel.js";
import { TavilySearchProvider } from "./providers/tavily.js";
import { TinyFishSearchProvider } from "./providers/tinyfish.js";
import { applyQueryConstraints, parseSearchQuery } from "./query.js";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import {
  DEFAULT_SEARCH_PROVIDER_ORDER,
  resolveProviderOrder,
  type SearchParams,
  type SearchProviderId,
  type SearchResponse,
} from "./types.js";

export class SearchPipeline {
  private static instance?: SearchPipeline;
  private providers: Map<SearchProviderId, SearchProvider> = new Map();

  private constructor() {
    this.register(new BraveSearchProvider());
    this.register(new TavilySearchProvider());
    this.register(new AntigravitySearchProvider());
    this.register(new TinyFishSearchProvider());
    this.register(new ExaSearchProvider());
    this.register(new ParallelSearchProvider());
  }

  public static getInstance(): SearchPipeline {
    if (!SearchPipeline.instance) {
      SearchPipeline.instance = new SearchPipeline();
    }
    return SearchPipeline.instance;
  }

  public register(provider: SearchProvider): void {
    this.providers.set(provider.id, provider);
  }

  public getProvider(id: SearchProviderId): SearchProvider | undefined {
    return this.providers.get(id);
  }

  /**
   * Determine ordered candidate providers for a search request.
   *
   * Order comes from the `web.searchOrder` setting (read per request so
   * changes apply immediately); within that order only providers that are
   * currently available (API key / OAuth) are tried. An explicit provider
   * bypasses the order entirely.
   */
  public async getCandidates(explicitProvider?: SearchProviderId): Promise<SearchProvider[]> {
    if (explicitProvider) {
      const explicit = this.providers.get(explicitProvider);
      if (explicit) return [explicit];
      throw new Error(`Requested search provider "${explicitProvider}" is not registered`);
    }

    const saved = EnhancedSettingsStore.getInstance().get("web.searchOrder");
    const order = resolveProviderOrder(
      saved,
      [...this.providers.keys()],
      DEFAULT_SEARCH_PROVIDER_ORDER,
    );

    const candidates: SearchProvider[] = [];
    for (const id of order) {
      const provider = this.providers.get(id as SearchProviderId);
      if (provider && (await provider.isAvailable())) candidates.push(provider);
    }
    return candidates;
  }

  /**
   * Execute search with transparent provider failover.
   */
  public async execute(
    params: SearchParams,
    onProviderAttempt?: (provider: SearchProviderId) => void
  ): Promise<{ response: SearchResponse; notes: string[] }> {
    const candidates = await this.getCandidates(params.provider);
    if (candidates.length === 0) {
      throw new Error(
        "No web search provider is currently available. Configure an API key (/login brave, /login tavily, /login tinyfish, /login exa, /login parallel) or Google Antigravity account."
      );
    }

    const parsedQuery = parseSearchQuery(params.query);
    const errors: Array<{ provider: string; error: string }> = [];

    for (const candidate of candidates) {
      if (params.signal?.aborted) {
        throw new Error("Search aborted by user");
      }

      onProviderAttempt?.(candidate.id);

      try {
        const response = await candidate.search(params);

        // Check if response has any content
        if (response.sources.length === 0 && !response.answer?.trim()) {
          throw new Error("Provider returned zero search results");
        }

        // Apply lenient query constraints (site:, inurl:, intitle:, etc.)
        let finalSources = response.sources;
        const notes: string[] = [];

        if (parsedQuery.hasConstraints && response.sources.length > 0) {
          const filtered = applyQueryConstraints(response.sources, parsedQuery);
          finalSources = filtered.sources;
          for (const droppedConstraint of filtered.dropped) {
            notes.push(`no results matched \`${droppedConstraint}\`; constraint was relaxed`);
          }
        }

        return {
          response: {
            ...response,
            sources: finalSources,
          },
          notes,
        };
      } catch (err: any) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ provider: candidate.label, error: message });
      }
    }

    const summary = errors.map((e) => `${e.provider}: ${e.error}`).join("; ");
    throw new Error(`All web search providers failed (${summary})`);
  }
}
