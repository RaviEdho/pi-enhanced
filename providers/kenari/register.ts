import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ApiKeyAuth, ApiKeyCredential, Credential, OAuthAuth, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AccountStore } from "../../accounts/store.ts";
import { lazyStream } from "../lazy-stream.ts";
import { isProviderNetworkEnabled } from "../network.ts";
import { KENARI_API_BASE_URL, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts";
import { DEFAULT_KENARI_MODELS, fetchKenariModels, loadCachedModels } from "./models.ts";
import { getKenariApiKey, resolveKenariApiKey } from "./credentials.ts";
import { fetchKenariBillingInfo, fetchKenariPlans, filterKenariModelsForBilling, getCachedKenariBilling, getKenariPlanType, loadCachedPlans } from "./plan.ts";

/** Register cached Kenari discovery; defer live requests and streaming code. */
export async function registerKenariProvider(pi: ExtensionAPI): Promise<void> {
  const store = AccountStore.getInstance();
  let models = loadCachedModels() || DEFAULT_KENARI_MODELS;
  let cachedPlans = loadCachedPlans();
  let initialDiskCacheLoaded = true;
  const credentialKey = (credential?: Credential) => credential?.type === "api_key" ? credential.key
    : credential?.type === "oauth" ? getKenariApiKey(credential) : undefined;
  const getBilling = (token?: string) => {
    const cached = getCachedKenariBilling(token);
    if (cached) return cached;
    const account = store.getActive(PROVIDER_ID);
    return account && token && (account.apiKey === token || account.access === token) &&
      account.planType && account.planType !== "Free" && account.planType !== "PAYG"
      ? { planName: account.planType, availableMicroIdr: 0, hasBalance: false, fetchedAt: account.updatedAt }
      : null;
  };
  const resolveKey = async (
    credential: ApiKeyCredential | undefined,
    env: (name: string) => Promise<string | undefined>,
  ): Promise<{ key: string; source: string } | undefined> => {
    const storedKey = credential?.key?.trim();
    if (storedKey) return { key: storedKey, source: "stored credential" };
    const contextualKey = (await env("KENARI_API_KEY"))?.trim();
    if (contextualKey) return { key: contextualKey, source: "KENARI_API_KEY" };
    const envKey = process.env.KENARI_API_KEY?.trim();
    if (envKey) return { key: envKey, source: "KENARI_API_KEY" };
    const account = store.getActive(PROVIDER_ID);
    const key = account?.type === "api_key" ? account.apiKey || account.access : undefined;
    return key ? { key, source: "account store" } : undefined;
  };
  const apiKeyAuth: ApiKeyAuth = {
    name: "Kenari API key",
    async login(interaction) {
      const input = await interaction.prompt({ type: "secret", message: "Enter your Kenari API key:", placeholder: "kn-...", signal: interaction.signal });
      const key = input.trim();
      const { validateAndStoreKenariApiKey } = await import("./oauth.ts");
      await validateAndStoreKenariApiKey(key, interaction.signal, (message) => interaction.notify({ type: "progress", message }));
      return { type: "api_key", key };
    },
    async check({ ctx, credential }) {
      const resolved = await resolveKey(credential, (name) => ctx.env(name));
      return resolved ? { type: "api_key", source: resolved.source } : undefined;
    },
    async resolve({ ctx, credential }) {
      const resolved = await resolveKey(credential, (name) => ctx.env(name));
      return resolved ? { auth: { apiKey: resolved.key }, source: resolved.source } : undefined;
    },
  };
  const oauthAuth: OAuthAuth = {
    name: PROVIDER_NAME,
    async login(interaction) {
      const { loginKenari } = await import("./oauth.ts");
      const credentials = await loginKenari({
        onAuth: (info) => interaction.notify({ type: "auth_url", ...info }),
        onDeviceCode: (info) => interaction.notify({ type: "device_code", ...info }),
        onSelect: (prompt) => interaction.prompt({ type: "select", message: prompt.message, options: prompt.options, signal: interaction.signal }),
        onPrompt: (prompt) => interaction.prompt({ type: "text", message: prompt.message, placeholder: prompt.placeholder, signal: interaction.signal }),
        onProgress: (message) => interaction.notify({ type: "progress", message }),
        signal: interaction.signal,
      });
      return { ...credentials, type: "oauth" };
    },
    async refresh(credential) {
      const { refreshKenariToken } = await import("./oauth.ts");
      return { ...await refreshKenariToken(credential), type: "oauth" };
    },
    async toAuth(credential) {
      return { apiKey: getKenariApiKey(credential) };
    },
  };
  const streamWithFailover: Provider<"openai-completions">["streamSimple"] = (model, transcript, options) =>
    lazyStream(model, options, async () => {
      const [{ executeWithMultiAccountFailover }, { streamKenari }] = await Promise.all([
        import("../../accounts/wrapper.ts"), import("./stream.ts"),
      ]);
      return () => executeWithMultiAccountFailover(PROVIDER_ID, model, transcript, options,
        (m, ctx, opts, resolvedAuth) => streamKenari(m, ctx, opts, resolvedAuth));
    });
  const provider: Provider<"openai-completions"> = {
    id: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: KENARI_API_BASE_URL,
    auth: { apiKey: apiKeyAuth, oauth: oauthAuth },
    getModels: () => models,
    async refreshModels(context) {
      if (context.signal.aborted) return;
      const allowNetwork = context.allowNetwork && isProviderNetworkEnabled();
      if (!allowNetwork && initialDiskCacheLoaded) {
        initialDiskCacheLoaded = false;
        return;
      }
      initialDiskCacheLoaded = false;
      const token = credentialKey(context.credential) || resolveKenariApiKey();
      let nextModels = loadCachedModels() || models;
      if (allowNetwork) {
        const [live, billing, freshPlans] = await Promise.all([
          fetchKenariModels(context.signal),
          token ? fetchKenariBillingInfo(token, context.signal) : null,
          fetchKenariPlans(context.signal),
        ]);
        if (context.signal.aborted) return;
        if (live?.length) nextModels = live;
        if (freshPlans) cachedPlans = freshPlans;
        else cachedPlans = loadCachedPlans();
        const planType = getKenariPlanType(billing);
        const account = store.getActive(PROVIDER_ID);
        if (planType && token && account && (account.apiKey === token || account.access === token) && planType !== account.planType) {
          account.planType = planType;
          store.upsert(account);
        }
      }
      await context.publish({ update: () => { models = nextModels; } });
    },
    filterModels(available, credential) {
      const token = credentialKey(credential) || resolveKenariApiKey();
      return filterKenariModelsForBilling(available, getBilling(token), cachedPlans);
    },
    stream(model, transcript, options) {
      return streamWithFailover(model, transcript, options as SimpleStreamOptions | undefined);
    },
    streamSimple: streamWithFailover,
  };
  pi.registerProvider(provider);
}
