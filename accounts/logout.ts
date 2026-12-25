import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../lazy-load.ts";
import { monitoring, supportsMonitoring } from "../tools/web/monitoring-loader.ts";
import type { AccountCredential } from "./types.ts";

const OPENCODE_GO_ID = "opencode-go";
const OPENCODE_GO_NAME = "OpenCode Go";

const logoutDeps = createLazyLoader(async () => {
  const [{ AccountStore }, { usageAccountIdentity }] = await Promise.all([
    import("./store.ts"),
    import("../ux/usage/identity.ts"),
  ]);
  return { AccountStore, usageAccountIdentity };
});

const PROVIDER_NAMES: Record<string, string> = {
  commandcode: "Command Code",
  kenari: "Kenari",
  tokenharbor: "Token Harbor",
  openkodo: "OpenKodo",
  sail: "Sail Research",
  "openai-codex": "OpenAI Codex",
  [OPENCODE_GO_ID]: OPENCODE_GO_NAME,
};

interface MultiAccountLogoutHandle {
  updateCtx: (ctx: ExtensionContext) => void;
  restore: () => void;
}

const activeLogoutHooks = new WeakMap<object, MultiAccountLogoutHandle>();

/**
 * Installs a lightweight hook on Pi's ModelRuntime.logout to intercept provider logouts
 * when multiple accounts are configured for that provider.
 *
 * Returns a cleanup callback that restores the previous `runtime.logout` handler.
 */
export function installLogoutHook(ctx: ExtensionContext): () => void {
  const modelRegistry = ctx.modelRegistry as unknown as { runtime?: any };
  const runtime = modelRegistry?.runtime;
  if (!runtime || typeof runtime.logout !== "function") {
    return () => {};
  }

  const existing = activeLogoutHooks.get(runtime);
  if (existing) {
    existing.updateCtx(ctx);
    return existing.restore;
  }

  let currentCtx = ctx;
  let disposed = false;
  const rawNativeLogout = runtime.logout;
  const nativeLogout = rawNativeLogout.bind(runtime);
  const originalLogout = async (providerId: string, options: any) => {
    const result = await nativeLogout(providerId, options);
    if (supportsMonitoring(providerId)) {
      try {
        await (await monitoring.load()).disconnectMonitoring(providerId);
      } catch {
        currentCtx.ui.notify(`Search key removed, but ${providerId} monitoring cleanup failed. Check /usage web.`, "warning");
      }
    }
    if (providerId === "ollama-cloud") {
      const { invalidateOllamaFallbackAuth } = await import("../ux/usage/ollama-cloud.ts");
      invalidateOllamaFallbackAuth();
    }
    const { AccountStore } = await logoutDeps.load();
    AccountStore.getInstance().sync();
    return result;
  };

  const hookedLogout = async (providerId: string, options: any = {}) => {
    if (disposed) {
      return nativeLogout(providerId, options);
    }

    // In non-TUI modes or if UI is unavailable, fall back to native logout
    if (!currentCtx.hasUI || currentCtx.mode !== "tui") {
      return originalLogout(providerId, options);
    }

    const { AccountStore, usageAccountIdentity } = await logoutDeps.load();
    const store = AccountStore.getInstance();
    store.reloadIfModified(true);

    const accounts = store.list(providerId);

    // If 1 or 0 accounts configured, native Pi flow handles it completely
    if (accounts.length <= 1) {
      if (accounts.length === 1) {
        store.remove(accounts[0].id);
      }
      return originalLogout(providerId, options);
    }

    // Multiple accounts exist: show native-style account selector
    const activeAccount = store.getActive(providerId);
    const providerName = PROVIDER_NAMES[providerId] || providerId;

    const optionsList: string[] = [];
    const accountMap = new Map<string, AccountCredential>();

    const accountIdentity = (acc: AccountCredential) => (providerId === OPENCODE_GO_ID || providerId === "sail")
      ? usageAccountIdentity(acc) : acc.email || acc.orgName || acc.id;
    const identities = accounts.map(accountIdentity);
    for (const [index, acc] of accounts.entries()) {
      const isActive = activeAccount?.id === acc.id;
      const identity = identities[index];
      const disambiguator = identities.indexOf(identity) === identities.lastIndexOf(identity) ? "" : ` #${index + 1}`;
      const label = `${identity}${disambiguator}${isActive ? " (active)" : ""}`;
      optionsList.push(label);
      accountMap.set(label, acc);
    }

    const allOptionLabel = `All accounts (${accounts.length})`;
    optionsList.push(allOptionLabel);

    const selected = await currentCtx.ui.select(
      `Select ${providerName} account to logout:`,
      optionsList
    );

    // If user cancelled with Esc:
    if (!selected) {
      throw new Error("Logout cancelled.");
    }

    // If "All accounts (N)" was selected:
    if (selected === allOptionLabel) {
      store.removeAllForProvider(providerId);
      const res = await originalLogout(providerId, options);
      currentCtx.ui.notify(`Logged out of all ${providerName} accounts.`, "info");
      return res;
    }

    // If a specific account was selected:
    const chosenAccount = accountMap.get(selected);
    if (!chosenAccount) {
      throw new Error("Logout cancelled.");
    }

    store.remove(chosenAccount.id);
    const newActive = store.getActive(providerId);
    const chosenIdentity = accountIdentity(chosenAccount);

    if (newActive) {
      const newActiveIdentity = accountIdentity(newActive);
      currentCtx.ui.notify(
        `Logged out ${chosenIdentity}. Active account is now ${newActiveIdentity}.`,
        "info"
      );
      // Refresh runtime model catalog/auth state for this provider
      try {
        await runtime.refresh?.({ providers: [providerId] });
      } catch {
        // Ignore refresh errors
      }
    } else {
      currentCtx.ui.notify(`Logged out ${chosenIdentity}.`, "info");
      return originalLogout(providerId, options);
    }
  };

  hookedLogout._isMultiAccountHooked = true;
  runtime.logout = hookedLogout;

  const restore = () => {
    if (disposed) return;
    disposed = true;
    if (activeLogoutHooks.get(runtime)?.restore === restore) {
      activeLogoutHooks.delete(runtime);
    }
    if (runtime.logout === hookedLogout) {
      runtime.logout = rawNativeLogout;
    }
  };

  activeLogoutHooks.set(runtime, {
    updateCtx: (nextCtx) => {
      currentCtx = nextCtx;
    },
    restore,
  });

  return restore;
}
