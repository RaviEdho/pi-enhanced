import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import type {
  AgentEndEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { PlanModeManager } from "./manager.ts";

/**
 * Checks whether an assistant message contains a structured implementation plan artifact.
 *
 * Looks for common plan headings followed by at least two ordered steps
 * (e.g. "1. ...", "Phase 1: ...", "Step 1: ...", or task checkboxes "- [ ] ...").
 */
export function hasPlanArtifact(text: string): boolean {
  if (!text || text.length < 40) return false;

  const headerRegex =
    /(?:^|\n)\s*(?:#+\s*|\*{1,2}|__)?\s*(?:Implementation\s+Plan|Execution\s+Plan|Action\s+Plan|Proposed\s+Plan|Implementation\s+Roadmap|Plan\s+of\s+Action|Step-by-Step\s+Plan|Plan)\s*(?::|\*{1,2}|__)*\s*(?:\n|$)/i;
  const match = text.match(headerRegex);
  if (!match || match.index === undefined) return false;

  const afterHeader = text.slice(match.index + match[0].length);
  const stepMatches = afterHeader.match(
    /^\s*(?:\d+[\.\)]|(?:Step|Phase)\s+\d+[:\.]|[-*+]\s+\[[ x]\])\s+\S+/gim
  );
  return !!(stepMatches && stepMatches.length >= 2);
}

/**
 * Extracts plain text from the latest assistant message.
 */
export function extractLastAssistantText(messages: AgentMessage[]): string {
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  if (!lastAssistant) return "";

  if (typeof lastAssistant.content === "string") {
    return lastAssistant.content;
  }

  if (Array.isArray(lastAssistant.content)) {
    return lastAssistant.content
      .filter((block): block is TextContent => (block as any).type === "text")
      .map((block) => block.text)
      .join("\n");
  }

  return "";
}

export type PlanApprovalDecision =
  | { action: "execute" }
  | { action: "refine"; feedback: string }
  | { action: "stay" };

/**
 * Prompts the user to approve, refine, or stay in Plan Mode when assistant
 * output contains a structured implementation plan.
 */
export async function promptPlanApproval(
  text: string,
  ctx: ExtensionContext
): Promise<PlanApprovalDecision | undefined> {
  const manager = PlanModeManager.getInstance();
  if (!manager.isEnabled()) return undefined;
  if (!ctx.hasUI) return undefined;
  if (!hasPlanArtifact(text)) return undefined;

  const choice = await ctx.ui.select("Plan ready — choose action:", [
    "Execute plan (restore write access & begin)",
    "Refine plan (enter feedback or adjustments)",
    "Stay in plan mode (continue exploration)",
  ]);

  if (choice?.startsWith("Execute")) {
    return { action: "execute" };
  }
  if (choice?.startsWith("Refine")) {
    const refinement = await ctx.ui.editor("Refine plan (enter adjustments or feedback):", "");
    if (refinement?.trim()) {
      return { action: "refine", feedback: refinement.trim() };
    }
  }
  return { action: "stay" };
}

/**
 * Intercepts turn settlement in Plan Mode.
 *
 * If the model has drafted a concrete implementation plan, presents an interactive
 * Human-in-the-Loop selection menu to execute, refine, or remain in planning mode.
 */
export async function handlePlanApprovalGate(
  event: AgentEndEvent,
  ctx: ExtensionContext,
  pi: ExtensionAPI
): Promise<void> {
  const decision = await promptPlanApproval(extractLastAssistantText(event.messages), ctx);
  if (!decision || decision.action === "stay") return;

  if (decision.action === "execute") {
    const manager = PlanModeManager.getInstance();
    manager.disable(ctx, true);

    // Follow-ups queued from agent_end continue directly without another
    // before_agent_start event. Put the mode transition in that same queue so
    // the model does not execute under the previous Plan Mode instructions.
    const directive = await manager.consumeDirective();
    if (directive) {
      pi.sendMessage(
        {
          ...directive,
          display: false,
        },
        { deliverAs: "followUp" }
      );
    }

    pi.sendUserMessage("Execute the approved implementation plan. Start with step 1.", {
      deliverAs: "followUp",
    });
  } else if (decision.action === "refine") {
    pi.sendUserMessage(decision.feedback, { deliverAs: "followUp" });
  }
}
