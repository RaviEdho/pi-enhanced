import type {
  AgentEndEvent,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { isAgyModel } from "../../tools/antigravity/catalog.ts";
import { isPipeArmed, rejectIfPipeBusy } from "../../tools/antigravity/pipe-state.ts";
import { PlanModeEditor } from "./editor.ts";
import {
  extractLastAssistantText,
  handlePlanApprovalGate,
  hasPlanArtifact,
} from "./gate.ts";
import { PlanModeManager } from "./manager.ts";

export { PlanModeEditor, PlanModeManager, extractLastAssistantText, handlePlanApprovalGate, hasPlanArtifact };
export { PLAN_MODE_DIRECTIVE, IMPLEMENT_MODE_DIRECTIVE } from "./prompt.ts";
export { isSafeBashCommand } from "./safe-bash.ts";
export type { PlanModeState } from "./types.ts";

/**
 * Registers Plan Mode and Implement Mode subsystems:
 * - /plan [prompt]: enter or toggle read-only planning mode
 * - /implement [prompt]: return to implement mode (full write access)
 * - Ctrl+Alt+P and Alt+M shortcuts to toggle mode instantly
 * - Safe read-only sandbox enforcing byte-stable tool schemas for 100% prompt cache hits
 * - Status footer indicator (■ plan / ▶ implement)
 */
export function registerPlanMode(pi: ExtensionAPI): void {
  const manager = PlanModeManager.getInstance();
  manager.init(pi);
  let editor: PlanModeEditor | undefined;
  pi.on("session_shutdown", () => {
    editor?.dispose();
    editor = undefined;
  });

  // Register --plan CLI flag
  pi.registerFlag("plan", {
    description: "Start session in plan mode (read-only exploration)",
    type: "boolean",
    default: false,
  });

  const isPipeBusy = (ctx: ExtensionContext): boolean =>
    (isPipeArmed() || isAgyModel(ctx.model)) && rejectIfPipeBusy(ctx);

  // /plan command
  pi.registerCommand("plan", {
    description: "Toggle plan mode (read-only exploration) or submit a planning prompt",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const prompt = args?.trim();
      if (prompt) {
        if (isPipeBusy(ctx)) return;
        manager.enable(ctx, true);
        await pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
      } else {
        manager.toggle(ctx);
      }
    },
  });

  // /implement command
  pi.registerCommand("implement", {
    description: "Switch to implement mode (restore write access) or begin execution",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const prompt = args?.trim();
      if (prompt && isPipeBusy(ctx)) return;
      manager.disable(ctx, true);
      if (prompt) {
        await pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
      }
    },
  });

  // Shortcut toggles: Ctrl+Alt+P and Alt+M
  pi.registerShortcut(Key.ctrlAlt("p"), {
    description: "Toggle plan / implement mode",
    handler: async (ctx: ExtensionContext) => {
      manager.toggle(ctx);
    },
  });

  pi.registerShortcut(Key.alt("m"), {
    description: "Toggle plan / implement mode",
    handler: async (ctx: ExtensionContext) => {
      manager.toggle(ctx);
    },
  });

  // Intercept tool calls to sandbox writes in plan mode
  pi.on("tool_call", async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
    return manager.checkToolCall(event.toolName, event.input as Record<string, unknown>);
  });

  // Inject the active mode directive before a run. Leaving Plan Mode emits a
  // one-shot Implement Mode directive to supersede the old read-only rules.
  pi.on(
    "before_agent_start",
    async (_event: BeforeAgentStartEvent): Promise<BeforeAgentStartEventResult | undefined> => {
      const directive = manager.consumeDirective();
      if (!directive) return undefined;

      return {
        message: {
          ...directive,
          display: false,
        },
      };
    }
  );

  // Present human-in-the-loop approval gate when a plan is drafted
  pi.on("agent_end", async (event: AgentEndEvent, ctx: ExtensionContext) => {
    await handlePlanApprovalGate(event, ctx, pi);
  });

  // Session lifecycle: install custom editor and restore state
  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    if (ctx.hasUI && typeof ctx.ui.setEditorComponent === "function") {
      ctx.ui.setEditorComponent(
        (tui, theme, keybindings) => {
          editor?.dispose();
          editor = new PlanModeEditor(tui, theme, keybindings, ctx);
          return editor;
        }
      );
    }

    if (pi.getFlag("plan") === true) {
      manager.enable(ctx, false);
    } else {
      const entries =
        ctx.sessionManager?.getBranch?.() || ctx.sessionManager?.getEntries?.() || [];
      manager.restoreFromSession(entries, ctx);
    }
    manager.updateStatus(ctx);
  });
}
