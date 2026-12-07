import { Type, type Static } from "typebox";

export const QuestionInputTypeSchema = Type.Union([
  Type.Literal("text"),
  Type.Literal("number"),
  Type.Literal("integer"),
  Type.Literal("boolean"),
]);

export type QuestionInputType = Static<typeof QuestionInputTypeSchema>;

export const QuestionDefaultValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
]);

export const QuestionItemSchema = Type.Object({
  question: Type.String({
    description:
      "A short, direct question to show the user. Include only the question itself—not reasoning, rationale, analysis, or a preamble. Add only essential context if needed.",
  }),
  description: Type.Optional(
    Type.String({
      description:
        "Optional short context or guidance displayed under the question (e.g. units, constraints, or clarification).",
    })
  ),
  choices: Type.Optional(
    Type.Array(Type.String(), {
      minItems: 2,
      maxItems: 6,
      description:
        "Optional list of structured choices (recommended: 3 clear options). Do NOT prefix with 'Option 1:' or 'Option 2:'; provide direct, clean labels (e.g. ['PostgreSQL [recommended]', 'SQLite', 'MongoDB']). Prefer labels of 50 characters or fewer for mobile readability (guidance, not a hard limit).",
    })
  ),
  multi_select: Type.Optional(
    Type.Boolean({
      description:
        "Allow selecting multiple choices (checkboxes toggled with Space). Only applies when 'choices' are provided.",
    })
  ),
  input_type: Type.Optional(
    QuestionInputTypeSchema
  ),
  placeholder: Type.Optional(
    Type.String({
      description:
        "Optional placeholder text for the text input box when choices are not provided or when typing a custom response.",
    })
  ),
  default_value: Type.Optional(QuestionDefaultValueSchema),
  required: Type.Optional(
    Type.Boolean({
      description: "When true, disallows submitting an empty response.",
    })
  ),
  allow_custom: Type.Optional(
    Type.Boolean({
      description:
        "For this question's choices, allow a custom answer. Overrides the top-level allow_custom setting; defaults to that setting or true.",
    })
  ),
});

export type QuestionItem = Static<typeof QuestionItemSchema>;

export const AskUserParametersSchema = Type.Object({
  question: Type.Optional(
    Type.String({
      description:
        "A short, direct question to show the user. Include only the question itself—not reasoning, rationale, analysis, or a preamble. Provide either 'question' for one question or 'questions' for several.",
    })
  ),
  description: Type.Optional(
    Type.String({
      description:
        "Optional short context or guidance displayed under a single question.",
    })
  ),
  choices: Type.Optional(
    Type.Array(Type.String(), {
      minItems: 2,
      maxItems: 6,
      description:
        "Optional list of structured choices (recommended: 3 clear, distinct options). Do NOT prefix choices with 'Option 1:' or 'Option 2:'; provide direct labels (e.g. ['PostgreSQL [recommended]', 'SQLite', 'MongoDB']). Prefer labels of 50 characters or fewer for mobile readability (guidance, not a hard limit).",
    })
  ),
  multi_select: Type.Optional(
    Type.Boolean({
      description:
        "Allow selecting multiple choices for a single question (checkboxes toggled with Space). Only applies when 'choices' are provided.",
    })
  ),
  input_type: Type.Optional(QuestionInputTypeSchema),
  placeholder: Type.Optional(
    Type.String({
      description: "Optional placeholder text for single question text input.",
    })
  ),
  default_value: Type.Optional(QuestionDefaultValueSchema),
  required: Type.Optional(
    Type.Boolean({
      description: "When true, disallows submitting an empty response for a single question.",
    })
  ),
  questions: Type.Optional(
    Type.Array(QuestionItemSchema, {
      minItems: 1,
      maxItems: 6,
      description:
        "Optional list of short, direct questions to ask sequentially in a single turn. Each question can independently be freeform text, number, boolean, single choice, or multi-select; include no reasoning or preamble in the question text.",
    })
  ),
  allow_custom: Type.Optional(
    Type.Boolean({
      description:
        "Default for whether choice questions allow custom answers (default: true). A question's allow_custom overrides this setting.",
    })
  ),
  timeout_seconds: Type.Optional(
    Type.Number({
      description:
        "Optional timeout in seconds per question before automatically closing without an answer (default: none).",
    })
  ),
});

export type AskUserParameters = Static<typeof AskUserParametersSchema>;

export type QuestionnaireKind = "single" | "multi" | "boolean" | "number" | "text";

export interface QuestionnaireChoice {
  label: string;
  value: string | number | boolean;
  description?: string;
}

/** Rich internal question model shared by `ask_user` and ACP elicitation forms. */
export interface QuestionnaireItem extends Omit<QuestionItem, "choices"> {
  kind?: QuestionnaireKind;
  choices?: Array<string | QuestionnaireChoice>;
  require_custom?: boolean;
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export interface SingleAnswerDetail {
  question: string;
  response?: string;
  isChoice?: boolean;
  isMulti?: boolean;
  isCustom?: boolean;
  value?: unknown;
  selectedValues?: Array<string | number | boolean>;
  customText?: string;
  cancelled: boolean;
}

export interface AskUserResultDetails {
  question?: string;
  response?: string;
  isChoice?: boolean;
  isMulti?: boolean;
  isCustom?: boolean;
  value?: unknown;
  selectedValues?: Array<string | number | boolean>;
  answers: SingleAnswerDetail[];
  cancelled: boolean;
  timedOut?: boolean;
}

export interface NormalizedQuestionnaireItem {
  question: string;
  description?: string;
  kind: QuestionnaireKind;
  choices: QuestionnaireChoice[];
  placeholder?: string;
  allowCustom: boolean;
  requireCustom: boolean;
  required: boolean;
  integer: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  defaultValue?: string | number | boolean;
}

export function normalizeQuestionnaireItem(
  item: QuestionItem | QuestionnaireItem,
  defaultAllowCustom = true
): NormalizedQuestionnaireItem {
  const rich = item as QuestionnaireItem;
  const rawChoices = Array.isArray(rich.choices) ? rich.choices : [];
  const kind: QuestionnaireKind = rich.kind
    ? rich.kind
    : rawChoices.length > 0
      ? (rich.multi_select ? "multi" : "single")
      : rich.input_type === "boolean"
        ? "boolean"
        : rich.input_type === "number" || rich.input_type === "integer"
          ? "number"
          : "text";

  const choices: QuestionnaireChoice[] = kind === "boolean"
    ? [{ label: "Yes", value: true }, { label: "No", value: false }]
    : rawChoices.map((choice) =>
        typeof choice === "string" ? { label: choice, value: choice } : choice
      );

  const allowCustom = (kind === "single" || kind === "multi")
    ? (rich.allow_custom ?? defaultAllowCustom)
    : false;

  return {
    question: rich.question,
    description: rich.description,
    kind,
    choices,
    placeholder: rich.placeholder,
    allowCustom,
    requireCustom: Boolean(rich.require_custom),
    required: Boolean(rich.required),
    integer: Boolean(rich.integer || rich.input_type === "integer"),
    minimum: rich.minimum,
    maximum: rich.maximum,
    minLength: rich.minLength,
    maxLength: rich.maxLength,
    defaultValue: rich.default_value,
  };
}

export interface ScalarValidationConstraints {
  kind: "text" | "number";
  required?: boolean;
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export function validateScalarAnswer(
  constraints: ScalarValidationConstraints,
  raw: string
): { ok: true; value?: string | number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (constraints.required) return { ok: false, error: "This field is required." };
    return { ok: true, value: undefined };
  }
  if (constraints.kind === "number") {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false, error: "Enter a valid number." };
    if (constraints.integer && !Number.isInteger(num)) return { ok: false, error: "Enter a whole number." };
    if (constraints.minimum !== undefined && num < constraints.minimum) {
      return { ok: false, error: `Must be at least ${constraints.minimum}.` };
    }
    if (constraints.maximum !== undefined && num > constraints.maximum) {
      return { ok: false, error: `Must be at most ${constraints.maximum}.` };
    }
    return { ok: true, value: num };
  }
  if (constraints.minLength !== undefined && trimmed.length < constraints.minLength) {
    return { ok: false, error: `Must be at least ${constraints.minLength} characters.` };
  }
  if (constraints.maxLength !== undefined && trimmed.length > constraints.maxLength) {
    return { ok: false, error: `Must be at most ${constraints.maxLength} characters.` };
  }
  return { ok: true, value: trimmed };
}
