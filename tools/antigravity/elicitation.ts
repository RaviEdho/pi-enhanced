/**
 * ACP `elicitation/create` handler for Antigravity (`ask_question`, forms, URLs).
 *
 * Translates ACP elicitation requests into Pi's native TUI dialogs (or
 * `select`/`input`/`confirm` outside the TUI). Never auto-accepts when no UI
 * is available or when aborted.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ExtensionSelectorComponent } from "@earendil-works/pi-coding-agent";
import { QuestionnaireComponent, type QuestionnaireResult } from "../feedback/component.js";
import {
  validateScalarAnswer,
  type AskUserResultDetails,
  type QuestionnaireItem,
  type SingleAnswerDetail,
} from "../feedback/types.js";
import { sanitizeToolText } from "./tool-components.js";
import type {
  ElicitationOption,
  ElicitationPropertySchema,
  ElicitationRequest,
  ElicitationResponse,
} from "./types.js";

export interface NormalizedOption {
  value: string | number | boolean;
  label: string;
  description?: string;
}

export type ElicitationFieldKind = "single" | "multi" | "boolean" | "number" | "text";

export interface ElicitationField {
  key: string;
  kind: ElicitationFieldKind;
  label: string;
  description?: string;
  required: boolean;
  options: NormalizedOption[];
  /** Paired `${key}_other` property emitted by Antigravity `ask_question`. */
  otherKey?: string;
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  defaultValue?: unknown;
}

const CUSTOM_OPTION_LABEL = "Type custom answer...";

function optionListFromEntries(entries: readonly ElicitationOption[] | undefined): NormalizedOption[] {
  if (!Array.isArray(entries)) return [];
  const options: NormalizedOption[] = [];
  for (const entry of entries) {
    if (!entry || entry.const === undefined) continue;
    const label = sanitizeToolText(entry.title ?? String(entry.const)) || String(entry.const);
    options.push({
      value: entry.const,
      label,
      description: entry.description ? sanitizeToolText(entry.description) : undefined,
    });
  }
  return options;
}

function optionListFromEnum(values: readonly unknown[] | undefined, names?: readonly string[]): NormalizedOption[] {
  if (!Array.isArray(values)) return [];
  const options: NormalizedOption[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") continue;
    const rawLabel = typeof names?.[i] === "string" && names[i]!.trim() ? names[i]! : String(val);
    options.push({ value: val, label: sanitizeToolText(rawLabel) || String(val) });
  }
  return options;
}

function extractOptions(schema: ElicitationPropertySchema): {
  options: NormalizedOption[];
  isMulti: boolean;
} {
  if (schema.type === "array" && schema.items) {
    const itemOpts = [
      ...optionListFromEntries(schema.items.anyOf),
      ...optionListFromEntries(schema.items.oneOf),
      ...optionListFromEnum(schema.items.enum),
    ];
    return { options: itemOpts, isMulti: true };
  }
  const singleOpts = [
    ...optionListFromEntries(schema.oneOf),
    ...optionListFromEntries(schema.anyOf),
    ...optionListFromEnum(schema.enum, schema.enumNames),
  ];
  return { options: singleOpts, isMulti: false };
}

/**
 * Normalize an ACP `elicitation/create` `requestedSchema` into UI fields.
 * Merges Antigravity's `${key}_other` sibling property onto its parent choice
 * question so the user sees one cohesive selector with a custom-answer option.
 */
export function parseElicitationFields(request: ElicitationRequest): ElicitationField[] {
  const properties = request.requestedSchema?.properties;
  if (!properties || typeof properties !== "object") return [];

  const required = new Set(request.requestedSchema?.required ?? []);
  const entries = Object.entries(properties);
  const absorbedOtherKeys = new Set<string>();

  for (const [key, schema] of entries) {
    if (!schema || typeof schema !== "object") continue;
    const { options } = extractOptions(schema);
    if (options.length === 0) continue;
    const otherKey = `${key}_other`;
    const otherSchema = properties[otherKey];
    if (otherSchema && typeof otherSchema === "object" && (otherSchema.type === "string" || !otherSchema.type)) {
      absorbedOtherKeys.add(otherKey);
    }
  }

  const fields: ElicitationField[] = [];
  for (const [key, schema] of entries) {
    if (!schema || typeof schema !== "object") continue;
    if (absorbedOtherKeys.has(key)) continue;

    const label = sanitizeToolText(schema.title ?? key) || key;
    const description = schema.description ? sanitizeToolText(schema.description) : undefined;
    const { options, isMulti } = extractOptions(schema);
    const otherKey =
      options.length > 0 && absorbedOtherKeys.has(`${key}_other`) ? `${key}_other` : undefined;

    let kind: ElicitationFieldKind;
    if (isMulti && options.length > 0) {
      kind = "multi";
    } else if (options.length > 0) {
      kind = "single";
    } else if (schema.type === "boolean") {
      kind = "boolean";
    } else if (schema.type === "number" || schema.type === "integer") {
      kind = "number";
    } else {
      kind = "text";
    }

    fields.push({
      key,
      kind,
      label,
      description,
      required: required.has(key),
      options,
      otherKey,
      integer: schema.type === "integer",
      minimum: typeof schema.minimum === "number" ? schema.minimum : undefined,
      maximum: typeof schema.maximum === "number" ? schema.maximum : undefined,
      minLength: typeof schema.minLength === "number" ? schema.minLength : undefined,
      maxLength: typeof schema.maxLength === "number" ? schema.maxLength : undefined,
      defaultValue: schema.default,
    });
  }
  return fields;
}

function toQuestionnaireItems(fields: readonly ElicitationField[]): QuestionnaireItem[] {
  return fields.map((field) => ({
    question: field.label,
    description: field.description,
    kind: field.kind,
    choices:
      field.kind === "single" || field.kind === "multi"
        ? field.options.map((opt) => ({
            label: opt.label,
            value: opt.value,
            description: opt.description,
          }))
        : undefined,
    allow_custom: Boolean(field.otherKey),
    require_custom: field.kind === "single" && Boolean(field.otherKey),
    required: field.required,
    integer: field.integer,
    minimum: field.minimum,
    maximum: field.maximum,
    minLength: field.minLength,
    maxLength: field.maxLength,
    default_value:
      typeof field.defaultValue === "string" ||
      typeof field.defaultValue === "number" ||
      typeof field.defaultValue === "boolean"
        ? field.defaultValue
        : undefined,
  }));
}

function buildContentFromAnswers(
  fields: readonly ElicitationField[],
  answers: readonly SingleAnswerDetail[]
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const answer = answers[i];
    if (!answer || answer.cancelled) continue;

    if (field.kind === "single") {
      if (field.otherKey && answer.isCustom && answer.customText) {
        content[field.otherKey] = answer.customText;
      } else if (answer.selectedValues && answer.selectedValues.length > 0) {
        content[field.key] = answer.selectedValues[0];
      }
      continue;
    }

    if (field.kind === "multi") {
      if (answer.selectedValues && answer.selectedValues.length > 0) {
        content[field.key] = answer.selectedValues;
      }
      if (field.otherKey && answer.customText) {
        content[field.otherKey] = answer.customText;
      }
      continue;
    }

    if (field.kind === "boolean" && typeof answer.value === "boolean") {
      content[field.key] = answer.value;
      continue;
    }

    if (answer.value !== undefined) {
      content[field.key] = answer.value;
    }
  }
  return content;
}

function summarizeFieldAnswer(
  field: ElicitationField,
  content: Record<string, unknown>,
  isSingleQuestion: boolean
): SingleAnswerDetail {
  if (field.kind === "single") {
    const customRaw = field.otherKey ? content[field.otherKey] : undefined;
    if (typeof customRaw === "string" && customRaw.trim()) {
      const trimmed = customRaw.trim();
      return {
        question: field.label,
        response: trimmed,
        isChoice: true,
        isCustom: true,
        customText: trimmed,
        value: trimmed,
        cancelled: false,
      };
    }
    if (content[field.key] !== undefined) {
      const rawVal = content[field.key];
      const match = field.options.find((opt) => opt.value === rawVal);
      const label = match?.label ?? String(rawVal);
      const val = match ? match.value : rawVal;
      const selectedValues =
        typeof val === "string" || typeof val === "number" || typeof val === "boolean"
          ? [val]
          : undefined;
      return {
        question: field.label,
        response: label,
        isChoice: true,
        isCustom: false,
        value: val,
        selectedValues,
        cancelled: false,
      };
    }
    return {
      question: field.label,
      response: "(skipped)",
      isChoice: true,
      isCustom: false,
      cancelled: true,
    };
  }

  if (field.kind === "multi") {
    const rawFieldValue = content[field.key];
    const rawValues: unknown[] = Array.isArray(rawFieldValue) ? rawFieldValue : [];
    const chosen: Array<{ label: string; value: string | number | boolean }> = [];
    for (const rawVal of rawValues) {
      const match = field.options.find((opt) => opt.value === rawVal);
      if (match) {
        chosen.push({ label: match.label, value: match.value });
      } else if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
        chosen.push({ label: String(rawVal), value: rawVal });
      }
    }
    const rawOther = field.otherKey ? content[field.otherKey] : undefined;
    const custom = typeof rawOther === "string" ? rawOther.trim() : "";
    const labels = chosen.map((c) => c.label);
    if (custom) labels.push(`Custom: ${custom}`);
    const selectedValues = chosen.map((c) => c.value);
    return {
      question: field.label,
      response: labels.length > 0 ? labels.join(", ") : "(None selected)",
      isChoice: true,
      isMulti: true,
      isCustom: Boolean(custom),
      customText: custom || undefined,
      selectedValues,
      value: custom ? [...selectedValues, custom] : selectedValues,
      cancelled: false,
    };
  }

  if (field.kind === "boolean") {
    if (typeof content[field.key] === "boolean") {
      const boolVal = content[field.key] as boolean;
      return {
        question: field.label,
        response: boolVal ? "Yes" : "No",
        isChoice: true,
        value: boolVal,
        selectedValues: [boolVal],
        cancelled: false,
      };
    }
    return {
      question: field.label,
      response: "(skipped)",
      isChoice: true,
      cancelled: true,
    };
  }

  if (content[field.key] !== undefined) {
    const val = content[field.key];
    return {
      question: field.label,
      response: String(val),
      isChoice: false,
      isCustom: false,
      value: val,
      cancelled: false,
    };
  }

  if (isSingleQuestion) {
    return {
      question: field.label,
      response: "(Empty response)",
      isChoice: false,
      isCustom: false,
      cancelled: false,
    };
  }

  return {
    question: field.label,
    response: "(skipped)",
    isChoice: false,
    isCustom: false,
    cancelled: true,
  };
}

/**
 * Summarize an ACP `elicitation/create` request and its settled response into
 * `AskUserResultDetails`, matching Pi's native `ask_user` transcript summary.
 */
export function summarizeElicitationResponse(
  request: ElicitationRequest,
  response: ElicitationResponse
): AskUserResultDetails {
  if (response.action !== "accept") {
    return { answers: [], cancelled: true };
  }

  if (request.mode === "url" || (!request.requestedSchema && request.url)) {
    const question = sanitizeToolText(request.message?.trim() || "Antigravity requests an external action.");
    const answer: SingleAnswerDetail = {
      question,
      response: "Yes",
      isChoice: true,
      value: true,
      selectedValues: [true],
      cancelled: false,
    };
    return {
      question,
      response: "Yes",
      isChoice: true,
      value: true,
      selectedValues: [true],
      answers: [answer],
      cancelled: false,
    };
  }

  const fields = parseElicitationFields(request);
  if (fields.length === 0) {
    const question = sanitizeToolText(request.message?.trim() || "Antigravity requests confirmation.");
    const answer: SingleAnswerDetail = {
      question,
      response: "Yes",
      isChoice: true,
      value: true,
      selectedValues: [true],
      cancelled: false,
    };
    return {
      question,
      response: "Yes",
      isChoice: true,
      value: true,
      selectedValues: [true],
      answers: [answer],
      cancelled: false,
    };
  }

  const content = response.content ?? {};
  const isSingleQuestion = fields.length === 1;
  const answers = fields.map((field) => summarizeFieldAnswer(field, content, isSingleQuestion));

  if (answers.length === 1) {
    const single = answers[0]!;
    if (single.cancelled) {
      return {
        question: single.question,
        answers: [],
        cancelled: true,
      };
    }
    return {
      question: single.question,
      response: single.response,
      isChoice: single.isChoice,
      isMulti: single.isMulti,
      isCustom: single.isCustom,
      value: single.value,
      selectedValues: single.selectedValues,
      answers,
      cancelled: false,
    };
  }

  if (answers.every((a) => a.cancelled)) {
    return { answers: [], cancelled: true };
  }

  return {
    answers,
    cancelled: false,
  };
}

async function promptUrlElicitation(
  request: ElicitationRequest,
  ctx: ExtensionContext,
  signal?: AbortSignal
): Promise<ElicitationResponse> {
  const message = sanitizeToolText(request.message?.trim() || "Antigravity requests an external action.");
  const url = sanitizeToolText(request.url?.trim() || "");
  const body = url ? `${message}\n\nURL: ${url}` : message;

  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    const ok = await ctx.ui.confirm("Antigravity requests action", body, signal ? { signal } : undefined);
    return ok ? { action: "accept", content: {} } : { action: "decline" };
  }

  return ctx.ui.custom<ElicitationResponse>(
    (tui, theme, _kb, done) => {
      let settled = false;
      const finish = (response: ElicitationResponse) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        done(response);
      };
      const onAbort = () => finish({ action: "cancel" });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) finish({ action: "cancel" });

      const selector = new ExtensionSelectorComponent(
        "Antigravity requests action",
        ["Yes", "No"],
        (choice) => finish(choice === "Yes" ? { action: "accept", content: {} } : { action: "decline" }),
        () => finish({ action: "cancel" }),
        { tui, description: body }
      );
      const baseDispose = selector.dispose.bind(selector);
      selector.dispose = () => {
        signal?.removeEventListener("abort", onAbort);
        baseDispose();
      };
      return selector;
    },
    { blocked: { kind: "question", message: "Antigravity requests action" } }
  );
}

async function promptFieldsSequential(
  fields: ElicitationField[],
  ctx: ExtensionContext,
  signal?: AbortSignal
): Promise<ElicitationResponse> {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    if (signal?.aborted) return { action: "cancel" };
    if (field.kind === "boolean") {
      const ok = await ctx.ui.confirm("Antigravity", field.label, signal ? { signal } : undefined);
      content[field.key] = ok;
      continue;
    }
    if (field.kind === "single") {
      const labels = field.options.map((opt) => opt.label);
      if (field.otherKey) labels.push(CUSTOM_OPTION_LABEL);
      const picked = await ctx.ui.select(field.label, labels, signal ? { signal } : undefined);
      if (picked === undefined) return { action: "cancel" };
      if (field.otherKey && picked === CUSTOM_OPTION_LABEL) {
        const custom = await ctx.ui.input(field.label, "Type your answer...", signal ? { signal } : undefined);
        if (custom === undefined) return { action: "cancel" };
        if (custom.trim()) content[field.otherKey] = custom.trim();
      } else {
        const match = field.options.find((opt) => opt.label === picked);
        if (match) content[field.key] = match.value;
      }
      continue;
    }
    if (field.kind === "multi") {
      const promptText =
        `${field.label}\n` +
        field.options.map((opt, idx) => `${idx + 1}. ${opt.label}`).join("\n") +
        "\nEnter comma-separated numbers (e.g. 1,2) or custom text:";
      const raw = await ctx.ui.input(promptText, "1", signal ? { signal } : undefined);
      if (raw === undefined) return { action: "cancel" };
      const tokens = raw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const indices = tokens
        .map((t) => (/^\d+$/.test(t) ? Number(t) - 1 : -1))
        .filter((idx) => idx >= 0 && idx < field.options.length);
      if (indices.length > 0 && indices.length === tokens.length) {
        content[field.key] = [...new Set(indices)].map((idx) => field.options[idx]!.value);
      } else if (field.otherKey && raw.trim()) {
        content[field.otherKey] = raw.trim();
      }
      continue;
    }
    const raw = await ctx.ui.input(
      field.label,
      field.defaultValue !== undefined ? String(field.defaultValue) : undefined,
      signal ? { signal } : undefined
    );
    if (raw === undefined) return { action: "cancel" };
    const validated = validateScalarAnswer(
      {
        kind: field.kind === "number" ? "number" : "text",
        required: field.required,
        integer: field.integer,
        minimum: field.minimum,
        maximum: field.maximum,
        minLength: field.minLength,
        maxLength: field.maxLength,
      },
      raw
    );
    if (!validated.ok) return { action: "cancel" };
    if (validated.value !== undefined) content[field.key] = validated.value;
  }
  return { action: "accept", content };
}

/**
 * Handle an ACP `elicitation/create` server request in Pi.
 * Returns `{ action: "cancel" }` outside interactive environments or on abort.
 */
export async function handleElicitationRequest(
  request: ElicitationRequest,
  ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui">,
  signal?: AbortSignal
): Promise<ElicitationResponse> {
  if (!ctx.hasUI || signal?.aborted) return { action: "cancel" };

  if (request.mode === "url" || (!request.requestedSchema && request.url)) {
    return promptUrlElicitation(request, ctx as ExtensionContext, signal);
  }

  const fields = parseElicitationFields(request);
  if (fields.length === 0) {
    const message = sanitizeToolText(request.message?.trim() || "Antigravity requests confirmation.");
    const ok = await ctx.ui.confirm("Antigravity", message, signal ? { signal } : undefined);
    return ok ? { action: "accept", content: {} } : { action: "decline" };
  }

  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    return promptFieldsSequential(fields, ctx as ExtensionContext, signal);
  }

  const title = sanitizeToolText(request.message?.trim() || "Antigravity question");
  const summary = fields[0]?.label ? `Antigravity question: ${fields[0].label}` : "Antigravity question";

  return ctx.ui.custom<ElicitationResponse>(
    (tui, theme, _kb, done) => {
      let settled = false;
      const finish = (response: ElicitationResponse) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        done(response);
      };
      const onAbort = () => finish({ action: "cancel" });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) finish({ action: "cancel" });

      return new QuestionnaireComponent(
        tui,
        theme,
        toQuestionnaireItems(fields),
        (result: QuestionnaireResult | undefined) => {
          if (!result || result.cancelled) {
            finish({ action: "cancel" });
            return;
          }
          finish({
            action: "accept",
            content: buildContentFromAnswers(fields, result.answers),
          });
        },
        { title, allowCustom: false }
      );
    },
    { blocked: { kind: "question", message: summary } }
  );
}
