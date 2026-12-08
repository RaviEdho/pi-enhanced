import type { ExtensionContext, ThemeColor, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { Text } from "@earendil-works/pi-tui";
import type { QuestionnaireResult } from "./component.js";
import { isFeedbackToolActive } from "./index.js";
import {
  AskUserParametersSchema,
  normalizeQuestionnaireItem,
  validateScalarAnswer,
  type AskUserParameters,
  type AskUserResultDetails,
  type QuestionItem,
  type SingleAnswerDetail,
} from "./types.js";

const CUSTOM_CHOICE_LABEL = "✎ Type custom answer...";
// Avoid partially initialized component exports during sibling ask_user calls.
let questionnaireModulePromise: Promise<typeof import("./component.js")> | undefined;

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
      "Ask the user for feedback, clarification, or decisions. Keep each displayed question short and direct; include only the question, with no reasoning, rationale, or preamble. Pauses execution and prompts through Pi's interactive TUI or a supported RPC dialog client. Supports single questions (via 'question' and optional 'choices', 'multi_select', 'input_type', 'description', 'default_value', 'required') or multiple sequential questions (via 'questions'). For choices, recommended: 3 distinct clean options (e.g. ['PostgreSQL [recommended]', 'SQLite', 'MongoDB'] without 'Option 1:' prefixes). Prefer choice labels of 50 characters or fewer for mobile readability; this is guidance, not a hard limit. Answers are submitted without a review screen.",
    promptSnippet: "ask_user(question?, choices?, multi_select?, input_type?, questions?): Prompt user for feedback, single/multi choices, boolean/number input, or multiple questions",
    promptGuidelines: [
      "Use 'ask_user' when you need information, preferences, clarification, or architectural direction before proceeding.",
      "Keep each question short, direct, and focused on what the user needs to answer. Put only the question in the displayed question text—do not include your reasoning, rationale, analysis, or a preamble. Use optional 'description' for brief constraints or units when needed.",
      "To ask a single question, provide 'question'. For trade-offs or design choices, provide 'choices' with 3 distinct options (e.g. ['PostgreSQL [recommended]', 'SQLite', 'MongoDB']). Do NOT prefix with 'Option 1:' or 'Option 2:'. Set 'multi_select: true' when multiple choices can apply, or 'input_type' ('boolean' | 'number' | 'integer' | 'text') for typed inputs without choices.",
      "For ask_user choices, prefer labels of 50 characters or fewer for mobile readability; this is guidance, not a hard limit.",
      "To ask multiple questions in one go without back-and-forth turns, provide 'questions' with an array of questions (each with its own question text, optional description, choices, multi_select, input_type, placeholder, default_value, required, and allow_custom override).",
      "Do not invent synthetic [Cancel] or [Back] options in choices; the user can dismiss via Esc at any time.",
    ],
    exposure: "model-only",
    parameters: AskUserParametersSchema,
    async execute(_toolCallId, params: AskUserParameters, signal, _onUpdate, ctx) {
      // 0. Guard if tool is disabled for this session
      if (!isFeedbackToolActive()) {
        return {
          content: [
            {
              type: "text",
              text: "Interactive user feedback is currently disabled for this session ('feedback.askUser': false). Please proceed autonomously without prompting the user.",
            },
          ],
          details: {
            answers: [],
            cancelled: true,
          },
          isError: true,
        };
      }

      // 1. Normalize input into a list of questions
      const normalizedQuestions: QuestionItem[] = [];
      if (Array.isArray(params.questions) && params.questions.length > 0) {
        normalizedQuestions.push(...params.questions);
      } else if (params.question) {
        normalizedQuestions.push({
          question: params.question,
          description: params.description,
          choices: params.choices,
          multi_select: params.multi_select,
          input_type: params.input_type,
          placeholder: params.placeholder,
          default_value: params.default_value,
          required: params.required,
        });
      } else {
        return {
          content: [
            {
              type: "text",
              text: "Error: Either 'question' (for a single question) or 'questions' (for multiple questions) must be provided to ask_user.",
            },
          ],
          details: {
            answers: [],
            cancelled: true,
          },
          isError: true,
        };
      }

      // 2. Guard non-interactive environments
      if (!ctx.hasUI) {
        return {
          content: [
            {
              type: "text",
              text: "Interactive UI is not available in non-interactive environment (hasUI = false). Unable to prompt user. Please proceed autonomously using best judgment or standard conventions.",
            },
          ],
          details: {
            answers: [],
            cancelled: true,
          },
          isError: true,
        };
      }

      const total = normalizedQuestions.length;

      // 3. Primary: Dedicated interactive questionnaire component with Left/Right navigation
      if (ctx.mode === "tui" && typeof (ctx.ui as any)?.custom === "function") {
        try {
          const { QuestionnaireComponent } = await (questionnaireModulePromise ??= import("./component.js").catch((error) => {
            questionnaireModulePromise = undefined;
            throw error;
          }));
          const result = await (ctx.ui as any).custom(
            (tui: any, theme: any, _kb: any, done: (res: QuestionnaireResult | undefined) => void) => {
              if (signal?.aborted) {
                done(undefined);
              }
              signal?.addEventListener("abort", () => done(undefined), { once: true });

              return new QuestionnaireComponent(tui, theme, normalizedQuestions, done, {
                allowCustom: params.allow_custom ?? true,
              });
            }
          );

          if (!result || result.cancelled) {
            return {
              content: [
                {
                  type: "text",
                  text: "The user dismissed/cancelled the questions without submitting answers.",
                },
              ],
              details: {
                answers: [],
                cancelled: true,
              },
            };
          }

          // Single question result format
          if (total === 1) {
            const single = result.answers[0];
            if (single.cancelled) {
              return {
                content: [
                  {
                    type: "text",
                    text: "The user dismissed/cancelled the prompt without providing an answer.",
                  },
                ],
                details: {
                  question: normalizedQuestions[0]?.question,
                  answers: [],
                  cancelled: true,
                },
              };
            }

            const resultText = single.isChoice
              ? single.isMulti
                ? `Selected: ${single.response}`
                : single.isCustom
                  ? `Selected custom response: ${single.response}`
                  : `Selected: ${single.response}`
              : single.response || "";

            return {
              content: [{ type: "text", text: resultText }],
              details: {
                question: single.question,
                response: single.response,
                isChoice: single.isChoice,
                isMulti: single.isMulti,
                isCustom: single.isCustom,
                value: single.value,
                selectedValues: single.selectedValues,
                answers: result.answers,
                cancelled: false,
              },
            };
          }

          // Multiple questions result format
          const lines: string[] = ["User responses:"];
          for (let i = 0; i < result.answers.length; i++) {
            const a = result.answers[i];
            lines.push(`${i + 1}. ${a.question}`);
            lines.push(`   Answer: ${a.response}`);
          }

          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              answers: result.answers,
              cancelled: false,
            },
          };
        } catch {
          // If custom component encounters an error, proceed to fallback below
        }
      }

      // 4. Fallback: Sequential ctx.ui.select / ctx.ui.input flow
      const answers: SingleAnswerDetail[] = [];
      const discordNavigation = process.env.PI_ENHANCED_DISCORD_GATEWAY_CHILD === "1" && total > 1;
      const previousToken = `pi-ask-user-previous:${randomUUID()}`;
      const nextToken = `pi-ask-user-next:${randomUUID()}`;
      const submitToken = `pi-ask-user-submit:${randomUUID()}`;
      const opts: { signal?: AbortSignal; timeout?: number } = {};
      if (signal) opts.signal = signal;
      if (params.timeout_seconds && params.timeout_seconds > 0) {
        opts.timeout = Math.round(params.timeout_seconds * 1000);
      }

      const askQuestion = async (index: number): Promise<SingleAnswerDetail | "previous" | "next" | "submit" | undefined> => {
        if (signal?.aborted) return undefined;
        const item = normalizedQuestions[index];
        const normalized = normalizeQuestionnaireItem(item, params.allow_custom ?? true);
        const stepPrefix = total > 1 ? ` [${index + 1}/${total}]` : "";
        const navigation = discordNavigation ? {
          previousToken: index > 0 ? previousToken : undefined,
          nextToken: index < total - 1 ? nextToken : undefined,
          submitToken: index === total - 1 ? submitToken : undefined,
          answer: answers[index] && !answers[index].cancelled
            ? { response: answers[index].response, isCustom: answers[index].isCustom }
            : undefined,
          summary: index === total - 1
            ? normalizedQuestions.map((question, i) => ({
                question: question.question,
                ...(i < index ? { response: answers[i]?.response ?? "(skipped)" } : {}),
              }))
            : undefined,
        } : undefined;
        const metadata = navigation ? `\n\u2063pi-ask-user:${Buffer.from(JSON.stringify(navigation)).toString("base64url")}` : "";
        const descSuffix = normalized.description ? `\n${normalized.description}` : "";
        const promptTitle = `Ask User${stepPrefix}\n${normalized.question}${descSuffix}${metadata}`;

        if (normalized.kind === "boolean") {
          if (discordNavigation) {
            const selected = await ctx.ui.select(promptTitle, ["Yes", "No"], opts);
            if (selected === undefined) return undefined;
            if (selected === previousToken) return "previous";
            if (selected === nextToken) return "next";
            if (selected === submitToken) return "submit";
            const boolVal = selected === "Yes";
            return {
              question: item.question,
              response: selected,
              isChoice: true,
              value: boolVal,
              selectedValues: [boolVal],
              cancelled: false,
            };
          }
          const ok = await ctx.ui.confirm(`Ask User${stepPrefix}`, `${normalized.question}${descSuffix}`, opts);
          return {
            question: item.question,
            response: ok ? "Yes" : "No",
            isChoice: true,
            value: ok,
            selectedValues: [ok],
            cancelled: false,
          };
        }

        if (normalized.kind === "multi") {
          const listText = normalized.choices.map((c, idx) => `${idx + 1}. ${c.label}`).join("\n");
          const customHint = normalized.allowCustom ? " or custom text" : "";
          const multiPrompt = `${promptTitle}\n${listText}\nEnter comma-separated numbers (e.g. 1,2)${customHint}:`;
          const raw = await ctx.ui.input(multiPrompt, "1", opts);
          if (raw === undefined) return undefined;
          if (discordNavigation && raw === previousToken) return "previous";
          if (discordNavigation && raw === nextToken) return "next";
          if (discordNavigation && raw === submitToken) return "submit";

          const tokens = raw.split(",").map((part) => part.trim()).filter(Boolean);
          const indices = tokens
            .map((t) => (/^\d+$/.test(t) ? Number(t) - 1 : -1))
            .filter((idx) => idx >= 0 && idx < normalized.choices.length);
          if (indices.length > 0 && indices.length === tokens.length) {
            const chosen = [...new Set(indices)].map((idx) => normalized.choices[idx]!);
            return {
              question: item.question,
              response: chosen.map((c) => c.label).join(", "),
              isChoice: true,
              isMulti: true,
              isCustom: false,
              selectedValues: chosen.map((c) => c.value),
              value: chosen.map((c) => c.value),
              cancelled: false,
            };
          }
          if (normalized.allowCustom && raw.trim()) {
            const custom = raw.trim();
            return {
              question: item.question,
              response: `Custom: ${custom}`,
              isChoice: true,
              isMulti: true,
              isCustom: true,
              customText: custom,
              selectedValues: [],
              value: [custom],
              cancelled: false,
            };
          }
          return {
            question: item.question,
            response: "(None selected)",
            isChoice: true,
            isMulti: true,
            isCustom: false,
            selectedValues: [],
            value: [],
            cancelled: false,
          };
        }

        if (normalized.kind === "single") {
          const options = normalized.choices.map((c) => c.label);
          if (normalized.allowCustom) options.push(CUSTOM_CHOICE_LABEL);
          const selected = await ctx.ui.select(promptTitle, options, opts);
          if (selected === undefined) return undefined;
          if (discordNavigation && selected === previousToken) return "previous";
          if (discordNavigation && selected === nextToken) return "next";
          if (discordNavigation && selected === submitToken) return "submit";

          if (selected === CUSTOM_CHOICE_LABEL) {
            const custom = await ctx.ui.input(promptTitle, item.placeholder || "Enter your custom choice...", opts);
            if (custom === undefined) return undefined;
            const trimmed = custom.trim();
            return {
              question: item.question,
              response: trimmed || "(Empty custom response)",
              isChoice: true,
              isCustom: true,
              customText: trimmed || undefined,
              value: trimmed || undefined,
              cancelled: false,
            };
          }

          const matched = normalized.choices.find((c) => c.label === selected);
          // RPC clients may return a directly entered custom answer from select.
          const isCustom = normalized.allowCustom && !matched;
          return {
            question: item.question,
            response: selected,
            isChoice: true,
            isCustom,
            value: matched ? matched.value : selected,
            selectedValues: matched ? [matched.value] : undefined,
            customText: isCustom ? selected : undefined,
            cancelled: false,
          };
        }

        const placeholder =
          normalized.defaultValue !== undefined
            ? String(normalized.defaultValue)
            : normalized.placeholder;
        const answer = await ctx.ui.input(promptTitle, placeholder, opts);
        if (answer === undefined) return undefined;
        if (discordNavigation && answer === previousToken) return "previous";
        if (discordNavigation && answer === nextToken) return "next";
        if (discordNavigation && answer === submitToken) return "submit";
        if (normalized.kind === "number" || normalized.required) {
          const validated = validateScalarAnswer(
            {
              kind: normalized.kind === "number" ? "number" : "text",
              required: normalized.required,
              integer: normalized.integer,
            },
            answer
          );
          if (!validated.ok) return undefined;
          return {
            question: item.question,
            response: validated.value !== undefined ? String(validated.value) : "(Empty response)",
            isChoice: false,
            isCustom: false,
            value: validated.value,
            cancelled: false,
          };
        }
        return {
          question: item.question,
          response: answer.trim() || "(Empty response)",
          isChoice: false,
          isCustom: false,
          value: answer.trim() || undefined,
          cancelled: false,
        };
      };

      let index = 0;
      let latestIndex = 0;
      let dismissed = false;
      while (index < total) {
        const answer = await askQuestion(index);
        if (!answer) { dismissed = true; break; }
        if (answer === "previous") {
          index = Math.max(0, index - 1);
          continue;
        }
        if (answer === "next" || answer === "submit") {
          if (!answers[index]) {
            answers[index] = {
              question: normalizedQuestions[index].question,
              response: "(skipped)",
              isChoice: Boolean(normalizedQuestions[index].choices?.length),
              isCustom: false,
              cancelled: true,
            };
          }
          if (answer === "submit") break;
          index = Math.min(total - 1, index + 1);
          latestIndex = Math.max(latestIndex, index);
          continue;
        }
        answers[index] = answer;
        if (index < latestIndex) index = latestIndex;
        else index = ++latestIndex;
      }

      if (dismissed || answers.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "The user dismissed/cancelled the prompt without providing an answer.",
            },
          ],
          details: { answers: [], cancelled: true },
        };
      }

      const lines: string[] = ["User responses:"];
      for (let i = 0; i < answers.length; i++) {
        lines.push(`${i + 1}. ${answers[i].question}`);
        lines.push(`   Answer: ${answers[i].response}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { answers, cancelled: false },
      };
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
