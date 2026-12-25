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
import { createLazyLoader } from "../../lazy-load.ts";
import { isAgyModel } from "../../tools/antigravity/catalog.ts";
import { isPipeArmed, rejectIfPipeBusy } from "../../tools/antigravity/pipe-state.ts";
import { PlanModeEditor } from "./editor.ts";
import { PlanModeManager } from "./manager.ts";

const planGateModule = createLazyLoader(() => import("./gate.ts"));

/**
 * Registers Plan Mode and Implement Mode subsystems without eagerly importing
 * the approval gate, bash-safety parser, or prompt directive modules.
 */
export function registerPlanMode(pi: ExtensionAPI): void {
  const manager = PlanModeManager.getInstance();
  manager.init(pi);
  let editor: PlanModeEditor | undefined;
  pi.on("session_shutdown", () => {
    editor?.dispose();
    editor = undefined;
  });

  pi.registerFlag("plan", {
    description: "Start session in plan mode (read-only exploration)",
    type: "boolean",
    default: false,
  });

  const isPipeBusy = (ctx: ExtensionContext): boolean =>
    (isPipeArmed() || isAgyModel(ctx.model)) && rejectIfPipeBusy(ctx);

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

  pi.on("tool_call", async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
    return await manager.checkToolCall(event.toolName, event.input as Record<string, unknown>);
  });

  pi.on(
    "before_agent_start",
    async (_event: BeforeAgentStartEvent): Promise<BeforeAgentStartEventResult | undefined> => {
      const directive = await manager.consumeDirective();
      if (!directive) return undefined;

      return {
        message: {
          ...directive,
          display: false,
        },
      };
    }
  );

  pi.on("agent_end", async (event: AgentEndEvent, ctx: ExtensionContext) => {
    if (!manager.isEnabled()) return;
    const { handlePlanApprovalGate } = await planGateModule.load();
    await handlePlanApprovalGate(event, ctx, pi);
  });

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
