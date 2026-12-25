import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ApiKeyAuth, ApiKeyCredential, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AccountStore } from "../../accounts/store.ts";
import { createLazyLoader } from "../../lazy-load.ts";
import { maskedKeyIdentity } from "../../ux/usage/identity.ts";
import { lazyStream } from "../lazy-stream.ts";
import { isProviderNetworkEnabled } from "../network.ts";
import { PROVIDER_ID, PROVIDER_NAME, TOKENHARBOR_BASE_URL } from "./constants.ts";
import { tokenHarborAccountId } from "./credentials.ts";
import { discoverTokenHarborModels, fetchTokenHarborCatalog, loadTokenHarborCatalog, saveTokenHarborCatalog } from "./models.ts";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";

const tokenHarborAccess = createLazyLoader(() => import("./access.ts"));

/** No startup network requests, hardcoded model catalog, browser cookie import, or Pass inference. */
export function registerTokenHarborProvider(pi: ExtensionAPI): void {
  const store = AccountStore.getInstance();
  const storedKey = () => {
    const account = store.getActive(PROVIDER_ID);
    return account?.apiKey || account?.access;
  };
  const localKey = () => process.env.TOKENHARBOR_API_KEY?.trim() || storedKey();
  let resolvedKey = localKey();
  let loadedCacheKey: string | undefined = resolvedKey;
  let models = resolvedKey ? loadTokenHarborCatalog(resolvedKey)?.models ?? [] : [];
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
      [credential?.key?.trim(), "stored credential"],
      [(await env("TOKENHARBOR_API_KEY"))?.trim(), "TOKENHARBOR_API_KEY"],
      [process.env.TOKENHARBOR_API_KEY?.trim(), "TOKENHARBOR_API_KEY"],
      [storedKey(), "account store"],
    ];
    const result = candidates.find(([key]) => key);
    resolvedKey = result?.[0];
    return result ? { key: result[0]!, source: result[1]! } : undefined;
  };
  const apiKey: ApiKeyAuth = {
    name: "Token Harbor Universal Key",
    async login(interaction) {
      const key = (await interaction.prompt({ type: "secret", message: "Enter your Token Harbor Universal Key:", placeholder: "thk_live_…", signal: interaction.signal })).trim();
      if (!key) throw new Error("No Token Harbor API key provided");
      interaction.signal.throwIfAborted();
      interaction.notify({ type: "progress", message: "Validating Token Harbor key…" });
      // Pi refreshes the model catalog after saving the credential. Don't block login on allowances or public pages.
      await fetchTokenHarborCatalog(key, interaction.signal);
      interaction.signal.throwIfAborted();
      const existing = store.list(PROVIDER_ID).find(account => account.apiKey === key || account.access === key);
      const id = existing?.id ?? tokenHarborAccountId(key);
      store.upsert({ ...existing, id, provider: PROVIDER_ID, type: "api_key", apiKey: key,
        label: existing?.label ?? maskedKeyIdentity(key), createdAt: existing?.createdAt ?? Date.now(), updatedAt: Date.now(),
        disabledCause: undefined, blockedUntil: null, blockedReason: null, requiresAuthRefresh: false });
      store.setActive(PROVIDER_ID, id);
      resolvedKey = key;
      setModels(loadTokenHarborCatalog(key)?.models ?? [], key);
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
  const streamWithAccounts: Provider<"openai-completions">["streamSimple"] = (model, transcript, options) =>
    startStream(model, transcript, options, true);
  const startStream = (
    model: Parameters<Provider<"openai-completions">["streamSimple"]>[0],
    transcript: Parameters<Provider<"openai-completions">["streamSimple"]>[1],
    options: SimpleStreamOptions | OpenAICompletionsOptions | undefined,
    simple: boolean,
  ) => lazyStream(model, options as SimpleStreamOptions | undefined, async () => {
    const [
      { executeWithMultiAccountFailover },
      { streamTokenHarbor, canFailoverTokenHarbor },
      { invalidateTokenHarborAccess, isTokenHarborModelAllowed, refreshTokenHarborAccess },
    ] = await Promise.all([
      import("../../accounts/wrapper.ts"), import("./stream.ts"), tokenHarborAccess.load(),
    ]);
    const key = options?.apiKey?.trim();
    store.reloadIfModified(false, 0);
    const preferred = key ? store.list(PROVIDER_ID).find(account => account.apiKey === key || account.access === key) : undefined;
    if (preferred?.disabledCause) throw new Error("The selected Token Harbor credential is unavailable; run /login tokenharbor.");
    if (!model.id.endsWith(":free")) {
      // Warm all potential credentials before the balancer's synchronous predicate.
      // An explicitly selected key must never be replaced to bypass its coverage.
      if (key) await refreshTokenHarborAccess(key, options?.signal);
      if (!key || preferred) await Promise.all(store.list(PROVIDER_ID).filter(account => !account.disabledCause).map(async account => {
        const token = account.apiKey || account.access;
        if (token && token !== key) await refreshTokenHarborAccess(token, options?.signal).catch(() => invalidateTokenHarborAccess(token));
      }));
    }
    if (key && !isTokenHarborModelAllowed(key, model.id)) throw new Error("The model is not verified as Pass-covered or an explicit free route for the selected Token Harbor key; refresh models or choose another model.");
    // An explicit unmanaged key must never be replaced by the stored pool.
    if (key && !preferred) {
      return () => streamTokenHarbor(model, transcript, options, {
        account: { id: tokenHarborAccountId(key), provider: PROVIDER_ID, type: "api_key", apiKey: key, createdAt: Date.now(), updatedAt: Date.now() },
        token: key,
      }, simple);
    }
    return () => executeWithMultiAccountFailover(PROVIDER_ID, model, transcript, options as SimpleStreamOptions | undefined,
      (m, context, requestOptions, auth) => streamTokenHarbor(m, context, requestOptions, auth, simple), canFailoverTokenHarbor, preferred?.id);
  });
  const provider: Provider<"openai-completions"> = {
    id: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: TOKENHARBOR_BASE_URL, auth: { apiKey },
    getModels: () => models,
    async refreshModels(context) {
      context.signal.throwIfAborted();
      const key = context.credential?.type === "api_key" ? context.credential.key?.trim() : resolvedKey ?? localKey();
      if (!key || !context.allowNetwork || !isProviderNetworkEnabled()) {
        if (key === loadedCacheKey) return;
        const cached = key ? loadTokenHarborCatalog(key) : undefined;
        await context.publish({ update: () => { setModels(cached?.models ?? [], key); } });
        return;
      }
      const cached = loadTokenHarborCatalog(key);
      const { invalidateTokenHarborAccess, publishTokenHarborAccess, readTokenHarborAccess } = await tokenHarborAccess.load();
      try {
        const access = await readTokenHarborAccess(key, context.signal);
        const catalog = await discoverTokenHarborModels(key, context.signal, context.force, access.listing);
        await context.publish({ update: () => {
          saveTokenHarborCatalog(catalog);
          publishTokenHarborAccess(key, access);
          setModels(catalog.models, key);
          resolvedKey = key;
        } });
      } catch (error) {
        if (!context.signal.aborted) await context.publish({ update: () => {
          invalidateTokenHarborAccess(key);
          setModels(cached?.models ?? [], key);
        } });
        throw error;
      }
    },
    filterModels(available, credential) {
      const key = credential?.type === "api_key" ? credential.key?.trim() : resolvedKey ?? localKey();
      if (!key) return [];
      const ids = key === loadedCacheKey
        ? cachedModelIds
        : (() => {
            const catalog = loadTokenHarborCatalog(key);
            return catalog ? new Set(catalog.models.map(model => model.id)) : undefined;
          })();
      if (!ids || ids.size === 0) return [];
      const access = tokenHarborAccess.peek();
      if (!access) return available.filter(model => ids.has(model.id));
      return available.filter(model => ids.has(model.id) && access.isTokenHarborModelAllowed(key, model.id));
    },
    stream(model, transcript, options) { return startStream(model, transcript, options as OpenAICompletionsOptions | undefined, false); },
    streamSimple: streamWithAccounts,
  };
  pi.registerProvider(provider);
}
