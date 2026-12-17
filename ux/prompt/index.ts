import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EnhancedSettingsStore } from "../settings/store.js";
import { buildNonhumanPrompt } from "./nonhuman.js";

export { buildNonhumanPrompt, type NonhumanPromptOptions, type NonhumanSurface } from "./nonhuman.js";

/**
 * Registers the toggleable Scout/Compressor-aware agent-first coding prompt
 * (`prompt.nonhuman`) in Pi's structured system prompt sections.
 */
export function registerNonhumanPrompt(pi: ExtensionAPI): void {
  const settingsStore = EnhancedSettingsStore.getInstance();

  pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
    const settings = settingsStore.getAll();
    if (!settings["prompt.nonhuman"] || !event.systemPromptOptions) {
      return;
    }

    if (!event.systemPromptOptions.sections) {
      event.systemPromptOptions.sections = {};
    }

    event.systemPromptOptions.sections.nonhuman = buildNonhumanPrompt({
      scoutInterceptShell: settings["scout.interceptShell"],
      compressorEnabled: settings["compressor.enabled"],
      surface: "main",
    });
  });
}
