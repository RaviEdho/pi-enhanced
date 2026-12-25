import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGitCommands } from "./git/index.ts";
import { registerOutputCompressor } from "./compressor/index.ts";
import { registerScoutCommands } from "./scout/register.ts";
import { registerSearchInterceptor } from "./scout/interceptor.ts";
import { registerWebSearch } from "./web/index.ts";
import { registerSubagent } from "./subagent/register.ts";
import { registerFeedbackTools } from "./feedback/index.ts";
import { registerAntigravity } from "./antigravity/register.ts";

/** Register capabilities without importing the public re-export surface. */
export function registerTools(pi: ExtensionAPI): void {
  registerGitCommands(pi);
  // Invariants:
  // 1. registerUX (Plan Mode) must run before registerTools (see root index.ts)
  //    so Plan validates the original command before Scout mutates it to `:`.
  // 2. registerSearchInterceptor must run before registerOutputCompressor so Scout
  //    replaces intercepted search results and marks `details.scoutIntercepted` before
  //    the compressor inspects `tool_result`.
  registerSearchInterceptor(pi, {
    disposeOnShutdown: true,
  });
  registerScoutCommands(pi);
  registerOutputCompressor(pi);
  registerWebSearch(pi);
  registerSubagent(pi);
  registerFeedbackTools(pi);
  registerAntigravity(pi);
}
