/**
 * Integrates Google Antigravity into Pi's `/login` account provider menu.
 *
 * Exposes `Google Antigravity` under Account providers (`auth.oauth`) via a
 * lightweight hook on `ModelRuntime` without turning Antigravity into a Pi
 * inference provider or writing any credentials to `auth.json` / `accounts.json`.
 * Selecting it runs the exact same official install + `agy login` flow as
 * `/antigravity` (`setupAgyCli` when `agy` is missing, `loginAgyCli` when
 * installed), keeping `agy` as the sole owner of its credentials and agent loop.
 */

import { existsSync } from "node:fs";
import type { AuthInteraction, AuthType, Credential, LoginOptions, Provider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AGY_PROVIDER_ID,
  AGY_PROVIDER_NAME,
  isGatewayChildProcess,
  type AgyModelEntry,
} from "./catalog.js";
import {
  checkAgyAuthStatus,
  detectAgy,
  getDefaultAgyInstallPath,
  isAgyOnPath,
  resolveAgyCommand,
} from "./detect.js";
import { loginAgyCli, setupAgyCli } from "./lifecycle.js";
import { isPipeRunning } from "./pipe.js";

const AUTH_PROBE_TTL_MS = 5_000;

interface AuthStatusLike {
  configured: boolean;
  source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
  label?: string;
}

interface HookableModelRuntime {
  getProviders?: () => readonly Provider[];
  getProviderAuthStatus?: (providerId: string) => AuthStatusLike;
  isUsingOAuth?: (providerId: string) => boolean;
  login?: (
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions
  ) => Promise<Credential>;
}

export interface AgyLoginHookOptions {
  /** Whether Antigravity currently has discovered/cached virtual models. */
  hasModels: () => boolean;
  /** Discover and register virtual models after login/setup succeeds. */
  onLoginSuccess: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<AgyModelEntry[]>;
}

export interface AgyLoginHookController {
  /** Attach (or update active context) on `session_start`. */
  attach(ctx: ExtensionContext): void;
  /** Synchronously update cached sign-in status after explicit lifecycle actions. */
  setSignedIn(signedIn: boolean | undefined): void;
  /** Refresh cached sign-in status asynchronously without blocking UI. */
  refreshAuthStatus(force?: boolean): void;
  /** Restore original `ModelRuntime` methods on `session_shutdown`. */
  restore(): void;
}

function hasLocalAgyBinary(): boolean {
  if (process.env.PI_ANTIGRAVITY_AGY?.trim()) return true;
  if (isAgyOnPath()) return true;
  return existsSync(getDefaultAgyInstallPath());
}

function stripAntigravityPrefix(message: string): string {
  return message.replace(/^Antigravity:\s*/i, "").trim() || message;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("Login cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Login cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function createAgyLoginProviderDescriptor(existing?: Provider): Provider {
  const unroutedError = () => {
    throw new Error(
      "Google Antigravity runs through the official `agy` CLI (pipe mode), not direct Pi API requests."
    );
  };
  return {
    ...(existing ?? {}),
    id: AGY_PROVIDER_ID,
    name: AGY_PROVIDER_NAME,
    auth: {
      oauth: {
        name: AGY_PROVIDER_NAME,
        isSubscription: false,
        async login() {
          throw new Error("Google Antigravity login must run via the Antigravity login hook.");
        },
        async refresh() {
          throw new Error("Google Antigravity credentials are managed by the `agy` CLI.");
        },
        async toAuth() {
          throw new Error(
            "Google Antigravity runs through the official `agy` CLI (pipe mode), not direct Pi API requests."
          );
        },
      },
    },
    getModels: existing?.getModels ?? (() => []),
    stream: existing?.stream ?? (unroutedError as unknown as Provider["stream"]),
    streamSimple: existing?.streamSimple ?? (unroutedError as unknown as Provider["streamSimple"]),
  };
}

/**
 * Create a lifecycle-managed hook controller that adds Google Antigravity to
 * Pi's `/login` account providers list and delegates sign-in to the same
 * install/login flow used by `/antigravity`.
 */
export function createAgyLoginHook(options: AgyLoginHookOptions): AgyLoginHookController {
  let currentCtx: ExtensionContext | undefined;
  let hookedRuntime: HookableModelRuntime | undefined;
  let restoreRuntime: (() => void) | undefined;

  let cachedSignedIn: boolean | undefined;
  let lastProbeAt = 0;
  let probeInFlight: Promise<void> | undefined;

  const isSignedIn = (): boolean => {
    if (cachedSignedIn !== undefined) return cachedSignedIn;
    return hasLocalAgyBinary() && options.hasModels();
  };

  const setSignedIn = (signedIn: boolean | undefined): void => {
    cachedSignedIn = signedIn;
    lastProbeAt = signedIn === undefined ? 0 : Date.now();
  };

  const refreshAuthStatus = (force = false): void => {
    if (isGatewayChildProcess()) return;
    const now = Date.now();
    if (!force && (probeInFlight || now - lastProbeAt < AUTH_PROBE_TTL_MS)) return;
    if (!hasLocalAgyBinary()) {
      cachedSignedIn = false;
      lastProbeAt = now;
      return;
    }

    const probe = checkAgyAuthStatus(resolveAgyCommand())
      .then((status) => {
        cachedSignedIn = status.supported ? status.signedIn : options.hasModels();
        lastProbeAt = Date.now();
      })
      .catch(() => {
        // Keep last known state on transient probe failures.
      })
      .finally(() => {
        if (probeInFlight === probe) probeInFlight = undefined;
      });
    probeInFlight = probe;
  };

  const restore = (): void => {
    restoreRuntime?.();
    restoreRuntime = undefined;
    hookedRuntime = undefined;
    currentCtx = undefined;
  };

  const attach = (ctx: ExtensionContext): void => {
    if (isGatewayChildProcess()) return;
    currentCtx = ctx;
    refreshAuthStatus(false);

    const modelRegistry = ctx.modelRegistry as unknown as { runtime?: HookableModelRuntime };
    const runtime = modelRegistry?.runtime;
    if (!runtime) return;
    if (hookedRuntime === runtime) return;

    // If Pi replaced the ModelRuntime instance, cleanly unhook the previous one first.
    if (restoreRuntime) {
      restoreRuntime();
      restoreRuntime = undefined;
      hookedRuntime = undefined;
    }

    const nativeGetProviders = runtime.getProviders;
    const nativeGetProviderAuthStatus = runtime.getProviderAuthStatus;
    const nativeIsUsingOAuth = runtime.isUsingOAuth;
    const nativeLogin = runtime.login;

    if (
      typeof nativeGetProviders !== "function" ||
      typeof nativeGetProviderAuthStatus !== "function" ||
      typeof nativeIsUsingOAuth !== "function" ||
      typeof nativeLogin !== "function"
    ) {
      return;
    }

    const hookedGetProviders = (): readonly Provider[] => {
      refreshAuthStatus(false);
      const providers = nativeGetProviders.call(runtime);
      const existingIndex = providers.findIndex((provider) => provider.id === AGY_PROVIDER_ID);
      const existing = existingIndex >= 0 ? providers[existingIndex] : undefined;
      const descriptor = createAgyLoginProviderDescriptor(existing);
      if (existingIndex >= 0) {
        const next = providers.slice();
        next[existingIndex] = descriptor;
        return next;
      }
      return [...providers, descriptor];
    };

    const hookedGetProviderAuthStatus = (providerId: string): AuthStatusLike => {
      if (providerId !== AGY_PROVIDER_ID) {
        return nativeGetProviderAuthStatus.call(runtime, providerId);
      }
      if (isSignedIn()) {
        return { configured: true, source: "environment", label: "agy CLI" };
      }
      return { configured: false };
    };

    const hookedIsUsingOAuth = (providerId: string): boolean => {
      if (providerId !== AGY_PROVIDER_ID) {
        return nativeIsUsingOAuth.call(runtime, providerId);
      }
      return isSignedIn();
    };

    const hookedLogin = async (
      providerId: string,
      type: AuthType,
      interaction: AuthInteraction,
      loginOptions?: LoginOptions
    ): Promise<Credential> => {
      if (providerId !== AGY_PROVIDER_ID) {
        return nativeLogin.call(runtime, providerId, type, interaction, loginOptions);
      }
      if (isGatewayChildProcess()) {
        throw new Error("Antigravity is disabled in Discord/WhatsApp gateway sessions.");
      }
      if (isPipeRunning()) {
        throw new Error("Antigravity is already running a turn. Wait for it to finish or cancel it first.");
      }
      const activeCtx = currentCtx;
      if (!activeCtx) {
        throw new Error("Antigravity login requires an active Pi session.");
      }
      if (interaction?.signal?.aborted) {
        throw new Error("Login cancelled");
      }

      interaction?.notify?.({ type: "progress", message: "Checking Antigravity CLI..." });
      const detection = await raceAbort(detectAgy(), interaction?.signal);
      if (interaction?.signal?.aborted) {
        throw new Error("Login cancelled");
      }

      let models: AgyModelEntry[] = [];
      const afterAuth = {
        message: "Discovering Antigravity models...",
        onNonTuiProgress: (message: string) => {
          interaction?.notify?.({ type: "progress", message });
        },
        run: async (signal: AbortSignal) => {
          setSignedIn(true);
          models = await options.onLoginSuccess(activeCtx, signal);
        },
      };

      // Mirror `/antigravity`: install + sign in when `agy` is missing; run
      // `agy login` directly when `agy` is already installed. Model discovery
      // runs as the final step inside the login/setup dialog (never on the footer).
      const result = detection.ok
        ? await loginAgyCli(activeCtx, { afterAuth })
        : await setupAgyCli(activeCtx, { afterAuth });

      if (result.cancelled) {
        refreshAuthStatus(true);
        throw new Error("Login cancelled");
      }
      if (!result.ok) {
        refreshAuthStatus(true);
        throw new Error(stripAntigravityPrefix(result.message));
      }

      setSignedIn(true);

      const modelHint =
        models.length > 0
          ? ` ${models.length} models ready — pick one in /model.`
          : " Run /antigravity refresh to load models.";
      if (activeCtx.hasUI) {
        activeCtx.ui.notify(
          `${result.message}${modelHint} (Credentials are managed by \`agy\`, not auth.json.)`,
          "info"
        );
      }

      // Return an in-memory credential shape without persisting anything to auth.json.
      return {
        type: "oauth",
        access: "",
        refresh: "",
        expires: 0,
      };
    };

    runtime.getProviders = hookedGetProviders;
    runtime.getProviderAuthStatus = hookedGetProviderAuthStatus;
    runtime.isUsingOAuth = hookedIsUsingOAuth;
    runtime.login = hookedLogin;
    hookedRuntime = runtime;

    restoreRuntime = () => {
      if (runtime.getProviders === hookedGetProviders) {
        runtime.getProviders = nativeGetProviders;
      }
      if (runtime.getProviderAuthStatus === hookedGetProviderAuthStatus) {
        runtime.getProviderAuthStatus = nativeGetProviderAuthStatus;
      }
      if (runtime.isUsingOAuth === hookedIsUsingOAuth) {
        runtime.isUsingOAuth = nativeIsUsingOAuth;
      }
      if (runtime.login === hookedLogin) {
        runtime.login = nativeLogin;
      }
    };
  };

  return {
    attach,
    setSignedIn,
    refreshAuthStatus,
    restore,
  };
}
