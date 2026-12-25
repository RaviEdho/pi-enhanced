import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import type { QuestionnaireResult } from "./component.ts";
import { isFeedbackToolActive } from "./index.ts";
import {
  normalizeQuestionnaireItem,
  validateScalarAnswer,
  type AskUserParameters,
  type AskUserResultDetails,
  type QuestionItem,
  type SingleAnswerDetail,
} from "./types.ts";

const CUSTOM_CHOICE_LABEL = "✎ Type custom answer...";
const questionnaireModule = createLazyLoader(() => import("./component.ts"));

export async function executeAskUser(
  params: AskUserParameters,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: AskUserResultDetails;
  isError?: boolean;
}> {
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

  if (ctx.mode === "tui" && typeof (ctx.ui as any)?.custom === "function") {
    try {
      const { QuestionnaireComponent } = await questionnaireModule.load();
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
}
