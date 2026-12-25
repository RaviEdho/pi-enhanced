import { randomUUID } from "node:crypto";
import { LoginDialogComponent, OAuthSelectorComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TUI } from "@earendil-works/pi-tui";
import { resolveSearchApiKey } from "./auth.ts";
import { authorize, revoke, type ParallelSession } from "./monitoring/parallel.ts";
import { monitoringId, replaceMonitoring, type Monitor } from "./monitoring/store.ts";

const names = { brave: "Brave Search", exa: "Exa", parallel: "Parallel" };

export function hasMonitoring(provider: Monitor): boolean {
  return !!monitoringId(provider);
}

export async function disconnectMonitoring(provider: Monitor): Promise<void> {
  if (hasMonitoring(provider)) await replaceMonitoring(provider);
}

function monitoringDialog(ctx: ExtensionContext, tui: TUI, provider: Monitor, cancel: () => void): {
  dialog: LoginDialogComponent & { dispose(): void }; signal: AbortSignal;
} {
  const controller = new AbortController();
  ctx.signal?.addEventListener("abort", cancel, { once: true, signal: controller.signal });
  const dialog = new LoginDialogComponent(tui, provider, cancel, `${names[provider]} usage monitoring`);
  const signal = AbortSignal.any([controller.signal, dialog.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  const handle = dialog.handleInput.bind(dialog);
  dialog.handleInput = data => matchesKey(data, "ctrl+c") ? cancel() : handle(data);
  return { dialog: Object.assign(dialog, { dispose: () => controller.abort() }), signal };
}

function promptKey(ctx: ExtensionContext, provider: "brave" | "exa"): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, _theme, _kb, done) => {
    const name = names[provider];
    const { dialog, signal } = monitoringDialog(ctx, tui, provider, () => done(undefined));
    if (provider === "brave") {
      dialog.showInfo("Create an admin key with usage:read only.", [{ url: "https://api-dashboard.search.brave.com/app/admin-keys" }]);
    } else {
      dialog.showInfo("Use a team service key, not your search key. Go to API keys → Service keys.", [{ url: "https://dashboard.exa.ai/" }]);
    }
    void dialog.showPrompt(`Enter ${name} monitoring key:`).then(async value => {
      if (signal.aborted) return;
      const key = value.trim();
      if (!key) return done(undefined);
      dialog.showWaiting("Verifying key…");
      await validateKey(provider, key, signal);
      if (!signal.aborted) done(key);
    }).catch(() => {
      if (signal.aborted) return;
      ctx.ui.notify(`Could not verify the ${name} monitoring key. Check the key and permissions.`, "error");
      done(undefined);
    });
    return dialog;
  });
}

async function validateKey(provider: "brave" | "exa", key: string, signal?: AbortSignal): Promise<void> {
  if (!/^[!-~]{1,4096}$/.test(key) || key === resolveSearchApiKey(provider)) throw new Error("Invalid monitoring key");
  const brave = provider === "brave";
  const timeout = AbortSignal.timeout(12_000);
  const res = await fetch(brave ? "https://api.search.brave.com/admin/v1/me" : "https://admin-api.exa.ai/team-management/credits", {
    headers: brave ? { Authorization: `Bearer ${key}` } : { "x-api-key": key },
    redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error("Key rejected");
  const data = await res.json() as Record<string, unknown>;
  if (brave ? !Array.isArray(data.scopes) || !data.scopes.includes("usage:read") : !Number.isFinite(data.credits_usd)) {
    throw new Error("Missing usage access");
  }
}

function connectParallel(ctx: ExtensionContext): Promise<ParallelSession | undefined> {
  return ctx.ui.custom<ParallelSession | undefined>((tui, _theme, _kb, done) => {
    const { dialog, signal } = monitoringDialog(ctx, tui, "parallel", () => done(undefined));
    dialog.showWaiting("Requesting a device code…");
    void authorize(signal, code => {
      if (signal.aborted) return;
      dialog.showDeviceCode({ verificationUri: "https://platform.parallel.ai/getServiceKeys/device", userCode: code });
      dialog.showWaiting("Approve only balance:read and usage:read. Waiting for approval…");
    }).then(session => {
      if (signal.aborted) void revoke(session).catch(() => {});
      else done(session);
    }, () => {
      if (signal.aborted) return;
      ctx.ui.notify("Parallel authorization failed, expired or was declined.", "warning");
      done(undefined);
    });
    return dialog;
  });
}

export async function configureMonitoring(ctx: ExtensionContext, provider?: Monitor): Promise<void> {
  if (!ctx.hasUI || ctx.mode !== "tui" || ctx.signal?.aborted) return;
  if (!provider) {
    const available = (["brave", "exa", "parallel"] as const).filter(id => resolveSearchApiKey(id) || hasMonitoring(id));
    if (!available.length) {
      ctx.ui.notify("Use /login for Brave, Exa or Parallel first. Tavily and TinyFish report automatically.", "info");
      return;
    }
    const options = available.map(id => {
      const authType: "oauth" | "api_key" = id === "parallel" ? "oauth" : "api_key";
      return { id, name: `${names[id]} usage monitoring`, authType, subscription: false, status: hasMonitoring(id) ? { type: authType } : undefined };
    });
    provider = await ctx.ui.custom<Monitor | undefined>((tui, _theme, _kb, done) =>
      new OAuthSelectorComponent("login", options, id => done(available.find(item => item === id)), () => done(undefined), undefined, tui)
    );
    if (!provider) return;
  }
  const name = names[provider];
  if (hasMonitoring(provider)) {
    const action = await ctx.ui.select(`${name} monitoring`, ["Reconnect", "Disconnect"]);
    if (!action) return;
    if (action === "Disconnect") {
      try {
        await disconnectMonitoring(provider);
        ctx.ui.notify(`${name} monitoring disconnected. Search access is unchanged.`, "info");
      } catch {
        ctx.ui.notify(hasMonitoring(provider) ? "Could not remove the saved connection." : "Removed locally. Check Parallel to revoke the remaining authorization.", "warning");
      }
      return;
    }
  }
  if (ctx.signal?.aborted) return;
  if (provider === "parallel") {
    const session = await connectParallel(ctx);
    if (!session) return;
    try {
      await replaceMonitoring(provider, session);
    } catch {
      if (monitoringId(provider) === session.id) {
        ctx.ui.notify("Connected, but could not revoke the previous Parallel authorization.", "warning");
        return;
      }
      await revoke(session).catch(() => {});
      throw new Error("Failed to save Parallel authorization");
    }
  } else {
    const token = await promptKey(ctx, provider);
    if (!token) return;
    await replaceMonitoring(provider, { id: randomUUID(), token });
  }
  ctx.ui.notify(`${name} monitoring connected. View it in /usage web.`, "info");
}
