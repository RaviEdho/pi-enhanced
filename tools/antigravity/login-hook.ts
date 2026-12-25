/**
 * Integrates Google Antigravity into Pi's `/login` and `/logout` flows.
 *
 * Exposes `Google Antigravity` under Account providers (`auth.oauth`) and in
 * `/logout` when signed in via a lightweight hook on `ModelRuntime`, without
 * turning Antigravity into a Pi inference provider or writing any credentials
 * to `auth.json` / `accounts.json`. Selecting it in `/login` runs the exact
 * same official install + `agy login` flow as `/antigravity` (`setupAgyCli`
 * when `agy` is missing, `loginAgyCli` when installed), and selecting it in
 * `/logout` runs `agy logout` and clears cached virtual models, keeping `agy`
 * as the sole owner of its credentials and agent loop.
 */

import type {
  AuthInteraction,
  AuthOperationOptions,
  AuthType,
  Credential,
  CredentialInfo,
  LoginOptions,
  Provider,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import {
  AGY_PROVIDER_ID,
  AGY_PROVIDER_NAME,
  isGatewayChildProcess,
  type AgyModelEntry,
} from "./catalog.ts";
import { isPipeRunning } from "./pipe-state.ts";
import { getActiveAgyProfile } from "./profiles.ts";

const detectModule = createLazyLoader(() => import("./detect.ts"));
const lifecycleModule = createLazyLoader(() => import("./lifecycle.ts"));

const AUTH_PROBE_TTL_MS = 5_000;

interface AuthStatusLike {
  configured: boolean;
  source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
  label?: string;
}

interface HookableModelRuntime {
  getProviders?: () => readonly Provider[];
  getProvider?: (providerId: string) => Provider | undefined;
  getProviderAuthStatus?: (providerId: string) => AuthStatusLike;
  isUsingOAuth?: (providerId: string) => boolean;
  listCredentials?: (options?: AuthOperationOptions) => Promise<readonly CredentialInfo[]>;
  login?: (
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions
  ) => Promise<Credential>;
  logout?: (providerId: string, options?: AuthOperationOptions) => Promise<void>;
}

export interface AgyLoginSuccessResult {
  models: AgyModelEntry[];
  pluginSynced?: boolean;
}

export interface AgyLoginHookOptions {
  /** Whether Antigravity currently has discovered/cached virtual models. */
  hasModels: () => boolean;
  /** Sync plugin and discover/register virtual models after login/setup succeeds. */
  onLoginSuccess: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<AgyModelEntry[] | AgyLoginSuccessResult>;
  /** Clear cached virtual models, catalog state, and global plugin after `/logout` succeeds. */
  onLogoutSuccess?: (ctx: ExtensionContext) => Promise<void> | void;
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

function hasLocalAgyBinarySync(): boolean | undefined {
  const detect = detectModule.peek();
  return detect ? detect.isAgyInstalled() : undefined;
}

function stripAntigravityPrefix(message: string): string {
  return message.replace(/^Antigravity:\s*/i, "").trim() || message;
}

function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  message = "Login cancelled"
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(message));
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
  let deferredProbe: NodeJS.Timeout | undefined;

  const isSignedIn = (): boolean => {
    if (cachedSignedIn !== undefined) return cachedSignedIn;
    const localInstalled = hasLocalAgyBinarySync();
    return (localInstalled ?? true) && options.hasModels();
  };

  const setSignedIn = (signedIn: boolean | undefined): void => {
    cachedSignedIn = signedIn;
    lastProbeAt = signedIn === undefined ? 0 : Date.now();
  };

  const refreshAuthStatus = (force = false): void => {
    if (isGatewayChildProcess()) return;
    const now = Date.now();
    if (!force && (probeInFlight || now - lastProbeAt < AUTH_PROBE_TTL_MS)) return;
    if (hasLocalAgyBinarySync() === false) {
      cachedSignedIn = false;
      lastProbeAt = now;
      return;
    }

    const probe = detectModule
      .load()
      .then(({ checkAgyAuthStatus, isAgyInstalled, resolveAgyCommand }) => {
        if (!isAgyInstalled()) {
          cachedSignedIn = false;
          lastProbeAt = Date.now();
          return;
        }
        return checkAgyAuthStatus(resolveAgyCommand()).then((status) => {
          cachedSignedIn = status.supported ? status.signedIn : options.hasModels();
          lastProbeAt = Date.now();
        });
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
    if (deferredProbe) {
      clearTimeout(deferredProbe);
      deferredProbe = undefined;
    }
    restoreRuntime?.();
    restoreRuntime = undefined;
    hookedRuntime = undefined;
    currentCtx = undefined;
  };

  const attach = (ctx: ExtensionContext): void => {
    if (isGatewayChildProcess()) return;
    currentCtx = ctx;
    if (deferredProbe) {
      clearTimeout(deferredProbe);
      deferredProbe = undefined;
    }
    // Defer CLI auth probing past initial paint and input readiness; /login and
    // /logout also trigger an immediate probe on demand.
    deferredProbe = setTimeout(() => {
      deferredProbe = undefined;
      if (currentCtx === ctx) refreshAuthStatus(false);
    }, 350);
    deferredProbe.unref?.();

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

    const resolveSignedIn = async (signal?: AbortSignal): Promise<boolean> => {
      if (isGatewayChildProcess()) return false;
      const { isAgyInstalled } = await raceAbort(detectModule.load(), signal, "Cancelled");
      if (!isAgyInstalled()) {
        cachedSignedIn = false;
        lastProbeAt = Date.now();
        return false;
      }
      const now = Date.now();
      const isFresh = cachedSignedIn !== undefined && now - lastProbeAt < AUTH_PROBE_TTL_MS;
      if (!isFresh) {
        refreshAuthStatus(false);
      }
      if (probeInFlight) {
        await raceAbort(probeInFlight, signal, "Cancelled");
      }
      return isSignedIn();
    };

    const nativeGetProviders = runtime.getProviders;
    const nativeGetProvider = runtime.getProvider;
    const nativeGetProviderAuthStatus = runtime.getProviderAuthStatus;
    const nativeIsUsingOAuth = runtime.isUsingOAuth;
    const nativeListCredentials = runtime.listCredentials;
    const nativeLogin = runtime.login;
    const nativeLogout = runtime.logout;

    if (
      typeof nativeGetProviders !== "function" ||
      typeof nativeGetProviderAuthStatus !== "function" ||
      typeof nativeIsUsingOAuth !== "function" ||
      typeof nativeLogin !== "function"
    ) {
      return;
    }

    let disposed = false;

    const hookedGetProviders = (): readonly Provider[] => {
      const providers = nativeGetProviders.call(runtime);
      if (disposed) return providers;
      refreshAuthStatus(false);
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

    const hookedGetProvider =
      typeof nativeGetProvider === "function"
        ? (providerId: string): Provider | undefined => {
            const existing = nativeGetProvider.call(runtime, providerId);
            if (disposed || providerId !== AGY_PROVIDER_ID) {
              return existing;
            }
            return createAgyLoginProviderDescriptor(existing);
          }
        : undefined;

    const hookedGetProviderAuthStatus = (providerId: string): AuthStatusLike => {
      if (disposed || providerId !== AGY_PROVIDER_ID) {
        return nativeGetProviderAuthStatus.call(runtime, providerId);
      }
      if (isSignedIn()) {
        const profile = getActiveAgyProfile();
        const label = profile.isDefault ? "agy CLI" : `agy CLI (${profile.name})`;
        return { configured: true, source: "environment", label };
      }
      return { configured: false };
    };

    const hookedIsUsingOAuth = (providerId: string): boolean => {
      if (disposed || providerId !== AGY_PROVIDER_ID) {
        return nativeIsUsingOAuth.call(runtime, providerId);
      }
      return isSignedIn();
    };

    const hookedListCredentials =
      typeof nativeListCredentials === "function"
        ? async (listOptions?: AuthOperationOptions): Promise<readonly CredentialInfo[]> => {
            if (disposed || isGatewayChildProcess()) {
              return nativeListCredentials.call(runtime, listOptions);
            }
            const [credentials, signedIn] = await Promise.all([
              nativeListCredentials.call(runtime, listOptions),
              resolveSignedIn(listOptions?.signal),
            ]);
            if (!signedIn || credentials.some((entry) => entry.providerId === AGY_PROVIDER_ID)) {
              return credentials;
            }
            return [...credentials, { providerId: AGY_PROVIDER_ID, type: "oauth" }];
          }
        : undefined;

    const hookedLogin = async (
      providerId: string,
      type: AuthType,
      interaction: AuthInteraction,
      loginOptions?: LoginOptions
    ): Promise<Credential> => {
      if (disposed || providerId !== AGY_PROVIDER_ID) {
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
      const { detectAgy } = await raceAbort(detectModule.load(), interaction?.signal);
      const detection = await raceAbort(detectAgy(), interaction?.signal);
      if (interaction?.signal?.aborted) {
        throw new Error("Login cancelled");
      }

      const { loginAgyCli, setupAgyCli } = await raceAbort(lifecycleModule.load(), interaction?.signal);

      let models: AgyModelEntry[] = [];
      let pluginSynced = false;
      let loginSuccessHandled = false;
      const runLoginSuccess = async (signal?: AbortSignal) => {
        loginSuccessHandled = true;
        const outcome = await options.onLoginSuccess(activeCtx, signal);
        if (Array.isArray(outcome)) {
          models = outcome;
        } else {
          models = outcome.models;
          pluginSynced = Boolean(outcome.pluginSynced);
        }
      };
      const afterAuth = {
        message: "Syncing plugin and discovering Antigravity models...",
        onNonTuiProgress: (message: string) => {
          interaction?.notify?.({ type: "progress", message });
        },
        run: async (signal: AbortSignal) => {
          setSignedIn(true);
          await runLoginSuccess(signal);
        },
      };

      // Mirror `/antigravity`: install + sign in when `agy` is missing; run
      // `agy login` directly when `agy` is already installed. Plugin sync and
      // model discovery run as the final step inside the unified login/setup dialog.
      const result = detection.ok
        ? await loginAgyCli(activeCtx, {
            afterAuth,
            initialDetection: detection,
            signal: interaction?.signal,
          })
        : await setupAgyCli(activeCtx, {
            afterAuth,
            initialDetection: detection,
            signal: interaction?.signal,
          });

      if (result.cancelled) {
        refreshAuthStatus(true);
        throw new Error("Login cancelled");
      }
      if (!result.ok) {
        refreshAuthStatus(true);
        throw new Error(stripAntigravityPrefix(result.message));
      }

      setSignedIn(true);
      if (!loginSuccessHandled) {
        try {
          await runLoginSuccess(interaction?.signal);
        } catch {
          // Post-login tasks (plugin sync / model discovery) must not fail a completed sign-in.
        }
      }

      const modelHint =
        models.length > 0
          ? ` ${models.length} models ready — pick one in /model.`
          : " Run /antigravity refresh to load models.";
      const pluginHint = pluginSynced ? " Compressor/Scout plugin synced." : "";
      if (activeCtx.hasUI) {
        activeCtx.ui.notify(
          `${result.message}${modelHint}${pluginHint} (Credentials are managed by \`agy\`, not auth.json.)`,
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

    const hookedLogout =
      typeof nativeLogout === "function"
        ? async (providerId: string, logoutOptions?: AuthOperationOptions): Promise<void> => {
            if (disposed || providerId !== AGY_PROVIDER_ID) {
              return nativeLogout.call(runtime, providerId, logoutOptions);
            }
            if (isGatewayChildProcess()) {
              throw new Error("Antigravity is disabled in Discord/WhatsApp gateway sessions.");
            }
            if (isPipeRunning()) {
              throw new Error(
                "Antigravity is already running a turn. Wait for it to finish or cancel it first."
              );
            }
            const activeCtx = currentCtx;
            if (!activeCtx) {
              throw new Error("Antigravity logout requires an active Pi session.");
            }
            if (logoutOptions?.signal?.aborted) {
              throw new Error("Logout cancelled");
            }

            const { logoutAgyCli } = await raceAbort(lifecycleModule.load(), logoutOptions?.signal, "Logout cancelled");
            const result = await logoutAgyCli(activeCtx, {
              skipConfirm: true,
              signal: logoutOptions?.signal,
            });

            if (result.cancelled) {
              refreshAuthStatus(true);
              throw new Error("Logout cancelled");
            }
            if (!result.ok) {
              if (result.detection?.auth?.supported) {
                setSignedIn(result.detection.auth.signedIn);
              } else {
                refreshAuthStatus(true);
              }
              throw new Error(stripAntigravityPrefix(result.message));
            }

            setSignedIn(false);
            await options.onLogoutSuccess?.(activeCtx);
          }
        : undefined;

    runtime.getProviders = hookedGetProviders;
    if (hookedGetProvider) {
      runtime.getProvider = hookedGetProvider;
    }
    runtime.getProviderAuthStatus = hookedGetProviderAuthStatus;
    runtime.isUsingOAuth = hookedIsUsingOAuth;
    runtime.login = hookedLogin;
    if (hookedListCredentials && hookedLogout) {
      runtime.listCredentials = hookedListCredentials;
      runtime.logout = hookedLogout;
    }
    hookedRuntime = runtime;

    restoreRuntime = () => {
      disposed = true;
      if (runtime.getProviders === hookedGetProviders) {
        runtime.getProviders = nativeGetProviders;
      }
      if (hookedGetProvider && runtime.getProvider === hookedGetProvider) {
        runtime.getProvider = nativeGetProvider;
      }
      if (runtime.getProviderAuthStatus === hookedGetProviderAuthStatus) {
        runtime.getProviderAuthStatus = nativeGetProviderAuthStatus;
      }
      if (runtime.isUsingOAuth === hookedIsUsingOAuth) {
        runtime.isUsingOAuth = nativeIsUsingOAuth;
      }
      if (hookedListCredentials && runtime.listCredentials === hookedListCredentials) {
        runtime.listCredentials = nativeListCredentials;
      }
      if (runtime.login === hookedLogin) {
        runtime.login = nativeLogin;
      }
      if (hookedLogout && runtime.logout === hookedLogout) {
        runtime.logout = nativeLogout;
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
