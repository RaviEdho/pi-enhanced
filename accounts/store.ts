import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AccountCredential, AccountStoreData } from "./types.js";
import { tokenHarborAccountId } from "../providers/tokenharbor/credentials.js";
import { inferHubAccountId } from "../providers/inferhub/credentials.js";
import { openKodoAccountId } from "../providers/openkodo/credentials.js";
import { OPENCODE_GO_ID, openCodeGoAccountId } from "../providers/opencode-go/credentials.js";

const STORE_VERSION = 2;
const FILE_CHECK_INTERVAL_MS = 250;
export const SUPPORTED_PROVIDERS = new Set(["openai-codex", "commandcode", "kenari", "tokenharbor", "inferhub", "openkodo", OPENCODE_GO_ID]);

/**
 * Providers whose login mints a long-lived API key and returns it as `access`.
 * Pi's OAuth login adapter persists browser-login credentials as
 * `{ type: "oauth", access: <key> }`, so the key has to be recovered from
 * `access` when the mirrored auth.json entry is imported back into the store.
 */
const PERSISTENT_KEY_PROVIDERS = new Set(["kenari", "commandcode"]);

export class AccountStore {
  private static instance?: AccountStore;
  private filePath: string;
  private piAuthPath: string;
  private data: AccountStoreData;
  private lastMtimes = {
    accounts: 0,
    auth: 0,
  };
  private lastCheckTime = performance.now();

  private constructor(filePath?: string) {
    this.filePath = filePath || join(homedir(), ".pi/agent/accounts.json");
    this.piAuthPath = join(homedir(), ".pi/agent/auth.json");
    this.data = {
      version: STORE_VERSION,
      activeAccounts: {},
      accounts: [],
      sessionBindings: {},
    };
    this.load();
    this.autoImportFromSources();
    this.updateLastMtimes();
    this.lastCheckTime = performance.now();
  }

  public static getInstance(): AccountStore {
    if (!AccountStore.instance) {
      AccountStore.instance = new AccountStore();
    }
    return AccountStore.instance;
  }

  /**
   * Generates a normalized unique account id.
   */
  public static generateAccountId(provider: string, identity: string): string {
    const cleanProvider = provider.trim().toLowerCase();
    const cleanIdentity = identity.trim().toLowerCase();
    return `${cleanProvider}:${cleanIdentity}`;
  }

  /**
   * Safe file modification time retrieval (returns 0 if file does not exist).
   */
  private getFileMtime(path: string): number {
    try {
      return statSync(path).mtimeMs;
    } catch {
      // Ignore stat errors
    }
    return 0;
  }

  /**
   * Updates internal cache of source file modification timestamps.
   */
  private updateLastMtimes(): void {
    this.lastMtimes = {
      accounts: this.getFileMtime(this.filePath),
      auth: this.getFileMtime(this.piAuthPath),
    };
  }

  /**
   * Loads existing accounts from disk.
   */
  public load(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.accounts)) {
        // Preserve active in-memory cooldown blocks if not expired
        const activeBlocks = new Map<string, { blockedUntil: number | null; blockedReason?: string | null }>();
        for (const a of this.data.accounts) {
          if (a.blockedUntil && a.blockedUntil > Date.now()) {
            activeBlocks.set(a.id, { blockedUntil: a.blockedUntil, blockedReason: a.blockedReason });
          }
        }

        const loadedAccounts = (parsed.accounts as AccountCredential[]).filter(
          (a) => a && typeof a === "object" && (SUPPORTED_PROVIDERS.has(a.provider) || a.provider === "openai")
        );

        const loadedBindings =
          parsed.sessionBindings && typeof parsed.sessionBindings === "object"
            ? (parsed.sessionBindings as Record<string, Record<string, string>>)
            : {};

        const previousVersion = parsed.version || 1;
        this.data = {
          version: Math.max(previousVersion, STORE_VERSION),
          activeAccounts: parsed.activeAccounts || {},
          accounts: loadedAccounts,
          sessionBindings: loadedBindings,
        };

        for (const acc of this.data.accounts) {
          // Preserve unmanaged OpenAI credentials without changing their state.
          if (!SUPPORTED_PROVIDERS.has(acc.provider)) continue;
          if (acc.disabledCause && /401|invalidated|revoked|authentication failed|credits check failed/i.test(acc.disabledCause)) {
            const prov = acc.provider.replace("openai-", "").replace("google-", "");
            acc.disabledCause = `Session expired or revoked (run /login ${prov})`;
          }
          const block = activeBlocks.get(acc.id);
          if (block && (!acc.blockedUntil || block.blockedUntil! > acc.blockedUntil)) {
            acc.blockedUntil = block.blockedUntil;
            acc.blockedReason = block.blockedReason;
          }
        }
        if (previousVersion < STORE_VERSION) {
          this.save();
        }
      }
    } catch {
      // Keep empty default on parse failure
    }
  }

  /**
   * Forces a full synchronization from accounts.json and auth.json.
   */
  public sync(): void {
    // Set before importing: imports can call getters recursively.
    this.lastCheckTime = performance.now();
    this.load();
    this.autoImportFromSources();
    this.updateLastMtimes();
  }

  /**
   * Checks file modification timestamps on disk and automatically reloads/imports
   * if accounts.json or auth.json has been modified externally. Reads coalesce
   * for 250ms; maxAgeMs=0 checks immediately, while force also reloads unchanged files.
   */
  public reloadIfModified(force = false, maxAgeMs = FILE_CHECK_INTERVAL_MS): boolean {
    const now = performance.now();
    if (!force && now - this.lastCheckTime < maxAgeMs) return false;
    this.lastCheckTime = now;
    const accountsMtime = this.getFileMtime(this.filePath);
    const authMtime = this.getFileMtime(this.piAuthPath);

    let needsLoad = false;
    let needsImport = false;

    if (force || accountsMtime !== this.lastMtimes.accounts) {
      needsLoad = true;
      this.lastMtimes.accounts = accountsMtime;
    }

    if (force || authMtime !== this.lastMtimes.auth) {
      needsImport = true;
      this.lastMtimes.auth = authMtime;
    }

    if (needsLoad) {
      this.load();
    }
    if (needsImport || needsLoad) {
      this.autoImportFromSources();
    }

    return needsLoad || needsImport;
  }

  /**
   * Persists accounts to disk.
   */
  public save(): void {
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore chmod error if unsupported
      }
      this.lastMtimes.accounts = this.getFileMtime(this.filePath);
    } catch (err) {
      console.error("[AccountStore] Failed to save accounts.json:", err);
    }
  }

  /**
   * Synchronizes active account for the provider to ~/.pi/agent/auth.json
   * so standard Pi operations and tools find the active credential.
   */
  public syncActiveToPiAuth(provider: string): void {
    const active = this.getActive(provider);
    if (!active) return;

    const piAuthPath = this.piAuthPath;
    let currentAuth: Record<string, unknown> = {};

    if (existsSync(piAuthPath)) {
      try {
        currentAuth = JSON.parse(readFileSync(piAuthPath, "utf-8")) || {};
      } catch {
        currentAuth = {};
      }
    }
    const existingAuth = currentAuth[provider] as Record<string, unknown> | undefined;
    if (existingAuth) {
      if (
        active.type === "oauth" &&
        existingAuth.type === "oauth" &&
        existingAuth.access === active.access &&
        existingAuth.refresh === active.refresh &&
        existingAuth.expires === active.expires &&
        existingAuth.projectId === active.projectId
      ) {
        return;
      }
      if (
        active.type === "api_key" &&
        existingAuth.type === "api_key" &&
        existingAuth.key === active.apiKey
      ) {
        return;
      }
    }

    // Guard: Do not write back to auth.json if the provider is not already in auth.json
    // and no environment variable is set (avoids undoing user logout).
    const envVal =
      provider === "commandcode"
        ? process.env.COMMANDCODE_API_KEY?.trim()
        : provider === "kenari"
        ? process.env.KENARI_API_KEY?.trim()
        : provider === "tokenharbor"
        ? process.env.TOKENHARBOR_API_KEY?.trim()
        : provider === "inferhub"
        ? process.env.INFERHUB_API_KEY?.trim()
        : provider === "openkodo"
        ? process.env.OPENKODO_API_KEY?.trim()
        : undefined;
    if (!existingAuth && !envVal) {
      return;
    }

    if (active.type === "oauth") {
      currentAuth[provider] = {
        type: "oauth",
        access: active.access,
        refresh: active.refresh,
        expires: active.expires,
        projectId: active.projectId,
        email: active.email,
        accountId: active.accountId,
        clientId: active.clientId,
        orgId: active.orgId,
      };
    } else if (active.type === "api_key") {
      currentAuth[provider] = {
        type: "api_key",
        key: active.apiKey,
      };
    }

    try {
      const dir = dirname(piAuthPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      writeFileSync(piAuthPath, JSON.stringify(currentAuth, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      try {
        chmodSync(piAuthPath, 0o600);
      } catch {
        // Ignore chmod error if unsupported
      }
      this.lastMtimes.auth = this.getFileMtime(this.piAuthPath);
    } catch (err) {
      console.error(`[AccountStore] Failed to sync active account to auth.json for ${provider}:`, err);
    }
  }

  /**
   * Automatically discovers and imports credentials from ~/.pi/agent/auth.json
   * into the accounts store without overwriting newer state.
   */
  public autoImportFromSources(): void {
    let modified = false;

    const findExisting = (
      provider: string,
      email?: string,
      accountId?: string,
      id?: string,
      refresh?: string,
      key?: string
    ) => {
      return this.data.accounts.find((a) => {
        if (a.provider !== provider) return false;
        if (id && a.id === id) return true;
        if (key && (a.apiKey === key || a.access === key)) return true;
        if (email && a.email && a.email.toLowerCase() === email.toLowerCase()) return true;
        if (accountId && a.accountId && a.accountId === accountId) return true;
        if (refresh && a.refresh && a.refresh === refresh) return true;
        return false;
      });
    };

    const extractEmailFromJwt = (token?: string): string | undefined => {
      if (!token) return undefined;
      try {
        const parts = token.split(".");
        if (parts.length === 3) {
          const raw = Buffer.from(parts[1], "base64").toString("utf-8");
          const payload = JSON.parse(raw);
          return (
            payload?.["https://api.openai.com/profile"]?.email ||
            payload?.email ||
            undefined
          );
        }
      } catch {
        // Ignore
      }
      return undefined;
    };

    const extractAccountIdFromJwt = (token?: string): string | undefined => {
      if (!token) return undefined;
      try {
        const parts = token.split(".");
        if (parts.length === 3) {
          const raw = Buffer.from(parts[1], "base64").toString("utf-8");
          const payload = JSON.parse(raw);
          return (
            payload?.["https://api.openai.com/auth"]?.chatgpt_account_id ||
            undefined
          );
        }
      } catch {
        // Ignore
      }
      return undefined;
    };

    const extractPlanTypeFromJwt = (token?: string): string | undefined => {
      if (!token) return undefined;
      try {
        const parts = token.split(".");
        if (parts.length === 3) {
          const raw = Buffer.from(parts[1], "base64").toString("utf-8");
          const payload = JSON.parse(raw);
          const plan = payload?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
          return typeof plan === "string" && plan.trim().length > 0 ? plan.trim().toLowerCase() : undefined;
        }
      } catch {
        // Ignore
      }
      return undefined;
    };

    // Check ~/.pi/agent/auth.json
    const piAuthPath = this.piAuthPath;
    const authProviders = new Set<string>();
    const authExists = existsSync(piAuthPath);
    let canDetectGoLogout = !authExists;
    if (authExists) {
      try {
        const raw = readFileSync(piAuthPath, "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          canDetectGoLogout = true;
          for (const [provider, entry] of Object.entries(parsed)) {
            if (!SUPPORTED_PROVIDERS.has(provider)) continue;
            if (!entry || typeof entry !== "object") continue;
            authProviders.add(provider);
            const cred = entry as Record<string, unknown>;
            if (provider === OPENCODE_GO_ID) {
              const key = cred.type === "api_key" && typeof cred.key === "string" ? cred.key.trim() : "";
              if (!key) continue;
              const id = openCodeGoAccountId(key);
              const previous = this.data.activeAccounts[provider];
              if (previous && previous !== id) {
                // An external key replacement supersedes the prior mirror, not standby logins.
                this.data.accounts = this.data.accounts.filter((account) => account.id !== previous);
              }
              if (!findExisting(provider, undefined, undefined, id, undefined, key)) {
                this.data.accounts.push({ id, provider, type: "api_key", apiKey: key, createdAt: Date.now(), updatedAt: Date.now() });
                modified = true;
              }
              if (previous !== id) {
                this.data.activeAccounts[provider] = id;
                modified = true;
              }
              continue;
            }
            const access = typeof cred.access === "string" ? cred.access : undefined;
            const refresh = typeof cred.refresh === "string" ? cred.refresh : undefined;
            const teamName = typeof cred.teamName === "string" ? cred.teamName : undefined;
            const teamId = typeof cred.teamId === "string" ? cred.teamId : undefined;
            const email =
              (typeof cred.email === "string" ? cred.email : undefined) ||
              teamName ||
              extractEmailFromJwt(access);
            const accountId =
              (typeof cred.accountId === "string" ? cred.accountId : undefined) ||
              extractAccountIdFromJwt(access);
            const projectId = typeof cred.projectId === "string" ? cred.projectId : undefined;
            const key = typeof cred.key === "string" ? cred.key : undefined;
            const clientId = typeof cred.clientId === "string" ? cred.clientId : undefined;
            // Persistent-key providers store the API key itself in `access` once Pi mirrors
            // the login credential into auth.json, so treat it as the account key. Skipping
            // this produced a token-suffix identity and a duplicate account per login.
            const persistentKey =
              key ?? (PERSISTENT_KEY_PROVIDERS.has(provider) && access ? access : undefined);
            const tokenSuffix = refresh ? `token-${refresh.slice(-8)}` : access ? `tok-${access.slice(-8)}` : undefined;
            const identity = email || accountId || (projectId && projectId !== "aicode-consumers" ? projectId : undefined) || (persistentKey ? `key-${persistentKey.slice(-6)}` : undefined) || tokenSuffix || "default";
            const id = provider === "tokenharbor" && persistentKey
              ? tokenHarborAccountId(persistentKey)
              : provider === "inferhub" && persistentKey ? inferHubAccountId(persistentKey)
              : provider === "openkodo" && persistentKey ? openKodoAccountId(persistentKey)
              : AccountStore.generateAccountId(provider, identity);

            const planType =
              (typeof cred.planType === "string" ? cred.planType : undefined) ||
              (provider === "openai-codex" ? extractPlanTypeFromJwt(access) : undefined) ||
              (provider === "commandcode" ? "individual-provider" : undefined);
            const isOAuth = cred.type === "oauth" || !!cred.access;

            const accountType = isOAuth ? "oauth" : "api_key";

            // For API key providers, prune any prior accounts whose key does not match the current key in auth.json
            if (cred.type === "api_key" || persistentKey) {
              const envKeyVal =
                provider === "commandcode"
                  ? process.env.COMMANDCODE_API_KEY?.trim()
                  : provider === "kenari"
                  ? process.env.KENARI_API_KEY?.trim()
                  : provider === "tokenharbor"
                  ? process.env.TOKENHARBOR_API_KEY?.trim()
                  : provider === "inferhub"
                  ? process.env.INFERHUB_API_KEY?.trim()
                  : provider === "openkodo"
                  ? process.env.OPENKODO_API_KEY?.trim()
                  : undefined;
              // Only the account that Pi mirrored into auth.json can go stale here: auth.json
              // holds a single credential per provider, so other stored accounts are deliberate
              // multi-account logins and must survive an import.
              const previousMirrorId = this.data.activeAccounts[provider];
              const priorCount = this.data.accounts.length;
              this.data.accounts = this.data.accounts.filter((a) => {
                if (a.provider !== provider) return true;
                const isSameKey =
                  (persistentKey && (a.apiKey === persistentKey || a.access === persistentKey)) ||
                  (envKeyVal && (a.apiKey === envKeyVal || a.access === envKeyVal));
                if (a.type === "api_key" && !isSameKey) {
                  return a.id !== previousMirrorId;
                }
                return true;
              });
              if (this.data.accounts.length !== priorCount) {
                modified = true;
              }
            }

            // Resolve the surviving account only after pruning so a removed duplicate is
            // never treated as the merge target.
            const existing = provider === "tokenharbor"
              ? findExisting(provider, undefined, undefined, id, undefined, persistentKey)
              : findExisting(provider, email, accountId, id, refresh, persistentKey);

            if (!existing) {
              const account: AccountCredential = {
                id,
                provider,
                type: accountType,
                email,
                accountId,
                projectId,
                clientId,
                orgId: teamId,
                orgName: teamName,
                planType,
                access,
                refresh,
                expires: typeof cred.expires === "number" ? cred.expires : undefined,
                apiKey: persistentKey,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              this.data.accounts.push(account);
              this.data.activeAccounts[provider] = account.id;
              modified = true;
            } else {
              if (PERSISTENT_KEY_PROVIDERS.has(provider) && existing.type !== accountType) {
                existing.type = accountType;
                if (accountType === "oauth") {
                  existing.refresh = refresh || "";
                  existing.expires = typeof cred.expires === "number" ? cred.expires : 0;
                }
                modified = true;
              }
              if (email && !existing.email) existing.email = email;
              if (accountId && !existing.accountId) existing.accountId = accountId;
              if (projectId && !existing.projectId) existing.projectId = projectId;
              if (clientId && !existing.clientId) existing.clientId = clientId;
              if (teamId && !existing.orgId) existing.orgId = teamId;
              if (teamName && !existing.orgName) existing.orgName = teamName;
              if (persistentKey && !existing.apiKey) existing.apiKey = persistentKey;
              if (persistentKey && !existing.access) existing.access = persistentKey;
              if (planType && !existing.planType) existing.planType = planType;
              const credExpires = typeof cred.expires === "number" ? cred.expires : undefined;
              const isPiAuthNewer =
                !existing.access ||
                (credExpires && existing.expires ? credExpires >= existing.expires : true);
              if (isOAuth && access && access !== existing.access && isPiAuthNewer) {
                existing.access = access;
                if (refresh) existing.refresh = refresh;
                if (credExpires) existing.expires = credExpires;
                existing.updatedAt = Date.now();
                modified = true;
              }
              if (this.data.activeAccounts[provider] !== existing.id) {
                this.data.activeAccounts[provider] = existing.id;
                modified = true;
              }
            }
          }
        }
      } catch {
        // Ignore errors
      }
    }

    // Check process.env.COMMANDCODE_API_KEY
    if (process.env.COMMANDCODE_API_KEY) {
      const envKey = process.env.COMMANDCODE_API_KEY.trim();
      if (envKey) {
        authProviders.add("commandcode");
        const id = AccountStore.generateAccountId("commandcode", "env-key");
        const existing = findExisting("commandcode", undefined, undefined, id, undefined, envKey);
        if (!existing) {
          this.data.accounts.push({
            id,
            provider: "commandcode",
            type: "api_key",
            apiKey: envKey,
            access: envKey,
            email: "env-key",
            planType: "individual-provider",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          if (!this.data.activeAccounts["commandcode"]) {
            this.data.activeAccounts["commandcode"] = id;
          }
          modified = true;
        } else if (existing.apiKey !== envKey) {
          existing.apiKey = envKey;
          existing.access = envKey;
          existing.updatedAt = Date.now();
          modified = true;
        }
      }
    }

    // Check process.env.KENARI_API_KEY
    if (process.env.KENARI_API_KEY) {
      const envKey = process.env.KENARI_API_KEY.trim();
      if (envKey) {
        authProviders.add("kenari");
        const id = AccountStore.generateAccountId("kenari", "env-key");
        const existing = findExisting("kenari", undefined, undefined, id, undefined, envKey);
        if (!existing) {
          this.data.accounts.push({
            id,
            provider: "kenari",
            type: "api_key",
            apiKey: envKey,
            access: envKey,
            email: "env-key",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          if (!this.data.activeAccounts["kenari"]) {
            this.data.activeAccounts["kenari"] = id;
          }
          modified = true;
        } else if (existing.apiKey !== envKey) {
          existing.apiKey = envKey;
          existing.access = envKey;
          existing.updatedAt = Date.now();
          modified = true;
        }
      }
    }

    // Token Harbor has no verified account identity API. Match exact credentials,
    // never abbreviated keys, and do not infer a plan or wallet balance.
    const tokenHarborKey = process.env.TOKENHARBOR_API_KEY?.trim();
    if (tokenHarborKey) {
      authProviders.add("tokenharbor");
      const existing = findExisting("tokenharbor", undefined, undefined, undefined, undefined, tokenHarborKey);
      if (!existing) {
        const id = tokenHarborAccountId(tokenHarborKey);
        this.data.accounts.push({ id, provider: "tokenharbor", type: "api_key", apiKey: tokenHarborKey,
          createdAt: Date.now(), updatedAt: Date.now() });
        if (!this.data.activeAccounts.tokenharbor) this.data.activeAccounts.tokenharbor = id;
        modified = true;
      }
    }

    // InferHub account identity is unknown to inference-only keys; match exact keys.
    const inferHubKey = process.env.INFERHUB_API_KEY?.trim();
    if (inferHubKey) {
      authProviders.add("inferhub");
      const existing = findExisting("inferhub", undefined, undefined, undefined, undefined, inferHubKey);
      if (!existing) {
        const id = inferHubAccountId(inferHubKey);
        this.data.accounts.push({ id, provider: "inferhub", type: "api_key", apiKey: inferHubKey,
          createdAt: Date.now(), updatedAt: Date.now() });
        if (!this.data.activeAccounts.inferhub) this.data.activeAccounts.inferhub = id;
        modified = true;
      }
    }

    // OpenKodo account identity is unknown to API keys; match exact keys.
    const openKodoKey = process.env.OPENKODO_API_KEY?.trim();
    if (openKodoKey) {
      authProviders.add("openkodo");
      const existing = findExisting("openkodo", undefined, undefined, undefined, undefined, openKodoKey);
      if (!existing) {
        const id = openKodoAccountId(openKodoKey);
        this.data.accounts.push({ id, provider: "openkodo", type: "api_key", apiKey: openKodoKey,
          createdAt: Date.now(), updatedAt: Date.now() });
        if (!this.data.activeAccounts.openkodo) this.data.activeAccounts.openkodo = id;
        modified = true;
      }
    }

    // If a supported provider has no credentials in auth.json and no env variable,
    // it was logged out externally or never configured:
    for (const provider of SUPPORTED_PROVIDERS) {
      if (!authProviders.has(provider)) {
        if (provider === OPENCODE_GO_ID) {
          // Don't revive a standby after native/external logout, or clear the pool
          // if another process left auth.json temporarily unreadable.
          if (!canDetectGoLogout) continue;
          const count = this.data.accounts.length;
          this.data.accounts = this.data.accounts.filter((a) => a.provider !== provider);
          modified ||= count !== this.data.accounts.length || !!this.data.activeAccounts[provider];
          delete this.data.activeAccounts[provider];
          continue;
        }
        const activeId = this.data.activeAccounts[provider];
        if (activeId) {
          // Only prune the active account that was mirrored into auth.json
          const index = this.data.accounts.findIndex((a) => a.id === activeId);
          if (index >= 0) {
            this.data.accounts.splice(index, 1);
            modified = true;
          }
          delete this.data.activeAccounts[provider];
        }
        // If there are still accounts remaining in accounts.json for this provider:
        const remaining = this.data.accounts.filter((a) => a.provider === provider);
        if (remaining.length > 0) {
          // Promote the next available account to active
          this.data.activeAccounts[provider] = remaining[0].id;
          authProviders.add(provider);
          modified = true;
        } else {
          const countBefore = this.data.accounts.length;
          this.data.accounts = this.data.accounts.filter((a) => a.provider !== provider);
          if (this.data.accounts.length !== countBefore) {
            modified = true;
          }
        }
      }
    }

    if (modified) {
      this.save();
      for (const provider of SUPPORTED_PROVIDERS) {
        if (this.data.activeAccounts[provider] && authProviders.has(provider)) {
          this.syncActiveToPiAuth(provider);
        }
      }
    }
  }

  /**
   * Returns all accounts, optionally filtered by provider.
   */
  public list(provider?: string): AccountCredential[] {
    this.reloadIfModified();
    return this.data.accounts.filter((a) => SUPPORTED_PROVIDERS.has(a.provider) && (!provider || a.provider === provider));
  }

  /**
   * Retrieves an account by its unique ID.
   */
  public get(id: string): AccountCredential | undefined {
    this.reloadIfModified();
    return this.data.accounts.find((a) => a.id === id && SUPPORTED_PROVIDERS.has(a.provider));
  }

  /**
   * Retrieves the currently active account for a provider.
   */
  public getActive(provider: string): AccountCredential | undefined {
    this.reloadIfModified();
    if (!SUPPORTED_PROVIDERS.has(provider)) return undefined;
    const activeId = this.data.activeAccounts[provider];
    if (activeId) {
      const acc = this.get(activeId);
      if (acc) return acc;
    }
    const accounts = this.list(provider);
    return accounts.find((a) => !a.disabledCause) || accounts[0];
  }

  /**
   * Sets the active account for a provider and syncs it to Pi's auth.json.
   */
  public setActive(provider: string, accountId: string): boolean {
    this.reloadIfModified(false, 0);
    const account = this.get(accountId);
    if (!account || account.provider !== provider) {
      return false;
    }
    this.data.activeAccounts[provider] = accountId;
    this.save();
    this.syncActiveToPiAuth(provider);
    return true;
  }

  /**
   * Saves or updates an account in the store.
   */
  public upsert(account: AccountCredential): void {
    const index = this.data.accounts.findIndex((a) => a.id === account.id);
    account.updatedAt = Date.now();
    if (index >= 0) {
      this.data.accounts[index] = account;
    } else {
      this.data.accounts.push(account);
    }
    if (!this.data.activeAccounts[account.provider]) {
      this.data.activeAccounts[account.provider] = account.id;
    }
    this.save();
    this.syncActiveToPiAuth(account.provider);
  }

  /**
   * Removes a provider's entry from ~/.pi/agent/auth.json.
   */
  public removeProviderFromPiAuth(provider: string): void {
    if (!existsSync(this.piAuthPath)) return;
    try {
      const currentAuth = JSON.parse(readFileSync(this.piAuthPath, "utf-8")) || {};
      if (currentAuth[provider]) {
        delete currentAuth[provider];
        writeFileSync(this.piAuthPath, JSON.stringify(currentAuth, null, 2), {
          encoding: "utf-8",
          mode: 0o600,
        });
        this.lastMtimes.auth = this.getFileMtime(this.piAuthPath);
      }
    } catch (err) {
      console.error(`[AccountStore] Failed to remove ${provider} from auth.json:`, err);
    }
  }

  /**
   * Removes an account from the store.
   */
  public remove(id: string): boolean {
    const index = this.data.accounts.findIndex((a) => a.id === id);
    if (index < 0) return false;
    const [removed] = this.data.accounts.splice(index, 1);
    if (this.data.activeAccounts[removed.provider] === id) {
      const remaining = this.list(removed.provider);
      if (remaining.length > 0) {
        this.data.activeAccounts[removed.provider] = remaining[0].id;
        this.syncActiveToPiAuth(removed.provider);
      } else {
        delete this.data.activeAccounts[removed.provider];
        this.removeProviderFromPiAuth(removed.provider);
      }
    }
    // Clean up any session bindings pointing to the removed account
    if (this.data.sessionBindings) {
      for (const [sessionId, provMap] of Object.entries(this.data.sessionBindings)) {
        if (provMap[removed.provider] === id) {
          delete provMap[removed.provider];
          if (Object.keys(provMap).length === 0) {
            delete this.data.sessionBindings[sessionId];
          }
        }
      }
    }
    this.save();
    return true;
  }

  /**
   * Removes all accounts for a specific provider.
   */
  public removeAllForProvider(provider: string): number {
    const countBefore = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter((a) => a.provider !== provider);
    const removedCount = countBefore - this.data.accounts.length;
    delete this.data.activeAccounts[provider];
    this.removeProviderFromPiAuth(provider);

    if (this.data.sessionBindings) {
      for (const [sessionId, provMap] of Object.entries(this.data.sessionBindings)) {
        if (provMap[provider]) {
          delete provMap[provider];
          if (Object.keys(provMap).length === 0) {
            delete this.data.sessionBindings[sessionId];
          }
        }
      }
    }

    this.save();
    return removedCount;
  }

  /**
   * Retrieves the bound account ID for a given session and provider from disk.
   */
  public getSessionBinding(sessionId: string, provider: string): string | undefined {
    if (!sessionId || !provider) return undefined;
    return this.data.sessionBindings?.[sessionId]?.[provider];
  }

  /**
   * Persists a session-to-account binding to disk.
   * Keeps the session store bounded (capped to the 50 most recent sessions).
   */
  public setSessionBinding(sessionId: string, provider: string, accountId: string): void {
    if (!sessionId || !provider || !accountId) return;
    if (!this.data.sessionBindings) {
      this.data.sessionBindings = {};
    }
    let sessionMap = this.data.sessionBindings[sessionId];
    if (!sessionMap) {
      sessionMap = {};
      this.data.sessionBindings[sessionId] = sessionMap;
    }
    if (sessionMap[provider] !== accountId) {
      sessionMap[provider] = accountId;

      // Cap stored sessions to 50 most recent to prevent indefinite growth
      const sessionKeys = Object.keys(this.data.sessionBindings);
      if (sessionKeys.length > 50) {
        const excess = sessionKeys.slice(0, sessionKeys.length - 50);
        for (const k of excess) {
          delete this.data.sessionBindings[k];
        }
      }

      this.save();
    }
  }

  /**
   * Clears a session binding when explicitly needed.
   */
  public removeSessionBinding(sessionId: string, provider?: string): void {
    if (!sessionId || !this.data.sessionBindings?.[sessionId]) return;
    if (provider) {
      delete this.data.sessionBindings[sessionId][provider];
      if (Object.keys(this.data.sessionBindings[sessionId]).length === 0) {
        delete this.data.sessionBindings[sessionId];
      }
    } else {
      delete this.data.sessionBindings[sessionId];
    }
    this.save();
  }

  /**
   * Marks an account as rate-limited / blocked until a specified timestamp.
   */
  public setBlocked(id: string, cooldownMs: number, reason = "Rate limited (429)"): void {
    const account = this.get(id);
    if (account) {
      account.blockedUntil = Date.now() + cooldownMs;
      account.blockedReason = reason;
      this.save();
    }
  }

  /**
   * Clears any active block on an account.
   */
  public clearBlock(id: string): void {
    const account = this.get(id);
    if (account && (account.blockedUntil || account.blockedReason)) {
      account.blockedUntil = null;
      account.blockedReason = null;
      this.save();
    }
  }

  /**
   * Checks if an account is currently blocked.
   */
  public isBlocked(account: AccountCredential): boolean {
    if (account.disabledCause) return true;
    if (!account.blockedUntil) return false;
    if (Date.now() >= account.blockedUntil) {
      // Cooldown expired
      account.blockedUntil = null;
      account.blockedReason = null;
      return false;
    }
    return true;
  }
}
