import type {
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { isAgyModel } from "../../tools/antigravity/catalog.ts";
import {
  hasPriorPipeTurn,
  isPipeArmed,
  rejectIfPipeBusy,
} from "../../tools/antigravity/pipe-state.ts";
import { EnhancedSettingsStore } from "../settings/store.ts";
import { MANUAL_CONTINUE_PROMPT } from "./prompt.ts";

const pipeModule = createLazyLoader(() => import("../../tools/antigravity/pipe.ts"));

/**
 * Registers the "." (literal dot) continue shortcut.
 *
 * Intercepts literal dot submissions when the agent is idle and there is
 * preceding conversation history, triggering an invisible continuation turn
 * without leaving any "." or directive bubble in the chat transcript.
 */
export function registerContinueShortcut(pi: ExtensionAPI): void {
  pi.on("input", async (event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> => {
    // Check if continue dot shortcut is enabled
    if (!EnhancedSettingsStore.getInstance().get("continue.dotShortcut")) {
      return { action: "continue" };
    }

    // Only intercept literal dot "." submissions
    const text = event.text.trim();
    if (text !== ".") {
      return { action: "continue" };
    }

    // Do not intercept if images are attached
    if (event.images && event.images.length > 0) {
      return { action: "continue" };
    }

    const branch = ctx.sessionManager?.getBranch?.() || [];
    const hasPriorAssistantMessage = branch.some(
      (entry) => entry.type === "message" && entry.message.role === "assistant"
    );

    // Antigravity pipe mode runs outside Pi's agent loop: never trigger a Pi
    // custom-message turn (which would hit virtualModel.route() and throw).
    if (isPipeArmed() || isAgyModel(ctx.model)) {
      if (rejectIfPipeBusy(ctx)) {
        return { action: "handled" };
      }
      if (!hasPriorAssistantMessage && !hasPriorPipeTurn(ctx)) {
        return { action: "continue" };
      }
      const { runPipeContinuation } = await pipeModule.load();
      await runPipeContinuation(pi, ctx, MANUAL_CONTINUE_PROMPT);
      return { action: "handled" };
    }

    // Only intercept when agent is idle (not streaming or compacting)
    if (!ctx.isIdle()) {
      return { action: "continue" };
    }

    // Verify there is an assistant message in the current session to continue from
    if (!hasPriorAssistantMessage) {
      return { action: "continue" };
    }

    // Dispatch the continuation directive as a hidden custom turn.
    // display: false ensures no user message bubble appears in the TUI transcript.
    // triggerTurn: true starts the agent turn immediately.
    queueMicrotask(() => {
      try {
        pi.sendMessage(
          {
            customType: "continue",
            content: MANUAL_CONTINUE_PROMPT,
            display: false,
          },
          { triggerTurn: true }
        );
      } catch {
        // Ignored if session is shutting down or replaced
      }
    });

    return { action: "handled" };
  });
}
