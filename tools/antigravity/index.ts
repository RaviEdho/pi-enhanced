/**
 * Antigravity subsystem registration.
 *
 * Provides two modes:
 *  - the `antigravity_task` tool: one-shot delegation from a normal Pi session
 *  - pipe mode: selecting an Antigravity model makes Pi a thin UI over the
 *    Antigravity agent loop (see pipe.ts)
 *
 * Registered unconditionally (unlike settings-gated tools) so existing prompt
 * caches are never invalidated by a later toggle. Both modes are inert — and
 * say so — when the `agy` CLI is missing or not signed in.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerModelCatalog, loadCachedModels, refreshModels, AGY_PROVIDER_ID } from "./catalog.js";
import { detectAgy } from "./detect.js";
import { registerPipeRenderer } from "./entry-renderer.js";
import { isPipeArmed, registerPipeMode } from "./pipe.js";
import { createAntigravityTaskToolDefinition } from "./tools.js";
import type { AgyModelEntry } from "./catalog.js";

export const ANTIGRAVITY_TOOL_NAME = "antigravity_task";

function formatDetectionReport(
  detection: Awaited<ReturnType<typeof detectAgy>>,
  models: AgyModelEntry[]
): string[] {
  const lines: string[] = [];
  lines.push(`CLI: ${detection.command}${detection.version ? ` (${detection.version})` : ""}`);
  lines.push(`ACP: ${detection.supportsAcp ? "available" : "unavailable (headless fallback)"}`);
  if (detection.policy) {
    lines.push(
      `Policy: toolPermission=${detection.policy.toolPermission ?? "(default)"}, ` +
        `agentMode=${detection.policy.agentMode ?? "(default)"}, ` +
        `allowNonWorkspaceAccess=${detection.policy.allowNonWorkspaceAccess ?? false}`
    );
  } else {
    lines.push("Policy: ~/.gemini/antigravity-cli/settings.json not found (agy defaults apply)");
  }
  lines.push(`Models: ${models.length > 0 ? `${models.length} selectable via /model` : "none discovered"}`);
  lines.push(`Pipe mode: ${isPipeArmed() ? "armed (Antigravity models selected)" : "off"}`);
  if (detection.problems.length > 0) {
    lines.push("");
    lines.push("Problems:");
    for (const problem of detection.problems) lines.push(`  ${problem}`);
  }
  if (detection.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of detection.warnings) lines.push(`  ${warning}`);
  }
  return lines;
}

export function registerAntigravity(pi: ExtensionAPI): void {
  pi.registerTool(createAntigravityTaskToolDefinition());
  registerPipeRenderer(pi);
  registerPipeMode(pi);

  let registered: AgyModelEntry[] = [];

  // Register cached models immediately so /model is populated at startup.
  // Discovery refreshes in the background and never blocks.
  try {
    registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
  } catch {
    // A catalog failure must not break extension loading.
  }

  pi.registerCommand("antigravity", {
    description: "Antigravity status; `refresh` re-discovers models (alias: /agy)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (args.trim() === "refresh") {
        const models = await refreshModels(ctx.cwd);
        registered = registerModelCatalog(pi, models, registered);
        const message =
          models.length > 0
            ? `Antigravity: ${models.length} models refreshed. Pick one in /model to route chat through Antigravity.`
            : "Antigravity: no models discovered. Is the `agy` CLI installed and signed in?";
        if (ctx.hasUI) ctx.ui.notify(message, models.length > 0 ? "info" : "warning");
        else console.log(message);
        return;
      }

      const detection = await detectAgy();
      const report = formatDetectionReport(detection, loadCachedModels() ?? []);
      if (detection.ok) {
        report.push("");
        report.push(
          `Select an ${AGY_PROVIDER_ID}/* model in /model to chat through Antigravity, ` +
            "or call the 'antigravity_task' tool to delegate a one-off task."
        );
      } else {
        report.push("");
        report.push("Install the Antigravity CLI and run `agy` once to sign in.");
      }
      const text = report.join("\n");
      if (ctx.hasUI) {
        ctx.ui.notify(text, detection.ok ? "info" : "warning");
      } else {
        console.log(text);
      }
    },
  });
}
