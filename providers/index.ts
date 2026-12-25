import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCodexFilter } from "./codex/index.ts";
import { registerCommandCodeProvider } from "./commandcode/register.ts";
import { registerKenariProvider } from "./kenari/register.ts";
import { registerTokenHarborProvider } from "./tokenharbor/register.ts";
import { registerOpenKodoProvider } from "./openkodo/register.ts";
import { registerSailProvider } from "./sail/register.ts";
import { registerOllamaProvider } from "./ollama/index.ts";
import { registerOpenCodeGoProvider } from "./opencode-go/register.ts";

/**
 * Registers all custom inference providers and dynamic plan filters:
 * - Command Code (api.commandcode.ai)
 * - Kenari (kenari.id)
 * - Token Harbor (tokenharbor.ai)
 * - OpenKodo subscription (openkodo.dev)
 * - Sail Research (api.sailresearch.com)
 * - OpenAI Codex dynamic plan filter
 * - OpenCode Go native-provider account support
 */
export async function registerProviders(pi: ExtensionAPI): Promise<void> {
  await registerCommandCodeProvider(pi);
  await registerKenariProvider(pi);
  registerTokenHarborProvider(pi);
  registerOpenKodoProvider(pi);
  registerSailProvider(pi);
  registerOpenCodeGoProvider(pi);
  await registerOllamaProvider(pi);
  await registerCodexFilter(pi);
  // Pi refreshes providers in the background after initializing its TUI/RPC
  // interface. A second session_start refresh would supersede/duplicate it.
}

// Provider-only SDK entry point for the standalone Discord routing runtime.
export default registerProviders;

export {
  registerCodexFilter,
  registerCommandCodeProvider,
  registerKenariProvider,
  registerTokenHarborProvider,
  registerOpenKodoProvider,
  registerSailProvider,
  registerOllamaProvider,
};
