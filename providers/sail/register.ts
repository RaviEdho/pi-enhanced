import type { ApiKeyAuth, ApiKeyCredential, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AccountStore } from "../../accounts/store.ts";
import { createLazyLoader } from "../../lazy-load.ts";
import { maskedKeyIdentity } from "../../ux/usage/identity.ts";
import { lazyStream } from "../lazy-stream.ts";
import { isProviderNetworkEnabled } from "../network.ts";
import { BASE_URL, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts";
import { sailAccountId } from "./credentials.ts";
import {
  buildSailModels,
  discoverSailModels,
  loadSailCatalog,
  removeSailCatalog,
  saveSailCatalog,
} from "./models.ts";

const sailHttp = createLazyLoader(() => import("./http.ts"));

/** API-key provider for Sail Research inference (ASAP, Balanced, and Flex service tiers). */
export function registerSailProvider(pi: ExtensionAPI): void {
  const store = AccountStore.getInstance();
  const storedKey = () => store.getActive(PROVIDER_ID)?.apiKey;
  const localKey = () => process.env.SAIL_API_KEY?.trim() || storedKey();
  let resolvedKey = localKey();
  let loadedCacheKey: string | undefined = resolvedKey;
  const initial = resolvedKey ? loadSailCatalog(resolvedKey) : undefined;
  let models = initial ? buildSailModels(initial) : [];
  let cachedModelIds = new Set(models.map(model => model.id));
  const setModels = (next: typeof models, key: string | undefined) => {
    models = next;
    loadedCacheKey = key;
    cachedModelIds = new Set(next.map(model => model.id));
  };

  const resolveKey = async (
    credential: ApiKeyCredential | undefined,
    env: (name: string) => Promise<string | undefined>,
    forceReload = false,
  ): Promise<{ key: string; source: string } | undefined> => {
    if (forceReload) store.reloadIfModified(false, 0);
    else store.reloadIfModified();
    const candidates = [
      { key: credential?.key?.trim(), source: "stored credential" },
      { key: (await env("SAIL_API_KEY"))?.trim(), source: "SAIL_API_KEY" },
      { key: process.env.SAIL_API_KEY?.trim(), source: "SAIL_API_KEY" },
      { key: storedKey(), source: "account store" },
    ];
    const selected = candidates.find(candidate => candidate.key);
    resolvedKey = selected?.key;
    return selected ? { key: selected.key!, source: selected.source } : undefined;
  };

  const apiKey: ApiKeyAuth = {
    name: "Sail Research API key",
    async login(interaction) {
      const key = (await interaction.prompt({
        type: "secret",
        message: "Enter your Sail Research API key:",
        placeholder: "sk_…",
        signal: interaction.signal,
      })).trim();
      if (!key) throw new Error("No Sail Research API key provided.");
      interaction.signal.throwIfAborted();
      interaction.notify({ type: "progress", message: "Validating Sail API key and discovering models…" });
      const catalog = await discoverSailModels(key, interaction.signal, true);
      interaction.signal.throwIfAborted();
      saveSailCatalog(catalog);
      const existing = store.list(PROVIDER_ID).find(account => account.apiKey === key);
      const id = existing?.id ?? sailAccountId(key);
      store.upsert({
        ...existing,
        id,
        provider: PROVIDER_ID,
        type: "api_key",
        apiKey: key,
        label: existing?.label ?? maskedKeyIdentity(key),
        createdAt: existing?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        disabledCause: undefined,
        blockedUntil: null,
        blockedReason: null,
      });
      store.setActive(PROVIDER_ID, id);
      resolvedKey = key;
      setModels(buildSailModels(catalog), key);
      interaction.notify({
        type: "progress",
        message: `${catalog.entries.length} models (${models.length} tier variants) discovered.`,
      });
      return { type: "api_key", key };
    },
    async check({ ctx, credential }) {
      const key = await resolveKey(credential, name => ctx.env(name), false);
      return key ? { type: "api_key", source: key.source } : undefined;
    },
    async resolve({ ctx, credential }) {
      const key = await resolveKey(credential, name => ctx.env(name), true);
      return key ? { auth: { apiKey: key.key }, source: key.source } : undefined;
    },
  };

  const startStream = (
    model: Parameters<Provider<"openai-completions">["streamSimple"]>[0],
    transcript: Parameters<Provider<"openai-completions">["streamSimple"]>[1],
    options: SimpleStreamOptions | OpenAICompletionsOptions | undefined,
    simple: boolean,
  ) => lazyStream(model, options as SimpleStreamOptions | undefined, async () => {
    const [{ executeWithMultiAccountFailover }, { streamSail, canFailoverSail }] = await Promise.all([
      import("../../accounts/wrapper.ts"),
      import("./stream.ts"),
    ]);
    const key = options?.apiKey?.trim();
    store.reloadIfModified(false, 0);
    const preferred = key ? store.list(PROVIDER_ID).find(account => account.apiKey === key) : undefined;
    if (preferred && options?.sessionId) {
      const { AccountBalancer } = await import("../../accounts/balancer.ts");
      AccountBalancer.getInstance().recordSessionBinding(options.sessionId, PROVIDER_ID, preferred.id);
    }
    if (key && !preferred) {
      return () => streamSail(model, transcript, { ...options, apiKey: key }, simple);
    }
    return () => executeWithMultiAccountFailover(
      PROVIDER_ID,
      model,
      transcript,
      options as SimpleStreamOptions | undefined,
      (m, ctx, opts, resolvedAuth) => streamSail(
        m as Parameters<Provider<"openai-completions">["streamSimple"]>[0],
        ctx,
        { ...opts, apiKey: resolvedAuth.token },
        simple,
      ) as unknown as ReturnType<typeof streamSail>,
      canFailoverSail,
      preferred?.id,
    );
  });

  const provider: Provider<"openai-completions"> = {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    baseUrl: BASE_URL,
    auth: { apiKey },
    getModels: () => models,
    async refreshModels(context) {
      context.signal.throwIfAborted();
      const key = context.credential?.type === "api_key"
        ? context.credential.key?.trim()
        : resolvedKey ?? localKey();
      if (!key || !context.allowNetwork || !isProviderNetworkEnabled()) {
        if (key === loadedCacheKey) return;
        const cached = key ? loadSailCatalog(key) : undefined;
        await context.publish({
          update: () => { setModels(cached ? buildSailModels(cached) : [], key); },
        });
        return;
      }
      const cached = loadSailCatalog(key);
      const useCached = async () => context.publish({
        update: () => { setModels(cached ? buildSailModels(cached) : [], key); },
      });
      try {
        const catalog = await discoverSailModels(key, context.signal, context.force);
        await context.publish({
          update: () => {
            saveSailCatalog(catalog);
            resolvedKey = key;
            setModels(buildSailModels(catalog), key);
          },
        });
      } catch (error) {
        if (!context.signal.aborted) {
          const { SailHttpError } = await sailHttp.load();
          if (error instanceof SailHttpError && (error.status === 401 || error.status === 403)) {
            await context.publish({
              update: () => {
                removeSailCatalog(key);
                setModels([], key);
              },
            });
          } else {
            await useCached();
          }
        }
        throw error;
      }
    },
    filterModels(available, credential) {
      const key = credential?.type === "api_key"
        ? credential.key?.trim()
        : resolvedKey ?? localKey();
      if (!key) return [];
      const ids = key === loadedCacheKey
        ? cachedModelIds
        : (() => {
            const catalog = loadSailCatalog(key);
            return catalog ? new Set(buildSailModels(catalog).map(model => model.id)) : undefined;
          })();
      if (!ids || ids.size === 0) return [];
      return available.filter(model => ids.has(model.id));
    },
    stream: (model, transcript, options) => startStream(model, transcript, options as OpenAICompletionsOptions | undefined, false),
    streamSimple: (model, transcript, options) => startStream(model, transcript, options, true),
  };

  pi.registerProvider(provider);
}
