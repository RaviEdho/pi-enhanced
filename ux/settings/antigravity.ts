import { isAgyModelRef } from "../../tools/antigravity/catalog.js";
import { AGY_USAGE_PROVIDER_ID } from "../usage/antigravity.js";
import { MODEL_SETTING_SESSION_VALUE, type EnhancedSettingKey } from "./types.js";

export interface ExternalDisabledSetting {
  /** Short lowercase reason used in CLI list/get/set output. */
  reason: string;
  /** Full description shown in the interactive /settings-enhanced modal. */
  description: string;
}

export interface ExternalDisabledContext {
  subagentModel?: string;
}

/**
 * Settings that have no effect while running on Google Antigravity pipe mode
 * (`google-antigravity/*`), because `agy` owns its own agent loop, built-in
 * tools, compaction, titles, and single-account auth.
 */
export const ANTIGRAVITY_DISABLED_SETTINGS: Partial<Record<EnhancedSettingKey, ExternalDisabledSetting>> = {
  "web.enabled": {
    reason: "disabled while running on Antigravity; agy uses its own built-in web tools",
    description: "Disabled while running on Antigravity: agy uses its own built-in web tools.",
  },
  "web.searchOrder": {
    reason: "disabled while running on Antigravity; agy uses its own built-in web search",
    description: "Disabled while running on Antigravity: agy uses its own built-in web search.",
  },
  "web.fetchOrder": {
    reason: "disabled while running on Antigravity; agy uses its own built-in web fetch",
    description: "Disabled while running on Antigravity: agy uses its own built-in web fetch.",
  },
  "feedback.askUser": {
    reason: "disabled while running on Antigravity; agy uses its own ask_question prompts",
    description: "Disabled while running on Antigravity: agy uses its own ask_question prompts over ACP.",
  },
  "compaction.thresholdPercent": {
    reason: "disabled while running on Antigravity; agy manages auto-compaction internally",
    description:
      "Disabled while running on Antigravity: agy manages auto-compaction internally (use /compact or /antigravity detach).",
  },
  "session.autoTitle": {
    reason: "disabled while running on Antigravity; pipe mode uses prompt and agy session titles",
    description:
      "Disabled while running on Antigravity: pipe mode derives titles from your prompt and agy session updates.",
  },
  "session.titleModel": {
    reason: "disabled while running on Antigravity; automatic Pi title generation is inactive in pipe mode",
    description:
      "Disabled while running on Antigravity: automatic Pi title generation is inactive in pipe mode.",
  },
  "balancer.failoverOn429": {
    reason: "disabled while running on Antigravity; agy does not use Pi multi-account failover",
    description:
      "Disabled while running on Antigravity: agy runs on a single account without Pi multi-account failover.",
  },
  "balancer.paceBalancing": {
    reason: "disabled while running on Antigravity; agy does not use Pi multi-account balancing",
    description:
      "Disabled while running on Antigravity: agy runs on a single account without Pi multi-account balancing.",
  },
};

export const ANTIGRAVITY_SUBAGENT_MAX_TURNS_DISABLED: ExternalDisabledSetting = {
  reason: "disabled for Antigravity subagents; agy manages its own turn limits",
  description:
    "Disabled for Antigravity subagents: agy manages its own turn limits (choose a non-Antigravity Subagent Model to configure).",
};

export function isAntigravityProvider(provider: string | undefined): boolean {
  return provider === AGY_USAGE_PROVIDER_ID;
}

/** Whether the effective `/subagent` model resolves to Antigravity. */
export function isEffectiveSubagentAntigravity(
  sessionProvider: string | undefined,
  subagentModel: string
): boolean {
  if (subagentModel === MODEL_SETTING_SESSION_VALUE) {
    return isAntigravityProvider(sessionProvider);
  }
  return isAgyModelRef(subagentModel);
}

/** Only `subagent.model` can delegate to Antigravity; Git and title agents require Pi models. */
export function supportsAntigravityModelSetting(
  key: "git.commitModel" | "session.titleModel" | "subagent.model"
): boolean {
  return key === "subagent.model";
}

export function getExternalDisabledSettings(
  provider: string | undefined,
  context?: ExternalDisabledContext
): Partial<Record<EnhancedSettingKey, ExternalDisabledSetting>> {
  const disabled: Partial<Record<EnhancedSettingKey, ExternalDisabledSetting>> = isAntigravityProvider(provider)
    ? { ...ANTIGRAVITY_DISABLED_SETTINGS }
    : {};
  if (
    context?.subagentModel !== undefined &&
    isEffectiveSubagentAntigravity(provider, context.subagentModel)
  ) {
    disabled["subagent.maxTurns"] = ANTIGRAVITY_SUBAGENT_MAX_TURNS_DISABLED;
  }
  return disabled;
}

export function getExternalDisabledSetting(
  provider: string | undefined,
  key: EnhancedSettingKey,
  context?: ExternalDisabledContext
): ExternalDisabledSetting | undefined {
  return getExternalDisabledSettings(provider, context)[key];
}

export function getExternalDisabledKeyOverrides(
  provider: string | undefined,
  context?: ExternalDisabledContext
): Partial<Record<EnhancedSettingKey, { value: string; reason: string }>> | undefined {
  const disabled = getExternalDisabledSettings(provider, context);
  const entries = Object.entries(disabled) as Array<[EnhancedSettingKey, ExternalDisabledSetting]>;
  if (entries.length === 0) return undefined;
  const overrides: Partial<Record<EnhancedSettingKey, { value: string; reason: string }>> = {};
  for (const [key, entry] of entries) {
    overrides[key] = { value: "disabled", reason: entry.reason };
  }
  return overrides;
}
