import type { Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AccountStore } from "../../accounts/store.ts";
import { createLazyLoader } from "../../lazy-load.ts";
import { maskedKeyIdentity } from "../../ux/usage/identity.ts";
import { lazyStream } from "../lazy-stream.ts";
import { isProviderNetworkEnabled } from "../network.ts";
import { BASE_URL, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts";
import { openKodoAccountId } from "./credentials.ts";
import { buildOpenKodoModels, discoverOpenKodoModels, loadOpenKodoCatalog, removeOpenKodoCatalog, saveOpenKodoCatalog } from "./models.ts";

const openKodoHttp = createLazyLoader(() => import("./http.ts"));

/** Failover on 429 and 402 only; auth, plan-exclusion (403), and billing policy errors never rotate. */
export function canFailoverOpenKodo(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status: unknown }).status : undefined;
  if (status === 402 || status === 429) return true;
  if (status !== undefined) return false;
  if (/billing_error|subscription_required|insufficient_credits|payment_required|model_not_in_plan|forbidden|\b401\b|\b403\b/i.test(text)) return false;
  return /\b429\b|\bratelimit|rate.?limit|quota|insufficient_credits|resource.?exhausted/i.test(text);
}

/** API-key only; website OAuth is used to subscribe, not to mint inference credentials. */
export function registerOpenKodoProvider(pi: ExtensionAPI): void {
  const store = AccountStore.getInstance();
  const localKey = () => process.env.OPENKODO_API_KEY?.trim() || store.getActive(PROVIDER_ID)?.apiKey;
  let resolvedKey = localKey();
  let loadedCacheKey: string | undefined = resolvedKey;
  const initial = resolvedKey ? loadOpenKodoCatalog(resolvedKey) : undefined;
  let models = initial ? buildOpenKodoModels(initial) : [];
  let cachedModelIds = new Set(initial?.entries.map(entry => entry.id));
  const setModels = (next: typeof models, ids: Set<string>, key: string | undefined) => {
    models = next;
    cachedModelIds = ids;
    loadedCacheKey = key;
  };
  const resolveKey = async (credential: { key?: string } | undefined,
    env: (name: string) => Promise<string | undefined>, forceReload = false) => {
    if (forceReload) store.reloadIfModified(false, 0);
    else store.reloadIfModified();
    const candidates = [
      { key: credential?.key?.trim(), source: "stored credential" },
      { key: (await env("OPENKODO_API_KEY"))?.trim(), source: "OPENKODO_API_KEY" },
      { key: localKey(), source: "OPENKODO_API_KEY or account store" },
    ];
    const selected = candidates.find(candidate => candidate.key);
    resolvedKey = selected?.key;
    return selected as { key: string; source: string } | undefined;
  };
  const apiKey = {
    name: "OpenKodo API key",
    async login(interaction: { prompt: (opts: unknown) => Promise<string>; signal: AbortSignal; notify: (n: unknown) => void }) {
      const key = (await interaction.prompt({ type: "secret", message: "Enter your OpenKodo API key:",
        placeholder: "ok_live_…", signal: interaction.signal })).trim();
      if (!key) throw new Error("No OpenKodo API key provided.");
      interaction.signal.throwIfAborted();
      interaction.notify({ type: "progress", message: "Validating OpenKodo key and discovering models…" });
      const { probeOpenKodoKey } = await openKodoHttp.load();
      await probeOpenKodoKey(key, interaction.signal);
      interaction.signal.throwIfAborted();
      const catalog = await discoverOpenKodoModels(key, interaction.signal);
      interaction.signal.throwIfAborted();
      saveOpenKodoCatalog(catalog);
      const existing = store.list(PROVIDER_ID).find(account => account.apiKey === key);
      const id = existing?.id ?? openKodoAccountId(key);
      store.upsert({ ...existing, id, provider: PROVIDER_ID, type: "api_key", apiKey: key,
        label: existing?.label ?? maskedKeyIdentity(key), createdAt: existing?.createdAt ?? Date.now(), updatedAt: Date.now(),
        disabledCause: undefined, blockedUntil: null, blockedReason: null });
      store.setActive(PROVIDER_ID, id);
      resolvedKey = key;
      setModels(buildOpenKodoModels(catalog), new Set(catalog.entries.map(entry => entry.id)), key);
      interaction.notify({ type: "progress", message: `${models.length} models discovered.` });
      return { type: "api_key", key };
    },
    async check({ ctx, credential }: { ctx: { env: (name: string) => Promise<string | undefined> }; credential?: { key?: string } }) {
      const key = await resolveKey(credential, name => ctx.env(name), false);
      return key ? { type: "api_key", source: key.source } : undefined;
    },
    async resolve({ ctx, credential }: { ctx: { env: (name: string) => Promise<string | undefined> }; credential?: { key?: string } }) {
      const key = await resolveKey(credential, name => ctx.env(name), true);
      return key ? { auth: { apiKey: key.key }, source: key.source } : undefined;
    },
  };
  const startStream = (model: Parameters<Provider<"openai-completions">["streamSimple"]>[0],
    transcript: Parameters<Provider<"openai-completions">["streamSimple"]>[1],
    options: SimpleStreamOptions | OpenAICompletionsOptions | undefined, simple: boolean) => lazyStream(model, options as SimpleStreamOptions | undefined, async () => {
    const [{ executeWithMultiAccountFailover }, { streamOpenKodo }] = await Promise.all([
      import("../../accounts/wrapper.ts"), import("./stream.ts"),
    ]);
    const account = options?.apiKey?.trim()
      ? store.list(PROVIDER_ID).find(account => account.apiKey === options.apiKey?.trim()) : undefined;
    if (account && options?.sessionId) {
      const { AccountBalancer } = await import("../../accounts/balancer.ts");
      AccountBalancer.getInstance().recordSessionBinding(options.sessionId, PROVIDER_ID, account.id);
    }
    return () => executeWithMultiAccountFailover(PROVIDER_ID,
      model, transcript, options as SimpleStreamOptions | undefined,
      (m, ctx, opts, resolvedAuth) => streamOpenKodo(m as Parameters<Provider<"openai-completions">["streamSimple"]>[0], ctx, { ...opts, apiKey: resolvedAuth.token },
        simple) as unknown as ReturnType<typeof streamOpenKodo>,
      canFailoverOpenKodo);
  });
  const provider: Provider<"openai-completions"> = {
    id: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: BASE_URL, auth: { apiKey: apiKey as unknown as Provider<"openai-completions">["auth"]["apiKey"] },
    getModels: () => models,
    async refreshModels(context) {
      context.signal.throwIfAborted();
      const key = context.credential?.type === "api_key" ? context.credential.key?.trim() : resolvedKey ?? localKey();
      if (!key || !context.allowNetwork || !isProviderNetworkEnabled()) {
        if (key === loadedCacheKey) return;
        const cached = key ? loadOpenKodoCatalog(key) : undefined;
        await context.publish({ update: () => {
          setModels(cached ? buildOpenKodoModels(cached) : [], new Set(cached?.entries.map(entry => entry.id)), key);
        } });
        return;
      }
      const cached = loadOpenKodoCatalog(key);
      const useCached = async () => context.publish({ update: () => {
        setModels(cached ? buildOpenKodoModels(cached) : [], new Set(cached?.entries.map(entry => entry.id)), key);
      } });
      try {
        const catalog = await discoverOpenKodoModels(key, context.signal);
        await context.publish({ update: () => {
          saveOpenKodoCatalog(catalog);
          resolvedKey = key;
          setModels(buildOpenKodoModels(catalog), new Set(catalog.entries.map(entry => entry.id)), key);
        } });
      } catch (error) {
        if (!context.signal.aborted) {
          const { OpenKodoHttpError } = await openKodoHttp.load();
          if (error instanceof OpenKodoHttpError && (error.status === 401 || error.status === 403)) {
            await context.publish({ update: () => { removeOpenKodoCatalog(key); setModels([], new Set(), key); } });
          } else await useCached();
        }
        throw error;
      }
    },
    filterModels(available, credential) {
      const key = credential?.type === "api_key" ? credential.key?.trim() : resolvedKey ?? localKey();
      if (!key) return [];
      const ids = key === loadedCacheKey
        ? cachedModelIds
        : new Set(loadOpenKodoCatalog(key)?.entries.map(entry => entry.id));
      return available.filter(model => ids.has(model.id));
    },
    stream: (model, transcript, options) => startStream(model, transcript, options as OpenAICompletionsOptions | undefined, false),
    streamSimple: (model, transcript, options) => startStream(model, transcript, options, true),
  };
  pi.registerProvider(provider);
}
