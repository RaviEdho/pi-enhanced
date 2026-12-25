import { SESSION_THINKING_VALUE } from "../thinking-levels.ts";
import {
  MODEL_SETTING_SESSION_VALUE,
  SETTING_DEFINITIONS,
  isModelSetting,
  isOrderSetting,
  isThinkingSetting,
  type EnhancedSettingKey,
  type EnhancedSettings,
  type SettingDefinition,
} from "./types.ts";

/**
 * Formats enhanced settings into a clean ANSI-compatible terminal string.
 */
export function formatEnhancedSettings(
  settings: EnhancedSettings,
  filePath?: string,
  options: {
    color?: boolean;
    width?: number;
    disabledKeys?: Partial<Record<EnhancedSettingKey, { value?: string; reason?: string }>>;
  } = {}
): string {
  const useColor = options.color !== false;
  const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
  const accent = (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s);
  const green = (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);
  const yellow = (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s);

  const lines: string[] = [];

  lines.push(bold(accent("Enhanced Settings")));
  if (filePath) {
    lines.push(dim(`Config: ${filePath}`));
  }
  lines.push("");

  const categories: Array<SettingDefinition["category"]> = [
    "Agent Tools",
    "UX & Telemetry",
    "Multi-Account",
  ];

  for (const cat of categories) {
    const defs = (Object.values(SETTING_DEFINITIONS) as SettingDefinition[]).filter(
      (d) => d.category === cat
    );
    if (defs.length === 0) continue;

    lines.push(bold(dim(`── ${cat} ──`)));

    for (const def of defs) {
      const disabledOverride = options.disabledKeys?.[def.key];
      const rawVal = settings[def.key];
      let valDisplay: string;

      if (disabledOverride) {
        valDisplay = dim(`[${disabledOverride.value ?? "disabled"}]`);
      } else if (typeof rawVal === "boolean") {
        valDisplay = rawVal ? green("[enabled]") : dim("[disabled]");
      } else {
        valDisplay = yellow(`[${formatSettingValue(def.key, rawVal)}]`);
      }

      const desc = disabledOverride?.reason
        ? `${def.description} (${disabledOverride.reason})`
        : def.description;
      const paddedLabel = def.label.padEnd(26, " ");
      lines.push(`  ${bold(paddedLabel)} ${valDisplay.padEnd(12, " ")} ${dim(desc)}`);
    }

    lines.push("");
  }

  lines.push(dim("Use /settings-enhanced in TUI mode to toggle settings interactively."));
  return lines.join("\n");
}

/**
 * Formats a value for a specific setting key.
 */
export function formatSettingValue(key: EnhancedSettingKey, value: any): string {
  if (typeof value === "boolean") {
    return value ? "enabled" : "disabled";
  }
  if (key === "compaction.thresholdPercent") {
    if (value === "default") return "default";
    if (typeof value === "number") {
      return `${value}%`;
    }
  }
  if (isModelSetting(key) && value === MODEL_SETTING_SESSION_VALUE) {
    return "same as session model";
  }
  if (isThinkingSetting(key) && value === SESSION_THINKING_VALUE) {
    return "same as session thinking";
  }
  if (isOrderSetting(key) && Array.isArray(value)) {
    return value.join(" > ");
  }
  return String(value);
}
