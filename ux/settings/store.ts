import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_ENHANCED_SETTINGS,
  SETTING_DEFINITIONS,
  isModelSetting,
  isNumericSetting,
  isOrderSetting,
  parseAntigravityToolPermission,
  parseNumericSetting,
  parseOrderSetting,
  type EnhancedSettingKey,
  type EnhancedSettings,
} from "./types.ts";
import { parseThresholdPercentValue } from "./compaction.ts";

const FILE_CHECK_INTERVAL_MS = 250;

type SettingsChangeListener = (settings: EnhancedSettings, changedKey?: EnhancedSettingKey) => void;

/**
 * Persistent store for pi-enhanced extension suite configuration.
 * Persists to ~/.pi/agent/enhanced-settings.json.
 */
export class EnhancedSettingsStore {
  private static instance?: EnhancedSettingsStore;
  private filePath: string;
  private settings: EnhancedSettings;
  private lastMtime = 0;
  private lastCheckTime = -Infinity;
  private listeners: Set<SettingsChangeListener> = new Set();

  private constructor(customPath?: string) {
    if (customPath) {
      this.filePath = customPath;
    } else if (process.env.PI_CODING_AGENT_DIR) {
      this.filePath = join(process.env.PI_CODING_AGENT_DIR, "enhanced-settings.json");
    } else {
      this.filePath = join(homedir(), ".pi/agent/enhanced-settings.json");
    }

    this.settings = this.cloneDefaults();
    this.load();
    this.lastCheckTime = performance.now();
  }

  public static getInstance(): EnhancedSettingsStore {
    if (!EnhancedSettingsStore.instance) {
      EnhancedSettingsStore.instance = new EnhancedSettingsStore();
    }
    return EnhancedSettingsStore.instance;
  }

  /**
   * Returns path to the settings file.
   */
  public getFilePath(): string {
    return this.filePath;
  }

  /**
   * Retrieves current value for a given setting key.
   * Order settings return a copy so callers cannot mutate stored state.
   */
  public get<K extends EnhancedSettingKey>(key: K): EnhancedSettings[K] {
    this.checkExternalChanges();
    const value = this.settings[key];
    return Array.isArray(value) ? [...value] as EnhancedSettings[K] : value;
  }

  /**
   * Updates a single setting and persists to disk.
   */
  public set<K extends EnhancedSettingKey>(
    key: K,
    value: EnhancedSettings[K],
    options: { notifyIfUnchanged?: boolean } = {},
  ): void {
    this.checkExternalChanges(true);
    const current = Array.isArray(value) ? [...value] : value;
    // Arrays never strictly equal, so compare by JSON to avoid pointless saves/notifies.
    const unchanged = Array.isArray(current)
      ? JSON.stringify(this.settings[key]) === JSON.stringify(current)
      : this.settings[key] === current;
    if (unchanged) {
      if (options.notifyIfUnchanged) this.notify(key);
      return;
    }

    this.settings[key] = current as EnhancedSettings[K];
    this.save();
    this.notify(key);
  }

  /**
   * Returns a copy of all current settings.
   */
  public getAll(): EnhancedSettings {
    this.checkExternalChanges();
    return { ...this.settings };
  }

  /** Explicit commands bypass the render-path polling interval. */
  public refresh(): void {
    this.checkExternalChanges(true);
  }

  /**
   * Resets all settings to their default values.
   */
  public reset(): void {
    this.settings = this.cloneDefaults();
    this.save();
    this.notify();
  }

  /**
   * Subscribes to setting change events.
   */
  public onChange(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(changedKey?: EnhancedSettingKey): void {
    const copy: EnhancedSettings = { ...this.settings };
    // Give listeners copies of array settings so they cannot mutate state.
    (Object.keys(copy) as EnhancedSettingKey[]).forEach((k) => {
      const v = copy[k];
      if (Array.isArray(v)) (copy as unknown as Record<string, unknown>)[k] = [...v];
    });
    for (const listener of this.listeners) {
      try {
        listener(copy, changedKey);
      } catch (err) {
        console.error("[EnhancedSettingsStore] Listener error:", err);
      }
    }
  }

  private cloneDefaults(): EnhancedSettings {
    // Spread alone would share default arrays; clone them so per-instance
    // mutation can never corrupt the module-level defaults.
    const fresh: EnhancedSettings = { ...DEFAULT_ENHANCED_SETTINGS };
    (Object.keys(fresh) as EnhancedSettingKey[]).forEach((k) => {
      const v = fresh[k];
      if (Array.isArray(v)) (fresh as unknown as Record<string, unknown>)[k] = [...v];
    });
    return fresh;
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) {
        this.settings = this.cloneDefaults();
        this.save();
        return;
      }

      const stat = statSync(this.filePath);
      this.lastMtime = stat.mtimeMs;
      const content = readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(content);

      if (parsed && typeof parsed === "object") {
        for (const key of Object.keys(SETTING_DEFINITIONS) as EnhancedSettingKey[]) {
          if (isNumericSetting(key)) {
            this.settings[key] = parseNumericSetting(key, parsed[key]) ?? DEFAULT_ENHANCED_SETTINGS[key];
            continue;
          }
          if (isOrderSetting(key)) {
            this.settings[key] = (parseOrderSetting(key, parsed[key]) ?? [...(DEFAULT_ENHANCED_SETTINGS[key] as string[])]) as never;
            continue;
          }
          if (key in parsed) {
            const rawVal = parsed[key];
            const def = SETTING_DEFINITIONS[key];

            const target = this.settings as Record<string, any>;
            if (typeof def.defaultValue === "boolean") {
              if (typeof rawVal === "boolean") {
                target[key] = rawVal;
              } else if (rawVal === "enabled" || rawVal === "true") {
                target[key] = true;
              } else if (rawVal === "disabled" || rawVal === "false") {
                target[key] = false;
              }
            } else if (
              isModelSetting(key) &&
              typeof rawVal === "string" &&
              rawVal.trim()
            ) {
              target[key] = rawVal.trim();
            } else if (key === "usage.contextFormat" && (rawVal === "default" || rawVal === "alternate")) {
              target[key] = rawVal === "default" ? "pi" : "pi-enhanced";
            } else if (key === "compaction.thresholdPercent") {
              const percent = parseThresholdPercentValue(rawVal);
              if (percent !== undefined) target[key] = percent;
            } else if (key === "antigravity.toolPermission") {
              const permission = parseAntigravityToolPermission(rawVal);
              if (permission !== undefined) target[key] = permission;
            } else if (def.options.includes(rawVal)) {
              target[key] = rawVal;
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[EnhancedSettingsStore] Failed to read ${this.filePath}, using defaults:`, err);
      this.settings = this.cloneDefaults();
    }
  }

  private save(): void {
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }

      const json = JSON.stringify(this.settings, null, 2);
      writeFileSync(this.filePath, json, { encoding: "utf-8", mode: 0o600 });
      const stat = statSync(this.filePath);
      this.lastMtime = stat.mtimeMs;
    } catch (err) {
      console.error(`[EnhancedSettingsStore] Failed to write ${this.filePath}:`, err);
    }
  }

  private checkExternalChanges(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastCheckTime < FILE_CHECK_INTERVAL_MS) return;
    // Stamp before notifying so listeners' getters cannot recursively poll.
    this.lastCheckTime = now;
    try {
      const stat = statSync(this.filePath);
      if (stat.mtimeMs !== this.lastMtime) {
        this.load();
        this.notify();
      }
    } catch {
      // Ignore check errors
    }
  }
}
