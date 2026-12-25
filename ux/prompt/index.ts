import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { EnhancedSettingsStore } from "../settings/store.ts";

export type { NonhumanPromptOptions, NonhumanSurface } from "./nonhuman.ts";

const nonhumanModule = createLazyLoader(() => import("./nonhuman.ts"));

/**
 * Registers always-on Scout/Compressor runtime tool guidelines and the
 * toggleable agent-first coding prompt (`prompt.nonhuman`) in Pi's structured
 * system prompt sections without modifying Pi's base prompt.
 */
export function registerNonhumanPrompt(pi: ExtensionAPI): void {
  const settingsStore = EnhancedSettingsStore.getInstance();

  pi.on("before_agent_start", async (event: BeforeAgentStartEvent) => {
    if (!event.systemPromptOptions) {
      return;
    }

    const settings = settingsStore.getAll();
    const scoutInterceptShell = settings["scout.interceptShell"];
    const compressorEnabled =
      settings["compressor.enabled"] &&
      process.env.PI_COMPRESSOR_DISABLED !== "1" &&
      process.env.PI_FILTER_DISABLED !== "1";

    const { buildNonhumanPrompt, buildRuntimeMechanicsGuidelines } = await nonhumanModule.load();
    const runtimeGuidelines = buildRuntimeMechanicsGuidelines({
      scoutInterceptShell,
      compressorEnabled,
      surface: "main",
    });
    if (runtimeGuidelines.length > 0) {
      const guidelines = (event.systemPromptOptions.promptGuidelines ??= []);
      guidelines.push(...runtimeGuidelines);
    }

    if (!settings["prompt.nonhuman"]) {
      return;
    }

    if (!event.systemPromptOptions.sections) {
      event.systemPromptOptions.sections = {};
    }

    event.systemPromptOptions.sections.nonhuman = buildNonhumanPrompt({
      scoutInterceptShell,
      compressorEnabled,
      surface: "main",
      includeRuntimeMechanics: false,
    });
  });
}
