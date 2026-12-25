import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerContextCommand } from "./context/register.ts";
import { registerContinueShortcut } from "./continue/index.ts";
import { registerPlanMode } from "./plan/register.ts";
import { registerNonhumanPrompt } from "./prompt/index.ts";
import { registerSettingsEnhancedCommand } from "./settings/register.ts";
import { registerAutomaticSessionTitle } from "./session-title-register.ts";
import { registerCompactionThreshold } from "./threshold.ts";
import { registerWorkingTimer } from "./timer/register.ts";
import { registerUsageFooter } from "./usage/footer.ts";
import { registerUsageCommand } from "./usage/register.ts";

/** Startup entry point: avoid the public barrels that re-export command UIs. */
export function registerUX(pi: ExtensionAPI): void {
  registerWorkingTimer(pi);
  registerContinueShortcut(pi);
  registerAutomaticSessionTitle(pi);
  // Invariant: Plan Mode must register its tool_call guard before registerTools
  // (see root index.ts) so commands are checked before Scout mutates them.
  registerPlanMode(pi);
  registerNonhumanPrompt(pi);
  registerUsageCommand(pi);
  registerUsageFooter(pi);
  registerContextCommand(pi);
  registerSettingsEnhancedCommand(pi);
  registerCompactionThreshold(pi);
}
