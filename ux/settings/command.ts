import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isFeedbackToolActive } from "../../tools/feedback/index.ts";
import { isSubagentActive } from "../../tools/subagent/index.ts";
import { isWebActive } from "../../tools/web/index.ts";
import { refreshProviderCatalogs } from "../../providers/refresh.ts";
import { findAvailablePickerModel, getAvailablePickerModels } from "../available-models.ts";
import { getThinkingLevelOptions, SESSION_THINKING_VALUE, THINKING_LEVELS } from "../thinking-levels.ts";
import { EnhancedSettingsComponent } from "./component.ts";
import { formatEnhancedSettings, formatSettingValue } from "./format.ts";
import { EnhancedSettingsStore } from "./store.ts";
import {
  TOOL_CACHE_SETTINGS,
  assessToolCacheWarning,
  describeToolCacheChange,
  describeToolCacheWarningReason,
  isToolCacheSetting,
} from "./tool-cache.ts";
import {
  MODEL_SETTING_SESSION_VALUE,
  ORDER_SETTING_IDS,
  SETTING_DEFINITIONS,
  THINKING_SETTING_MODEL_KEYS,
  isModelSetting,
  isNumericSetting,
  isOrderSetting,
  isThinkingSetting,
  numericSettingHint,
  parseAntigravityToolPermission,
  parseNumericSetting,
  parseOrderSetting,
  type EnhancedSettingKey,
} from "./types.ts";
import { parseThresholdPercentValue } from "./compaction.ts";
import { isAgyModelRef } from "../../tools/antigravity/catalog.ts";
import {
  getExternalDisabledKeyOverrides,
  getExternalDisabledSetting,
  supportsAntigravityModelSetting,
} from "./antigravity.ts";

/**
 * Handles the /settings-enhanced command.
 */
export async function handleSettingsEnhancedCommand(
  args: string,
  ctx: ExtensionCommandContext
): Promise<void> {
  const store = EnhancedSettingsStore.getInstance();
  store.refresh();
  const trimmed = args.trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const action = parts[0]?.toLowerCase();

  // Subcommand: reset
  if (action === "reset") {
    store.reset();
    if (ctx.hasUI) {
      ctx.ui.notify("Enhanced settings reset to default values", "info");
    } else {
      console.log("Enhanced settings reset to default values.");
    }
    return;
  }

  const provider = ctx.model?.provider;
  const disabledContext = { subagentModel: store.get("subagent.model") };
  const disabledKeys = getExternalDisabledKeyOverrides(provider, disabledContext);

  // Subcommand: list
  if (action === "list") {
    const activeSettings = store.getAll();
    activeSettings["feedback.askUser"] = isFeedbackToolActive();
    activeSettings["subagent.enabled"] = isSubagentActive();
    activeSettings["web.enabled"] = isWebActive();
    const output = formatEnhancedSettings(activeSettings, store.getFilePath(), { disabledKeys });
    if (ctx.hasUI) {
      ctx.ui.notify(output, "info");
    } else {
      console.log(output);
    }
    return;
  }

  // Subcommand: get <key>
  if (action === "get") {
    const key = parts[1] as EnhancedSettingKey;
    if (!key || !(key in SETTING_DEFINITIONS)) {
      const validKeys = Object.keys(SETTING_DEFINITIONS).join(", ");
      const msg = `Unknown setting key. Available keys:\n${validKeys}`;
      if (ctx.hasUI) {
        ctx.ui.notify(msg, "error");
      } else {
        console.error(msg);
      }
      return;
    }

    const disabled = getExternalDisabledSetting(provider, key, disabledContext);
    if (disabled) {
      const saved = store.get(key);
      const formatted = `${key} = disabled (${disabled.reason}; saved: ${formatSettingValue(key, saved)})`;
      if (ctx.hasUI) {
        ctx.ui.notify(formatted, "info");
      } else {
        console.log(formatted);
      }
      return;
    }

    let val = store.get(key);
    let note = "";
    if (key === "feedback.askUser") {
      const active = isFeedbackToolActive();
      if (active !== val) {
        val = active as any;
        note = " (session active)";
      }
    } else if (key === "subagent.enabled") {
      const active = isSubagentActive();
      if (active !== val) {
        val = active as any;
        note = " (session active)";
      }
    } else if (key === "web.enabled") {
      const active = isWebActive();
      if (active !== val) {
        val = active as any;
        note = " (session active)";
      }
    }
    const formatted = `${key} = ${formatSettingValue(key, val)}${note}`;
    if (ctx.hasUI) {
      ctx.ui.notify(formatted, "info");
    } else {
      console.log(formatted);
    }
    return;
  }

  // Subcommand: set <key> <value>
  if (action === "set") {
    const key = parts[1] as EnhancedSettingKey;
    const rawValue = parts[2];
    const rawVal = rawValue?.toLowerCase();

    if (!key || !(key in SETTING_DEFINITIONS)) {
      const validKeys = Object.keys(SETTING_DEFINITIONS).join(", ");
      const msg = `Unknown setting key. Available keys:\n${validKeys}`;
      if (ctx.hasUI) {
        ctx.ui.notify(msg, "error");
      } else {
        console.error(msg);
      }
      return;
    }

    const disabled = getExternalDisabledSetting(provider, key, disabledContext);
    if (disabled) {
      const msg = `${key} is ${disabled.reason}.`;
      if (ctx.hasUI) ctx.ui.notify(msg, "warning");
      else console.error(msg);
      return;
    }

    const def = SETTING_DEFINITIONS[key];
    if (isModelSetting(key)) {
      if (rawVal === MODEL_SETTING_SESSION_VALUE) {
        store.set(key, MODEL_SETTING_SESSION_VALUE);
      } else if (rawValue && !supportsAntigravityModelSetting(key) && isAgyModelRef(rawValue)) {
        const msg =
          key === "git.commitModel"
            ? "Antigravity models cannot be used for git.commitModel (/commit and /git require a Pi model). Choose a non-Antigravity model."
            : "Antigravity models cannot be used for session.titleModel (automatic titles require a Pi model). Choose a non-Antigravity model.";
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      } else if (rawValue && await findAvailablePickerModel(ctx, rawValue, ctx.signal).catch(() => undefined)) {
        store.set(key, rawValue);
      } else {
        const msg = "Choose 'session' or an available provider/model from /settings-enhanced.";
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
    } else if (isThinkingSetting(key)) {
      const modelRef = store.get(THINKING_SETTING_MODEL_KEYS[key]);
      const levels = modelRef === MODEL_SETTING_SESSION_VALUE
        ? THINKING_LEVELS
        : getThinkingLevelOptions(ctx.modelRegistry.getAll(), modelRef).levels;
      const allowed = [SESSION_THINKING_VALUE, ...levels] as const;
      const value = allowed.find((level) => level === rawVal);
      if (!value) {
        const msg = `Invalid value for ${key}. Allowed: ${allowed.join(", ")}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
      store.set(key, value);
    } else if (isNumericSetting(key)) {
      const value = parts.length === 3 ? parseNumericSetting(key, rawValue) : undefined;
      if (value === undefined) {
        const msg = `Invalid value for ${key}. ${numericSettingHint(key)}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
      store.set(key, value);
    } else if (key === "compaction.thresholdPercent") {
      const value = parts.length === 3 ? parseThresholdPercentValue(rawValue) : undefined;
      if (value === undefined) {
        const msg = `Invalid value for ${key}. Enter 'default' for Pi's native limit, or a percent from 30 to 95 in 5% steps (e.g. 85 or 85%).`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
      store.set(key, value);
      const contextWindow = ctx.model?.contextWindow ?? ctx.getContextUsage?.()?.contextWindow;
      // Always sync (even without a window) so "default" clears a stale
      // native override; syncCompactionThresholdForWindow no-ops for percents
      // without a window.
      void import("../threshold.ts")
        .then(({ syncCompactionThresholdForWindow }) =>
          syncCompactionThresholdForWindow(value, contextWindow ?? 0)
        )
        .catch(() => {});
    } else if (isOrderSetting(key)) {
      // Full remaining arg string, so commas/spaces like "tavily, brave, exa" parse.
      const joined = trimmed.slice(trimmed.indexOf(key) + key.length).trim();
      const value = parseOrderSetting(key, joined);
      if (value === undefined) {
        const msg = `Invalid value for ${key}. Expected a comma-separated list of provider ids: ${ORDER_SETTING_IDS[key].join(", ")}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
      store.set(key, value as any);
    } else if (typeof def.defaultValue === "boolean") {
      const isEnabling = rawVal === "true" || rawVal === "enabled" || rawVal === "1" || rawVal === "on";
      const isDisabling = rawVal === "false" || rawVal === "disabled" || rawVal === "0" || rawVal === "off";

      if (!isEnabling && !isDisabling) {
        const msg = `Invalid value for ${key}. Expected 'enabled' or 'disabled'.`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }

      const changesTools = isToolCacheSetting(key) && TOOL_CACHE_SETTINGS[key].isActive() !== isEnabling;
      if (changesTools) {
        const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
        const warning = assessToolCacheWarning(tokens, ctx.model);
        if (warning) {
          const warn = `⚠ Warning: ${describeToolCacheWarningReason(warning)} ${describeToolCacheChange(key, isEnabling)} Cache misses may increase latency and token costs.`;
          if (ctx.hasUI) ctx.ui.notify(warn, "warning");
          else console.warn(`\x1b[33m${warn}\x1b[0m`);
        }
      }
      store.set(key, isEnabling, { notifyIfUnchanged: changesTools });
    } else if (key === "antigravity.toolPermission") {
      const value = parts.length === 3 ? parseAntigravityToolPermission(rawValue) : undefined;
      if (!value) {
        const msg = `Invalid value for ${key}. Allowed: ${def.options.join(", ")}`;
        if (ctx.hasUI) ctx.ui.notify(msg, "error");
        else console.error(msg);
        return;
      }
      store.set(key, value);
    } else if (def.options.includes(rawVal)) {
      store.set(key, rawVal as any);
    } else {
      const msg = `Invalid value for ${key}. Allowed: ${def.options.join(", ")}`;
      if (ctx.hasUI) ctx.ui.notify(msg, "error");
      else console.error(msg);
      return;
    }

    const updated = store.get(key);
    const msg = `Set ${key} = ${formatSettingValue(key, updated)}`;
    if (ctx.hasUI) {
      ctx.ui.notify(msg, "info");
    } else {
      console.log(msg);
    }
    return;
  }

  // Default interactive / TUI mode
  if (ctx.hasUI && ctx.mode === "tui") {
    refreshProviderCatalogs(ctx);
    let availableModels: Awaited<ReturnType<typeof getAvailablePickerModels>> = [];
    try {
      availableModels = await getAvailablePickerModels(ctx);
    } catch {
      ctx.ui.notify("Could not load available models; model choices are unavailable.", "warning");
    }
    await ctx.ui.custom<void>((tui, theme, kb, done) => {
      return new EnhancedSettingsComponent(tui, theme, () => done(undefined), ctx, availableModels, kb);
    });
    return;
  }

  // Non-TUI mode fallback: print settings overview
  const activeSettings = store.getAll();
  activeSettings["feedback.askUser"] = isFeedbackToolActive();
  activeSettings["subagent.enabled"] = isSubagentActive();
  activeSettings["web.enabled"] = isWebActive();
  const output = formatEnhancedSettings(activeSettings, store.getFilePath(), { disabledKeys });
  console.log(output);
}
