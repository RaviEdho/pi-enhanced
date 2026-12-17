import { SESSION_THINKING_VALUE, THINKING_LEVELS, type SessionThinkingSetting } from "../thinking-levels.js";
import { DEFAULT_FETCH_PROVIDER_ORDER, type FetchProviderId } from "../../tools/web/fetch/types.js";
import {
  DEFAULT_SEARCH_PROVIDER_ORDER,
  resolveProviderOrder,
  type SearchProviderId,
} from "../../tools/web/types.js";

export type SubagentExecutionMode = "background" | "sync";
export type ContextUsageFormat = "pi" | "pi-enhanced" | "off";
export type QuotaBarMode = "remaining" | "used";
export const ANTIGRAVITY_TOOL_PERMISSIONS = ["request-review", "always-proceed", "strict"] as const;
export type AntigravityToolPermission = (typeof ANTIGRAVITY_TOOL_PERMISSIONS)[number];

/**
 * Parse an Antigravity tool permission value from config or CLI input.
 * Accepts the canonical agy presets (`request-review`, `always-proceed`, `strict`)
 * and normalizes the common `always-proceeds` spelling to `always-proceed`.
 */
export function parseAntigravityToolPermission(raw: unknown): AntigravityToolPermission | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "always-proceeds") return "always-proceed";
  return (ANTIGRAVITY_TOOL_PERMISSIONS as readonly string[]).includes(normalized)
    ? (normalized as AntigravityToolPermission)
    : undefined;
}
/**
 * Stored compaction threshold. `"default"` means Pi's native compaction
 * limit (its `compaction.reserveTokens` settings, or Pi's built-in
 * 16384-token reserve) is authoritative: pi-enhanced writes no native
 * override and registers no in-session guard for the threshold.
 */
export type CompactionThreshold = number | "default";

export const MODEL_SETTING_SESSION_VALUE = "session";
export const MODEL_SETTING_SESSION_LABEL = "Use session model";

export function isModelSetting(key: EnhancedSettingKey): key is "git.commitModel" | "session.titleModel" | "subagent.model" {
  return key === "git.commitModel" || key === "session.titleModel" || key === "subagent.model";
}

export const THINKING_SETTING_MODEL_KEYS = {
  "subagent.thinkingLevel": "subagent.model",
  "git.thinkingLevel": "git.commitModel",
} as const;

export function isThinkingSetting(key: EnhancedSettingKey): key is keyof typeof THINKING_SETTING_MODEL_KEYS {
  return Object.hasOwn(THINKING_SETTING_MODEL_KEYS, key);
}

export interface EnhancedSettings {
  /** Transparently intercept shell grep/find/rg commands via the Scout engine. */
  "scout.interceptShell": boolean;
  /** Apply Git's ignore rules in workspace searches (fixed exclusions still apply). */
  "scout.respectGitIgnore": boolean;
  /** Index hidden directories except fixed exclusions such as .git. */
  "scout.includeHidden": boolean;
  /** Multi-provider web search and content fetch tools (web_search, web_fetch). */
  "web.enabled": boolean;
  /** Fallback order of web_search providers; must contain valid search provider ids. */
  "web.searchOrder": SearchProviderId[];
  /** Fallback order of web_fetch providers; must contain valid fetch provider ids. */
  "web.fetchOrder": FetchProviderId[];
  /** Enable autonomous isolated subagent execution (subagent, /subagent, /jobs). */
  "subagent.enabled": boolean;
  /** Default execution mode for /subagent tasks (background or sync). */
  "subagent.defaultMode": SubagentExecutionMode;
  /** Default turn limit for new subagents (0 disables the limit). */
  "subagent.maxTurns": number;
  /** Default timeout in milliseconds for new subagents (0 disables the limit). */
  "subagent.timeoutMs": number;
  /** Model used by new subagents, or "session" for the active Pi model. */
  "subagent.model": string;
  /** Thinking effort used by new subagents, or "session" to inherit it. */
  "subagent.thinkingLevel": SessionThinkingSetting;
  /** Allow LLM to ask user clarification questions and 3 choices interactively. */
  "feedback.askUser": boolean;
  /** Enable token output compressor for noisy bash/powershell outputs. */
  "compressor.enabled": boolean;
  /** Inject Scout/Compressor-aware agent-first coding rules to cut tool calls and output tokens. */
  "prompt.nonhuman": boolean;
  /** Model used by the autonomous Git commit assistant, or "session" for the active Pi model. */
  "git.commitModel": string;
  /** Thinking effort for commit and summary, or "session" to inherit it. */
  "git.thinkingLevel": SessionThinkingSetting;
  /** Auto-compaction threshold as a percent of the model's max context (30–95, 5% steps), or "default" for Pi's native limit. */
  "compaction.thresholdPercent": CompactionThreshold;
  /** Default Antigravity (agy) tool permission preset when running through Pi. */
  "antigravity.toolPermission": AntigravityToolPermission;

  /** Display live quota consumption and time progress bars in status footer. */
  "usage.showFooter": boolean;
  /** Direction of quota progress bars and percentages in /usage and the footer (remaining 100% -> 0%, or used 0% -> 100%). */
  "usage.quotaBarMode": QuotaBarMode;
  /** Format of context window usage in status footer (default, alternate, or off). */
  "usage.contextFormat": ContextUsageFormat;
  /** Append turn summary telemetry (duration, tokens, speed) after settled turns. */
  "timer.showSummary": boolean;
  /** Display live duration, token count, TTFT, and decoding speed in the working spinner. */
  "timer.showWorkingTelemetry": boolean;
  /** Enable literal dot "." prompt continuation shortcut. */
  "continue.dotShortcut": boolean;
  /** Generate a session title once from its first user message. */
  "session.autoTitle": boolean;
  /** Model used to generate session titles, or "session" for the active Pi model. */
  "session.titleModel": string;
  /** Automatically failover to next eligible account on HTTP 429 rate limit. */
  "balancer.failoverOn429": boolean;
  /** Balance account selection using weekly reset pace and perishable credits. */
  "balancer.paceBalancing": boolean;
}

export type EnhancedSettingKey = keyof EnhancedSettings;

const NUMERIC_SETTING_MAX = {
  "subagent.maxTurns": Number.MAX_SAFE_INTEGER,
  "subagent.timeoutMs": 2_147_483_647, // Node's largest supported setTimeout delay
} as const;

type NumericSettingKey = keyof typeof NUMERIC_SETTING_MAX;

export function isNumericSetting(key: EnhancedSettingKey): key is NumericSettingKey {
  return Object.hasOwn(NUMERIC_SETTING_MAX, key);
}

export function parseNumericSetting(key: NumericSettingKey, raw: unknown): number | undefined {
  const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= NUMERIC_SETTING_MAX[key]) {
    return value;
  }
  return undefined;
}

export function numericSettingHint(key: NumericSettingKey): string {
  return `Enter a whole number from 0 to ${NUMERIC_SETTING_MAX[key]} (0 means no limit).`;
}

/** Auto-compaction threshold bounds in percent of max context length. */
export const COMPACTION_THRESHOLD_MIN_PERCENT = 30;
export const COMPACTION_THRESHOLD_MAX_PERCENT = 95;
/** Sentinel selecting Pi's native compaction limit instead of a percent. */
export const COMPACTION_THRESHOLD_DEFAULT_VALUE = "default" as const;
/**
 * Default threshold. Pi's native reserve (16384 tokens) fires at ≈91.8% on a
 * 200k window; 90% is the nearest 5% step, so new installs match Pi exactly
 * without a settings.json probe at definitions time.
 */
export const COMPACTION_THRESHOLD_DEFAULT_PERCENT = 90;

/** Keys whose value is an ordered array of web provider ids. */
export const ORDER_SETTING_IDS = {
  "web.searchOrder": [...DEFAULT_SEARCH_PROVIDER_ORDER] as readonly string[],
  "web.fetchOrder": [...DEFAULT_FETCH_PROVIDER_ORDER] as readonly string[],
} as const;

export type OrderSettingKey = keyof typeof ORDER_SETTING_IDS;

export function isOrderSetting(key: EnhancedSettingKey): key is OrderSettingKey {
  return Object.hasOwn(ORDER_SETTING_IDS, key);
}

/**
 * Parse an order setting from an array (file), a comma-separated string
 * (CLI), or a " > "-joined display string (settings editor). Unknown ids
 * are dropped and duplicates collapsed; returns undefined when nothing
 * valid remains.
 */
export function parseOrderSetting(key: OrderSettingKey, raw: unknown): string[] | undefined {
  const valid = ORDER_SETTING_IDS[key];
  const parts = Array.isArray(raw)
    ? raw.flatMap((entry) => (typeof entry === "string" ? entry.split(/[,>]/) : []))
    : typeof raw === "string"
      ? raw.split(/[,>]/)
      : [];
  const seen = new Set<string>();
  const order: string[] = [];
  for (const part of parts) {
    const id = part.trim().toLowerCase();
    if (valid.includes(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  return order.length ? order : undefined;
}

/**
 * Fully normalized order for an order setting: the saved permutation with
 * any missing known providers appended in default order.
 */
export function resolveOrderSetting(key: OrderSettingKey, saved: readonly string[]): string[] {
  const all = ORDER_SETTING_IDS[key];
  return resolveProviderOrder(saved, all, all);
}

export interface SettingDefinition<K extends EnhancedSettingKey = EnhancedSettingKey> {
  key: K;
  label: string;
  category: "Agent Tools" | "UX & Telemetry" | "Multi-Account";
  description: string;
  defaultValue: EnhancedSettings[K];
  options: string[];
}

export const SETTING_DEFINITIONS: { [K in EnhancedSettingKey]: SettingDefinition<K> } = {
  // ── Agent Tools ──
  "scout.interceptShell": {
    key: "scout.interceptShell",
    label: "Scout Shell Interceptor",
    category: "Agent Tools",
    description: "Intercept shell grep/find/rg commands and execute them via the fast in-memory Scout engine",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "scout.respectGitIgnore": {
    key: "scout.respectGitIgnore",
    label: "Scout Git Ignore Rules",
    category: "Agent Tools",
    description: "Honor .gitignore, Git exclude files and tracked exceptions in workspace searches",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "scout.includeHidden": {
    key: "scout.includeHidden",
    label: "Scout Hidden Directories",
    category: "Agent Tools",
    description: "Include hidden workspace directories; fixed exclusions and Git ignore rules still apply",
    defaultValue: false,
    options: ["enabled", "disabled"],
  },
  "web.enabled": {
    key: "web.enabled",
    label: "Web Access Tools",
    category: "Agent Tools",
    description: "Multi-provider web search & extraction (web_search, web_fetch). Toggling mid-session can invalidate the prompt cache",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "web.searchOrder": {
    key: "web.searchOrder",
    label: "Web Search Fallback Order",
    category: "Agent Tools",
    description: "Providers tried in order when web_search is called without an explicit provider (only configured providers are used)",
    defaultValue: [...DEFAULT_SEARCH_PROVIDER_ORDER],
    options: [],
  },
  "web.fetchOrder": {
    key: "web.fetchOrder",
    label: "Web Fetch Fallback Order",
    category: "Agent Tools",
    description: "Providers tried in order when web_fetch is called without an explicit provider (only configured providers are used)",
    defaultValue: [...DEFAULT_FETCH_PROVIDER_ORDER],
    options: [],
  },
  "subagent.enabled": {
    key: "subagent.enabled",
    label: "Subagent Tools",
    category: "Agent Tools",
    description: "Autonomous isolated subagent execution (subagent, /subagent, /jobs). Toggling mid-session can invalidate the prompt cache",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "subagent.defaultMode": {
    key: "subagent.defaultMode",
    label: "Subagent Default Mode",
    category: "Agent Tools",
    description: "Default execution mode for isolated subagents (non-blocking background vs blocking sync)",
    defaultValue: "background",
    options: ["background", "sync"],
  },
  "subagent.maxTurns": {
    key: "subagent.maxTurns",
    label: "Subagent Max Turns",
    category: "Agent Tools",
    description: "Default model-turn limit for new subagents (0 means no limit)",
    defaultValue: 25,
    options: [],
  },
  "subagent.timeoutMs": {
    key: "subagent.timeoutMs",
    label: "Subagent Timeout (ms)",
    category: "Agent Tools",
    description: "Default execution timeout in milliseconds for new subagents (0 means no limit)",
    defaultValue: 300_000,
    options: [],
  },
  "subagent.model": {
    key: "subagent.model",
    label: "Subagent Model",
    category: "Agent Tools",
    description: "Model for the subagent tool and /subagent; choose Use session model to follow the active Pi model",
    defaultValue: MODEL_SETTING_SESSION_VALUE,
    options: [MODEL_SETTING_SESSION_VALUE],
  },
  "subagent.thinkingLevel": {
    key: "subagent.thinkingLevel",
    label: "Subagent Thinking",
    category: "Agent Tools",
    description: "Thinking level for the subagent tool and /subagent. The saved level is adjusted to what the model supports",
    defaultValue: SESSION_THINKING_VALUE,
    options: [SESSION_THINKING_VALUE, ...THINKING_LEVELS],
  },
  "feedback.askUser": {
    key: "feedback.askUser",
    label: "Ask User Tools",
    category: "Agent Tools",
    description: "Allow LLM to prompt user for feedback and 3 choices. Toggling mid-session can invalidate the prompt cache",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "compressor.enabled": {
    key: "compressor.enabled",
    label: "Output Compressor",
    category: "Agent Tools",
    description: "Compress noisy bash/powershell outputs (tests, git, linters) before model context",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "prompt.nonhuman": {
    key: "prompt.nonhuman",
    label: "Nonhuman Coding Mode",
    category: "Agent Tools",
    description: "Inject Scout/Compressor-aware agent-first coding rules to cut tool calls and output tokens. Toggling mid-session can invalidate the prompt cache",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "git.commitModel": {
    key: "git.commitModel",
    label: "Git Agent Model",
    category: "Agent Tools",
    description: "Model for /commit, /git commit, and /git summary; choose Use session model to follow the active Pi model",
    defaultValue: MODEL_SETTING_SESSION_VALUE,
    options: [MODEL_SETTING_SESSION_VALUE],
  },

  "git.thinkingLevel": {
    key: "git.thinkingLevel",
    label: "Git Agent Thinking",
    category: "Agent Tools",
    description: "Thinking level for /commit, /git commit, and /git summary. The saved level is adjusted to what the model supports",
    defaultValue: SESSION_THINKING_VALUE,
    options: [SESSION_THINKING_VALUE, ...THINKING_LEVELS],
  },
  "compaction.thresholdPercent": {
    key: "compaction.thresholdPercent",
    label: "Compaction Threshold",
    category: "Agent Tools",
    description: "Auto-compact when context reaches this percent of the model's max length (Left/Right/Enter step by 5% between 30% and 95%, or choose default for Pi's native limit). Takes effect this session and is written to Pi's settings.json for the next session",
    defaultValue: COMPACTION_THRESHOLD_DEFAULT_PERCENT,
    options: [],
  },
  "antigravity.toolPermission": {
    key: "antigravity.toolPermission",
    label: "Antigravity Tool Permission",
    category: "Agent Tools",
    description: "Default Antigravity (agy) tool permission preset when running through Pi: request-review (ask before writes/commands/web/MCP), always-proceed (run without asking), or strict (ask before every tool, including reads)",
    defaultValue: "request-review",
    options: [...ANTIGRAVITY_TOOL_PERMISSIONS],
  },

  // ── UX & Telemetry ──
  "usage.showFooter": {
    key: "usage.showFooter",
    label: "Quota Status Footer",
    category: "UX & Telemetry",
    description: "Show live multi-account quota bars and elapsed time progress in the status footer",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "usage.quotaBarMode": {
    key: "usage.quotaBarMode",
    label: "Quota Progress Bar",
    category: "UX & Telemetry",
    description: "Direction of quota bars and percentages in /usage and the status footer: remaining (100% → 0%) or used (0% → 100%)",
    defaultValue: "remaining",
    options: ["remaining", "used"],
  },
  "usage.contextFormat": {
    key: "usage.contextFormat",
    label: "Footer Context Usage",
    category: "UX & Telemetry",
    description: "Format of context usage in status footer: pi-enhanced (45k/200k), pi (23.5%/200k), or off",
    defaultValue: "pi-enhanced",
    options: ["pi-enhanced", "pi", "off"],
  },
  "timer.showSummary": {
    key: "timer.showSummary",
    label: "Turn Summary Telemetry",
    category: "UX & Telemetry",
    description: "Append compact duration, token count, and speed telemetry in transcript after settled turns",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "timer.showWorkingTelemetry": {
    key: "timer.showWorkingTelemetry",
    label: "Live Working Telemetry",
    category: "UX & Telemetry",
    description: "Display live duration, token count, TTFT, and decoding speed in the working spinner",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "continue.dotShortcut": {
    key: "continue.dotShortcut",
    label: "Continue Shortcut (.)",
    category: "UX & Telemetry",
    description: "Trigger seamless continuation without prompt bubbles by sending a literal dot '.'",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "session.autoTitle": {
    key: "session.autoTitle",
    label: "Automatic Session Titles",
    category: "UX & Telemetry",
    description: "Generate a short, action-oriented title from the first user message using the configured model (extra model call)",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "session.titleModel": {
    key: "session.titleModel",
    label: "Title Generation Model",
    category: "UX & Telemetry",
    description: "Model for automatic session titles; choose Use session model to follow the active Pi model",
    defaultValue: MODEL_SETTING_SESSION_VALUE,
    options: [MODEL_SETTING_SESSION_VALUE],
  },

  // ── Multi-Account ──
  "balancer.failoverOn429": {
    key: "balancer.failoverOn429",
    label: "429 Account Failover",
    category: "Multi-Account",
    description: "Automatically switch to another eligible account on HTTP 429 rate limit or quota exhaustion",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
  "balancer.paceBalancing": {
    key: "balancer.paceBalancing",
    label: "Weekly Pace Balancing",
    category: "Multi-Account",
    description: "Balance requests across accounts based on weekly quota reset pace and perishable credits",
    defaultValue: true,
    options: ["enabled", "disabled"],
  },
};

export const DEFAULT_ENHANCED_SETTINGS: EnhancedSettings = {
  "scout.interceptShell": SETTING_DEFINITIONS["scout.interceptShell"].defaultValue,
  "scout.respectGitIgnore": SETTING_DEFINITIONS["scout.respectGitIgnore"].defaultValue,
  "scout.includeHidden": SETTING_DEFINITIONS["scout.includeHidden"].defaultValue,
  "web.enabled": SETTING_DEFINITIONS["web.enabled"].defaultValue,
  "web.searchOrder": [...DEFAULT_SEARCH_PROVIDER_ORDER],
  "web.fetchOrder": [...DEFAULT_FETCH_PROVIDER_ORDER],
  "subagent.enabled": SETTING_DEFINITIONS["subagent.enabled"].defaultValue,
  "subagent.defaultMode": SETTING_DEFINITIONS["subagent.defaultMode"].defaultValue,
  "subagent.maxTurns": SETTING_DEFINITIONS["subagent.maxTurns"].defaultValue,
  "subagent.timeoutMs": SETTING_DEFINITIONS["subagent.timeoutMs"].defaultValue,
  "subagent.model": SETTING_DEFINITIONS["subagent.model"].defaultValue,
  "subagent.thinkingLevel": SETTING_DEFINITIONS["subagent.thinkingLevel"].defaultValue,
  "feedback.askUser": SETTING_DEFINITIONS["feedback.askUser"].defaultValue,
  "compressor.enabled": SETTING_DEFINITIONS["compressor.enabled"].defaultValue,
  "prompt.nonhuman": SETTING_DEFINITIONS["prompt.nonhuman"].defaultValue,
  "git.commitModel": SETTING_DEFINITIONS["git.commitModel"].defaultValue,
  "git.thinkingLevel": SETTING_DEFINITIONS["git.thinkingLevel"].defaultValue,
  "compaction.thresholdPercent": SETTING_DEFINITIONS["compaction.thresholdPercent"].defaultValue,
  "antigravity.toolPermission": SETTING_DEFINITIONS["antigravity.toolPermission"].defaultValue,
  "usage.showFooter": SETTING_DEFINITIONS["usage.showFooter"].defaultValue,
  "usage.quotaBarMode": SETTING_DEFINITIONS["usage.quotaBarMode"].defaultValue,
  "usage.contextFormat": SETTING_DEFINITIONS["usage.contextFormat"].defaultValue,
  "timer.showSummary": SETTING_DEFINITIONS["timer.showSummary"].defaultValue,
  "timer.showWorkingTelemetry": SETTING_DEFINITIONS["timer.showWorkingTelemetry"].defaultValue,
  "continue.dotShortcut": SETTING_DEFINITIONS["continue.dotShortcut"].defaultValue,
  "session.autoTitle": SETTING_DEFINITIONS["session.autoTitle"].defaultValue,
  "session.titleModel": SETTING_DEFINITIONS["session.titleModel"].defaultValue,
  "balancer.failoverOn429": SETTING_DEFINITIONS["balancer.failoverOn429"].defaultValue,
  "balancer.paceBalancing": SETTING_DEFINITIONS["balancer.paceBalancing"].defaultValue,
};
