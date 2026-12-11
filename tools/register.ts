import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGitCommands } from "./git/index.js";
import { registerOutputCompressor } from "./compressor/index.js";
import { isScoutToolActive, registerScoutCommands, registerScoutTools } from "./scout/register.js";
import { registerSearchInterceptor } from "./scout/interceptor.js";
import { registerWebSearch } from "./web/index.js";
import { registerSubagent } from "./subagent/index.js";
import { registerFeedbackTools } from "./feedback/index.js";
import { registerAntigravity } from "./antigravity/index.js";

/** Register capabilities without importing the public re-export surface. */
export function registerTools(pi: ExtensionAPI): void {
  registerGitCommands(pi);
  // Invariants:
  // 1. registerUX (Plan Mode) must run before registerTools (see root index.ts)
  //    so Plan validates the original command before Scout mutates it to `:`.
  // 2. registerSearchInterceptor must run before registerOutputCompressor so Scout
  //    replaces intercepted search results and marks `details.scoutIntercepted` before
  //    the compressor inspects `tool_result`.
  registerScoutTools(pi);
  registerSearchInterceptor(pi, {
    isToolAvailable: isScoutToolActive,
    disposeOnShutdown: true,
  });
  registerScoutCommands(pi);
  registerOutputCompressor(pi);
  registerWebSearch(pi);
  registerSubagent(pi);
  registerFeedbackTools(pi);
  registerAntigravity(pi);
}
