import type { ExtensionContext, ThemeColor, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createLazyLoader } from "../../lazy-load.ts";
import {
  AskUserParametersSchema,
  type AskUserParameters,
  type AskUserResultDetails,
} from "./types.ts";

const askUserExecuteModule = createLazyLoader(() => import("./execute.ts"));

export interface AskUserRenderableResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  details?: AskUserResultDetails;
}

/**
 * Format the settled `ask_user` / `ask_question` transcript result line.
 * Shared so Antigravity pipe-mode elicitation matches Pi's native `ask_user`
 * transcript output.
 */
export function formatAskUserResultText(
  result: AskUserRenderableResult,
  theme: Pick<ExtensionContext["ui"]["theme"], "fg"> | { fg: (color: ThemeColor, text: string) => string }
): string {
  if (result.isError) {
    const errText = result.content[0]?.type === "text" ? result.content[0].text : "Failed to prompt user";
    return theme.fg("error", `✗ ${errText}`);
  }

  const details = result.details;
  const answers = details?.answers || [];

  if (answers.length === 0 && details?.cancelled) {
    return theme.fg("dim", "↷ Dismissed by user");
  }

  if (answers.length > 1 || (details?.cancelled && answers.length > 0)) {
    if (details?.cancelled) {
      return `${theme.fg("warning", `⚠ Answered ${answers.length} question(s)`)} ${theme.fg("dim", "(dismissed remaining)")}`;
    }
    return `${theme.fg("accent", "✔ Answered ")}${theme.fg("success", `${answers.length} questions`)}`;
  }

  const single = answers[0];
  const resp = single?.response ?? details?.response ?? "";
  const shortResponse = resp.length > 70 ? resp.slice(0, 67) + "…" : resp;

  if (single?.isChoice || details?.isChoice) {
    const tag = single?.isCustom || details?.isCustom ? theme.fg("warning", "[custom] ") : "";
    return `${theme.fg("accent", "✔ Selected: ")}${tag}${theme.fg("success", `"${shortResponse}"`)}`;
  }

  return `${theme.fg("accent", "✔ User replied: ")}${theme.fg("success", `"${shortResponse}"`)}`;
}

/**
 * Creates the unified `ask_user` tool definition.
 * Seamlessly handles:
 * 1. Single open-ended questions via freeform text input (`ctx.ui.input`).
 * 2. Single structured decisions via choice selector (`ctx.ui.select`).
 * 3. Multiple sequential questions with Left/Right arrow navigation (without answering) and Enter to confirm.
 * 4. Preserves and marks original selection (✔ selected) when returning to a question.
 */
export function createAskUserToolDefinition(): ToolDefinition<
  typeof AskUserParametersSchema,
  AskUserResultDetails
> {
  return {
    name: "ask_user",
    label: "Ask User",
    description:
      "Prompt the user for clarification, choices, typed input ('boolean' | 'number' | 'integer' | 'text'), or sequential questions via Pi's TUI or RPC dialog client. Answers submit immediately without a review screen.",
    promptSnippet: "Prompt user for clarification, choices, typed input, or sequential questions",
    promptGuidelines: [
      "Decide minor details yourself; use 'ask_user' only for genuine requirements ambiguity, destructive actions, or architectural forks with meaningful trade-offs.",
      "Keep each displayed question short and direct (question only, no reasoning, rationale, or preamble); use 'description' only for brief constraints or units.",
      "For trade-offs, pass 3 clean choice labels in 'choices' (e.g. ['PostgreSQL [recommended]', 'SQLite', 'MongoDB']; no 'Option N:' prefixes, prefer ≤50 chars for mobile, no synthetic [Cancel]/[Back] since Esc dismisses). Set 'multi_select: true' when multiple apply, 'input_type' for typed input, or 'questions' to batch multiple questions.",
    ],
    exposure: "model-only",
    parameters: AskUserParametersSchema,
    async execute(_toolCallId, params: AskUserParameters, signal, _onUpdate, ctx) {
      const { executeAskUser } = await askUserExecuteModule.load();
      return await executeAskUser(params, signal, ctx);
    },
    renderCall(args, theme, context) {
      let text = theme.fg("toolTitle", theme.bold("Ask User "));
      if (Array.isArray(args?.questions) && args.questions.length > 1) {
        text += theme.fg("accent", `[${args.questions.length} questions] `);
        const first = args.questions[0]?.question ? args.questions[0].question.slice(0, 40) : "";
        if (first) {
          text += theme.fg("muted", `"${first}…"`);
        }
      } else {
        const q = args?.question || (Array.isArray(args?.questions) && args?.questions[0]?.question) || "";
        const shortQ = q ? q.slice(0, 50).replace(/\n/g, " ") : "";
        if (shortQ) {
          text += theme.fg("muted", `"${shortQ}" `);
        }
        const choices = args?.choices || (Array.isArray(args?.questions) && args?.questions[0]?.choices);
        if (Array.isArray(choices) && choices.length > 0) {
          text += theme.fg("dim", `[${choices.length} choices]`);
        }
      }
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    renderResult(result, _options, theme, _context) {
      return new Text(
        formatAskUserResultText(
          {
            isError: result.isError,
            content: result.content as Array<{ type: string; text?: string }>,
            details: result.details as AskUserResultDetails | undefined,
          },
          theme
        ),
        0,
        0
      );
    },
  };
}
