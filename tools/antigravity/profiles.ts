/**
 * Manual profile switching for the Antigravity CLI (`agy`).
 *
 * Each profile points `agy` at its own state directory without ever reading,
 * copying, or managing OAuth tokens. The `default` profile uses the user's
 * normal `~/.gemini/` directory; additional named profiles live under
 * `~/.pi/agent/antigravity-profiles/<name>/` and isolate `agy` CLI subcommands
 * via `HOME`/`USERPROFILE` and `agy acp` via `--gemini-dir` (keeping real `HOME`
 * intact for agent tools).
 *
 * Switching is strictly manual: never auto-rotate, pool, balance, or fail over
 * across profiles (Google Antigravity Terms §6(c)).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_AGY_PROFILE_NAME = "default";
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const STORE_VERSION = 1;

export interface AgyProfileMetadata {
  name: string;
  /** Sanitized account email/summary parsed from `agy login --status` stdout, if known. */
  email?: string;
  createdAt: number;
}

interface AgyProfileStoreData {
  version: number;
  activeProfile: string;
  profiles: AgyProfileMetadata[];
}

export interface AgyProfileInfo {
  name: string;
  isDefault: boolean;
  active: boolean;
  email?: string;
  createdAt?: number;
  /** Root directory used as `HOME` for isolated `agy` CLI invocations (`undefined` for `default`). */
  homeDir?: string;
  /** `.gemini` directory used by `agy` (both CLI and `agy acp --gemini-dir`). */
  geminiDir: string;
}

const VALID_EMAIL_CHARS = /^[^\s<>()[\]\\,;:@"]+@[^\s<>()[\]\\,;:@"]+\.[^\s<>()[\]\\,;:@"]+$/;

function getPiAgentDir(home: string = homedir()): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override || join(home, ".pi", "agent");
}

export function getAgyProfilesConfigPath(home: string = homedir()): string {
  return join(getPiAgentDir(home), "antigravity-profiles.json");
}

export function getAgyProfilesRootDir(home: string = homedir()): string {
  return join(getPiAgentDir(home), "antigravity-profiles");
}

export function normalizeAgyProfileName(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !PROFILE_NAME_PATTERN.test(normalized)) return undefined;
  return normalized;
}

export function isValidAgyProfileName(raw: string | undefined): boolean {
  return normalizeAgyProfileName(raw) !== undefined;
}

/**
 * Extract an email address from `agy login --status` stdout when present
 * (e.g. `Signed in as user@example.com (Google OAuth).`). Never parses token files.
 */
export function parseAgyEmailFromAuthSummary(summary: string | undefined): string | undefined {
  if (!summary) return undefined;
  const match = summary.match(/\bSigned in as\s+([^\s(]+)\b/i);
  const candidate = match?.[1]?.trim();
  if (!candidate || !VALID_EMAIL_CHARS.test(candidate)) return undefined;
  return candidate;
}

function defaultStoreData(): AgyProfileStoreData {
  return {
    version: STORE_VERSION,
    activeProfile: DEFAULT_AGY_PROFILE_NAME,
    profiles: [{ name: DEFAULT_AGY_PROFILE_NAME, createdAt: 0 }],
  };
}

function readStoreData(home: string = homedir()): AgyProfileStoreData {
  const path = getAgyProfilesConfigPath(home);
  if (!existsSync(path)) return defaultStoreData();
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<AgyProfileStoreData>;
    const seen = new Set<string>();
    const profiles: AgyProfileMetadata[] = [];

    const rawProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
    for (const item of rawProfiles) {
      if (!item || typeof item !== "object") continue;
      const name = normalizeAgyProfileName((item as Partial<AgyProfileMetadata>).name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const rawEmail = (item as Partial<AgyProfileMetadata>).email;
      const email = typeof rawEmail === "string" && rawEmail.trim() ? rawEmail.trim() : undefined;
      const rawCreatedAt = (item as Partial<AgyProfileMetadata>).createdAt;
      const createdAt = typeof rawCreatedAt === "number" && Number.isFinite(rawCreatedAt) ? rawCreatedAt : 0;
      profiles.push({ name, ...(email ? { email } : {}), createdAt });
    }

    if (!seen.has(DEFAULT_AGY_PROFILE_NAME)) {
      profiles.unshift({ name: DEFAULT_AGY_PROFILE_NAME, createdAt: 0 });
      seen.add(DEFAULT_AGY_PROFILE_NAME);
    }

    const activeCandidate = normalizeAgyProfileName(raw.activeProfile);
    const activeProfile = activeCandidate && seen.has(activeCandidate)
      ? activeCandidate
      : DEFAULT_AGY_PROFILE_NAME;

    return {
      version: STORE_VERSION,
      activeProfile,
      profiles,
    };
  } catch {
    return defaultStoreData();
  }
}

function writeStoreData(data: AgyProfileStoreData, home: string = homedir()): void {
  const path = getAgyProfilesConfigPath(home);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = join(dir, `.antigravity-profiles.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf-8", mode: 0o600 });
    renameSync(tmpPath, path);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    writeFileSync(path, serialized, { encoding: "utf-8", mode: 0o600 });
  }
}

function buildProfileInfo(meta: AgyProfileMetadata, activeName: string, home: string = homedir()): AgyProfileInfo {
  const isDefault = meta.name === DEFAULT_AGY_PROFILE_NAME;
  const homeDir = isDefault ? undefined : join(getAgyProfilesRootDir(home), meta.name);
  const geminiDir = join(homeDir ?? home, ".gemini");
  return {
    name: meta.name,
    isDefault,
    active: meta.name === activeName,
    email: meta.email,
    createdAt: meta.createdAt,
    homeDir,
    geminiDir,
  };
}

/** Return the name of the currently active Antigravity profile (`"default"` if none configured). */
export function getActiveAgyProfileName(home: string = homedir()): string {
  return readStoreData(home).activeProfile;
}

/** Return full descriptor for the currently active Antigravity profile. */
export function getActiveAgyProfile(home: string = homedir()): AgyProfileInfo {
  const store = readStoreData(home);
  const meta =
    store.profiles.find((p) => p.name === store.activeProfile) ??
    store.profiles[0] ?? { name: DEFAULT_AGY_PROFILE_NAME, createdAt: 0 };
  return buildProfileInfo(meta, store.activeProfile, home);
}

/** Look up a profile by name, or `undefined` if it does not exist. */
export function getAgyProfile(name: string, home: string = homedir()): AgyProfileInfo | undefined {
  const normalized = normalizeAgyProfileName(name);
  if (!normalized) return undefined;
  const store = readStoreData(home);
  const meta = store.profiles.find((p) => p.name === normalized);
  return meta ? buildProfileInfo(meta, store.activeProfile, home) : undefined;
}

/** List all configured Antigravity profiles (always includes `default` first). */
export function listAgyProfiles(home: string = homedir()): AgyProfileInfo[] {
  const store = readStoreData(home);
  const sorted = [...store.profiles].sort((a, b) => {
    if (a.name === DEFAULT_AGY_PROFILE_NAME) return -1;
    if (b.name === DEFAULT_AGY_PROFILE_NAME) return 1;
    return a.name.localeCompare(b.name);
  });
  return sorted.map((meta) => buildProfileInfo(meta, store.activeProfile, home));
}

/** Whether multiple Antigravity profiles are configured. */
export function hasMultipleAgyProfiles(home: string = homedir()): boolean {
  return readStoreData(home).profiles.length > 1;
}

/** `.gemini` directory for a profile (defaults to the active profile). */
export function getAgyGeminiDir(profileName?: string, home: string = homedir()): string {
  if (profileName) {
    const profile = getAgyProfile(profileName, home);
    if (profile) return profile.geminiDir;
    const normalized = normalizeAgyProfileName(profileName);
    if (normalized && normalized !== DEFAULT_AGY_PROFILE_NAME) {
      return join(getAgyProfilesRootDir(home), normalized, ".gemini");
    }
    return join(home, ".gemini");
  }
  return getActiveAgyProfile(home).geminiDir;
}

/** Model cache path scoped to a profile (preserving legacy path for `default`). */
export function getAgyModelsCachePath(profileName?: string, home: string = homedir()): string {
  const name = profileName ? (normalizeAgyProfileName(profileName) ?? DEFAULT_AGY_PROFILE_NAME) : getActiveAgyProfileName(home);
  if (name === DEFAULT_AGY_PROFILE_NAME) {
    return join(getPiAgentDir(home), "agy-models-cache.json");
  }
  return join(getAgyProfilesRootDir(home), name, "models-cache.json");
}

/**
 * Environment variables for spawning `agy` CLI subcommands (`login`, `logout`,
 * `login --status`, `usage`, `models`, `-p`) against the specified or active profile.
 * Returns `undefined` for `default` so the process inherits `process.env` untouched.
 */
export function getAgyCliEnv(
  profileName?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): NodeJS.ProcessEnv | undefined {
  const profile = profileName ? getAgyProfile(profileName, home) : getActiveAgyProfile(home);
  if (!profile || profile.isDefault || !profile.homeDir) return undefined;
  mkdirSync(profile.geminiDir, { recursive: true, mode: 0o700 });
  return {
    ...baseEnv,
    HOME: profile.homeDir,
    USERPROFILE: profile.homeDir,
    // Keep Pi settings/agent paths pointing at the real agent dir if hooks inspect them.
    PI_CODING_AGENT_DIR: baseEnv.PI_CODING_AGENT_DIR || getPiAgentDir(home),
  };
}

/** Create a new named profile and its isolated directory. */
export function createAgyProfile(rawName: string, home: string = homedir()): AgyProfileInfo {
  const name = normalizeAgyProfileName(rawName);
  if (!name) {
    throw new Error(
      `Invalid profile name "${rawName}". Use 1-32 lowercase letters, numbers, '-' or '_' (starting with a letter or digit).`
    );
  }
  if (name === DEFAULT_AGY_PROFILE_NAME) {
    throw new Error(`Profile "${DEFAULT_AGY_PROFILE_NAME}" already exists.`);
  }
  const store = readStoreData(home);
  if (store.profiles.some((p) => p.name === name)) {
    throw new Error(`Antigravity profile "${name}" already exists.`);
  }
  const meta: AgyProfileMetadata = {
    name,
    createdAt: Date.now(),
  };
  store.profiles.push(meta);
  writeStoreData(store, home);
  const info = buildProfileInfo(meta, store.activeProfile, home);
  mkdirSync(info.geminiDir, { recursive: true, mode: 0o700 });
  return info;
}

/** Switch the active Antigravity profile (user-initiated only). */
export function setActiveAgyProfile(rawName: string, home: string = homedir()): AgyProfileInfo {
  const name = normalizeAgyProfileName(rawName);
  if (!name) {
    throw new Error(`Invalid Antigravity profile name "${rawName}".`);
  }
  const store = readStoreData(home);
  const meta = store.profiles.find((p) => p.name === name);
  if (!meta) {
    throw new Error(`Antigravity profile "${name}" does not exist.`);
  }
  if (store.activeProfile !== name) {
    store.activeProfile = name;
    writeStoreData(store, home);
  }
  const info = buildProfileInfo(meta, store.activeProfile, home);
  if (!info.isDefault) {
    mkdirSync(info.geminiDir, { recursive: true, mode: 0o700 });
  }
  return info;
}

/** Update the cached display email for a profile (from `agy login --status` stdout only). */
export function updateAgyProfileEmail(
  profileName: string,
  email: string | undefined,
  home: string = homedir()
): void {
  const normalized = normalizeAgyProfileName(profileName);
  if (!normalized) return;
  const store = readStoreData(home);
  const meta = store.profiles.find((p) => p.name === normalized);
  if (!meta) return;
  const cleanEmail = email?.trim() || undefined;
  if (meta.email === cleanEmail) return;
  meta.email = cleanEmail;
  writeStoreData(store, home);
}

/** Delete a named profile and its isolated directory (cannot remove `default`). */
export function deleteAgyProfile(rawName: string, home: string = homedir()): { removedActive: boolean } {
  const name = normalizeAgyProfileName(rawName);
  if (!name) {
    throw new Error(`Invalid Antigravity profile name "${rawName}".`);
  }
  if (name === DEFAULT_AGY_PROFILE_NAME) {
    throw new Error(`Cannot remove the "${DEFAULT_AGY_PROFILE_NAME}" profile.`);
  }
  const store = readStoreData(home);
  const index = store.profiles.findIndex((p) => p.name === name);
  if (index < 0) {
    throw new Error(`Antigravity profile "${name}" does not exist.`);
  }
  const removedActive = store.activeProfile === name;
  store.profiles.splice(index, 1);
  if (removedActive) {
    store.activeProfile = DEFAULT_AGY_PROFILE_NAME;
  }
  writeStoreData(store, home);

  const profileDir = join(getAgyProfilesRootDir(home), name);
  if (existsSync(profileDir)) {
    rmSync(profileDir, { recursive: true, force: true });
  }
  return { removedActive };
}

/** Compact label for the active profile in `/usage` and footer UI. */
export function getActiveAgyUsageIdentity(options: { compact?: boolean } = {}, home: string = homedir()): string {
  const active = getActiveAgyProfile(home);
  if (options.compact) {
    return active.isDefault ? "agy" : `agy:${active.name}`;
  }
  if (active.email) {
    return active.isDefault && !hasMultipleAgyProfiles(home)
      ? active.email
      : `${active.name} (${active.email})`;
  }
  return active.isDefault && !hasMultipleAgyProfiles(home) ? "agy" : active.name;
}

/** Check whether the active profile has an existing models cache file on disk. */
export function hasActiveAgyModelsCache(home: string = homedir()): boolean {
  const path = getAgyModelsCachePath(undefined, home);
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
