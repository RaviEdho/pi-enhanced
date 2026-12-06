/**
 * ACP `elicitation/create` handler for Antigravity (`ask_question`, forms, URLs).
 *
 * Translates ACP elicitation requests into Pi's native TUI dialogs (or
 * `select`/`input`/`confirm` outside the TUI). Never auto-accepts when no UI
 * is available or when aborted.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ExtensionSelectorComponent } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { DialogFrame } from "../../ux/dialog.js";
import { formatNativeKeyHint } from "../../ux/context/format.js";
import { sanitizeToolText } from "./tool-components.js";
import type {
  ElicitationOption,
  ElicitationPropertySchema,
  ElicitationRequest,
  ElicitationResponse,
} from "./types.js";

type Theme = ExtensionContext["ui"]["theme"];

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

function validateScalarInput(
  field: ElicitationField,
  raw: string
): { ok: true; value?: unknown } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (field.required) return { ok: false, error: "This field is required." };
    return { ok: true, value: undefined };
  }
  if (field.kind === "number") {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return { ok: false, error: "Enter a valid number." };
    if (field.integer && !Number.isInteger(num)) return { ok: false, error: "Enter a whole number." };
    if (field.minimum !== undefined && num < field.minimum) {
      return { ok: false, error: `Must be at least ${field.minimum}.` };
    }
    if (field.maximum !== undefined && num > field.maximum) {
      return { ok: false, error: `Must be at most ${field.maximum}.` };
    }
    return { ok: true, value: num };
  }
  if (field.minLength !== undefined && trimmed.length < field.minLength) {
    return { ok: false, error: `Must be at least ${field.minLength} characters.` };
  }
  if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
    return { ok: false, error: `Must be at most ${field.maxLength} characters.` };
  }
  return { ok: true, value: trimmed };
}

interface FieldState {
  field: ElicitationField;
  highlightedIndex: number;
  selectedSingleIndex: number | null;
  selectedMultiIndices: Set<number>;
  selectedBoolean?: boolean;
  input: Input;
  answered: boolean;
  error?: string;
}

function createFieldState(field: ElicitationField, theme: Theme): FieldState {
  const placeholder =
    field.kind === "number"
      ? "Enter a number..."
      : field.otherKey
        ? CUSTOM_OPTION_LABEL
        : "Type your answer...";
  const input = new Input({
    placeholder,
    placeholderStyle: (text) => theme.fg("dim", text),
  });
  if (
    (field.kind === "text" || field.kind === "number") &&
    field.defaultValue !== undefined &&
    field.defaultValue !== null
  ) {
    input.setValue(String(field.defaultValue));
  }
  let highlightedIndex = 0;
  let selectedBoolean: boolean | undefined;
  if (field.kind === "boolean" && typeof field.defaultValue === "boolean") {
    selectedBoolean = field.defaultValue;
    highlightedIndex = field.defaultValue ? 0 : 1;
  }
  return {
    field,
    highlightedIndex,
    selectedSingleIndex: null,
    selectedMultiIndices: new Set<number>(),
    selectedBoolean,
    input,
    answered: false,
  };
}

function rowCountFor(state: FieldState): number {
  const { field } = state;
  if (field.kind === "boolean") return 2;
  if (field.kind === "single" || field.kind === "multi") {
    return field.options.length + (field.otherKey ? 1 : 0);
  }
  return 0;
}

function isOnCustomRow(state: FieldState): boolean {
  const { field } = state;
  return Boolean(
    field.otherKey &&
      (field.kind === "single" || field.kind === "multi") &&
      state.highlightedIndex === field.options.length
  );
}

function buildContentFromStates(states: readonly FieldState[]): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const state of states) {
    const { field } = state;
    if (!state.answered) continue;

    if (field.kind === "single") {
      const custom = state.input.getValue().trim();
      if (field.otherKey && state.selectedSingleIndex === field.options.length && custom) {
        content[field.otherKey] = custom;
      } else if (state.selectedSingleIndex !== null && field.options[state.selectedSingleIndex]) {
        content[field.key] = field.options[state.selectedSingleIndex]!.value;
      }
      continue;
    }

    if (field.kind === "multi") {
      const chosen = [...state.selectedMultiIndices]
        .sort((a, b) => a - b)
        .map((idx) => field.options[idx]?.value)
        .filter((v): v is string | number | boolean => v !== undefined);
      if (chosen.length > 0) {
        content[field.key] = chosen;
      }
      const custom = state.input.getValue().trim();
      if (field.otherKey && custom) {
        content[field.otherKey] = custom;
      }
      continue;
    }

    if (field.kind === "boolean" && state.selectedBoolean !== undefined) {
      content[field.key] = state.selectedBoolean;
      continue;
    }

    const parsed = validateScalarInput(field, state.input.getValue());
    if (parsed.ok && parsed.value !== undefined) {
      content[field.key] = parsed.value;
    }
  }
  return content;
}

class ElicitationFormComponent implements Component, Focusable {
  public focused = false;
  private readonly frame: DialogFrame;
  private readonly states: FieldState[];
  private currentIndex = 0;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly title: string,
    fields: ElicitationField[],
    private readonly onDone: (response: ElicitationResponse) => void
  ) {
    this.frame = new DialogFrame(tui, theme);
    this.states = fields.map((field) => createFieldState(field, theme));
  }

  invalidate(): void {
    for (const st of this.states) st.input.invalidate();
  }

  private current(): FieldState {
    return this.states[this.currentIndex]!;
  }

  private advanceOrSubmit(): void {
    if (this.currentIndex < this.states.length - 1) {
      this.currentIndex += 1;
      this.frame.resetScroll();
      this.tui.requestRender();
      return;
    }
    this.onDone({ action: "accept", content: buildContentFromStates(this.states) });
  }

  private moveStep(delta: number): void {
    const next = Math.max(0, Math.min(this.states.length - 1, this.currentIndex + delta));
    if (next !== this.currentIndex) {
      this.currentIndex = next;
      this.frame.resetScroll();
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.frame.handleMouse(event);
  }

  handleInput(data: string): boolean {
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "esc") ||
      data === "\x1b" ||
      data === "\x03"
    ) {
      this.onDone({ action: "cancel" });
      return true;
    }

    if (this.frame.handleInput(data)) return true;

    const st = this.current();
    const { field } = st;
    st.error = undefined;

    // Text or number field: direct typing + Enter to confirm/advance
    if (field.kind === "text" || field.kind === "number") {
      if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
        const result = validateScalarInput(field, st.input.getValue());
        if (!result.ok) {
          st.error = result.error;
          this.tui.requestRender();
          return true;
        }
        st.answered = true;
        this.advanceOrSubmit();
        return true;
      }
      if (this.states.length > 1 && st.input.getValue().length === 0) {
        if (matchesKey(data, "left") || data === "\x1b[D") {
          this.moveStep(-1);
          return true;
        }
        if (matchesKey(data, "right") || data === "\x1b[C") {
          this.moveStep(1);
          return true;
        }
      }
      st.input.handleInput(data);
      this.tui.requestRender();
      return true;
    }

    const totalRows = rowCountFor(st);
    const onCustom = isOnCustomRow(st);

    if (matchesKey(data, "up") || data === "\x1b[A") {
      st.highlightedIndex = st.highlightedIndex > 0 ? st.highlightedIndex - 1 : totalRows - 1;
      this.tui.requestRender();
      return true;
    }

    if (matchesKey(data, "down") || data === "\x1b[B") {
      st.highlightedIndex = (st.highlightedIndex + 1) % totalRows;
      this.tui.requestRender();
      return true;
    }

    // Inline typing when focused on the custom-answer row
    if (onCustom) {
      if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
        const custom = st.input.getValue().trim();
        if (field.kind === "single") {
          if (!custom) {
            st.error = "Type a custom answer or select an option above.";
            this.tui.requestRender();
            return true;
          }
          st.selectedSingleIndex = field.options.length;
          st.answered = true;
          this.advanceOrSubmit();
          return true;
        }
        // Multi-select: Enter confirms toggled choices and/or typed custom text
        if (st.selectedMultiIndices.size === 0 && !custom && field.required) {
          st.error = "Select at least one option or enter a custom answer.";
          this.tui.requestRender();
          return true;
        }
        st.answered = true;
        this.advanceOrSubmit();
        return true;
      }
      if (this.states.length > 1 && st.input.getValue().length === 0) {
        if (matchesKey(data, "left") || data === "\x1b[D") {
          this.moveStep(-1);
          return true;
        }
        if (matchesKey(data, "right") || data === "\x1b[C") {
          this.moveStep(1);
          return true;
        }
      }
      st.input.handleInput(data);
      this.tui.requestRender();
      return true;
    }

    if (this.states.length > 1) {
      if (matchesKey(data, "left") || data === "\x1b[D") {
        this.moveStep(-1);
        return true;
      }
      if (matchesKey(data, "right") || data === "\x1b[C") {
        this.moveStep(1);
        return true;
      }
    }

    // Multi-select checkbox toggle with Space
    if (field.kind === "multi" && (data === " " || matchesKey(data, "space"))) {
      if (st.selectedMultiIndices.has(st.highlightedIndex)) {
        st.selectedMultiIndices.delete(st.highlightedIndex);
      } else {
        st.selectedMultiIndices.add(st.highlightedIndex);
      }
      this.tui.requestRender();
      return true;
    }

    if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
      if (field.kind === "boolean") {
        st.selectedBoolean = st.highlightedIndex === 0;
        st.answered = true;
        this.advanceOrSubmit();
        return true;
      }
      if (field.kind === "single") {
        st.selectedSingleIndex = st.highlightedIndex;
        st.answered = true;
        this.advanceOrSubmit();
        return true;
      }
      if (field.kind === "multi") {
        const custom = st.input.getValue().trim();
        if (st.selectedMultiIndices.size === 0 && !custom) {
          // Convenience: if user hits Enter without toggling Space on any box,
          // treat the highlighted option as selected unless field is optional.
          st.selectedMultiIndices.add(st.highlightedIndex);
        }
        st.answered = true;
        this.advanceOrSubmit();
        return true;
      }
    }

    return true;
  }

  render(width: number): string[] {
    const st = this.current();
    const { field } = st;
    const innerWidth = Math.max(20, width - 4);
    const content: string[] = [];

    for (const line of field.label.split(/\r?\n/)) {
      for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
        content.push(`  ${this.theme.fg("text", wrapped)}`);
      }
    }
    if (field.description) {
      for (const wrapped of wrapTextWithAnsi(field.description, innerWidth)) {
        content.push(`  ${this.theme.fg("muted", wrapped)}`);
      }
    }
    content.push("");

    const actions: string[] = [];
    let focusActionIndex: number | undefined;

    if (field.kind === "text" || field.kind === "number") {
      st.input.focused = this.focused;
      const inputLines = st.input.render(Math.max(16, innerWidth));
      for (const line of inputLines) actions.push(`  ${line}`);
      focusActionIndex = 0;
    } else if (field.kind === "boolean") {
      const labels = ["Yes", "No"];
      for (let i = 0; i < labels.length; i += 1) {
        const active = st.highlightedIndex === i;
        const cursor = active ? this.theme.fg("accent", "→ ") : "  ";
        const marker =
          st.answered && st.selectedBoolean === (i === 0) ? this.theme.fg("success", " ✔") : "";
        const label = active ? this.theme.fg("accent", labels[i]!) : this.theme.fg("text", labels[i]!);
        actions.push(`${cursor}${label}${marker}`);
        if (active) focusActionIndex = actions.length - 1;
      }
    } else {
      const totalRows = rowCountFor(st);
      for (let i = 0; i < totalRows; i += 1) {
        const active = st.highlightedIndex === i;
        const cursor = active ? this.theme.fg("accent", "→ ") : "  ";
        const isCustom = i === field.options.length;
        if (isCustom) {
          st.input.focused = this.focused && active;
          if (active) {
            const rendered = st.input.render(Math.max(16, innerWidth - 4));
            actions.push(`${cursor}${rendered[0] ?? ""}`);
          } else {
            const typed = st.input.getValue().trim();
            const label = typed ? `${CUSTOM_OPTION_LABEL} (${typed})` : CUSTOM_OPTION_LABEL;
            actions.push(`${cursor}${this.theme.fg("muted", label)}`);
          }
          if (active) focusActionIndex = actions.length - 1;
          continue;
        }

        const opt = field.options[i]!;
        let prefix = "";
        let suffix = "";
        if (field.kind === "multi") {
          const checked = st.selectedMultiIndices.has(i);
          prefix = checked ? `${this.theme.fg("accent", "[x]")} ` : `${this.theme.fg("dim", "[ ]")} `;
        } else if (st.answered && st.selectedSingleIndex === i) {
          suffix = this.theme.fg("success", " ✔");
        }
        const label = active ? this.theme.fg("accent", opt.label) : this.theme.fg("text", opt.label);
        actions.push(`${cursor}${prefix}${label}${suffix}`);
        if (active) focusActionIndex = actions.length - 1;
      }
    }

    if (st.error) {
      actions.push("");
      actions.push(`  ${this.theme.fg("error", st.error)}`);
    }

    const hints: string[] = [];
    if (field.kind === "multi") hints.push(formatNativeKeyHint(this.theme, "Space", "toggle"));
    hints.push(formatNativeKeyHint(this.theme, "Enter", this.currentIndex < this.states.length - 1 ? "next" : "submit"));
    if (this.states.length > 1) hints.push(formatNativeKeyHint(this.theme, "←/→", "question"));
    hints.push(formatNativeKeyHint(this.theme, "Esc", "cancel"));

    const metadata =
      this.states.length > 1 ? `Question ${this.currentIndex + 1} of ${this.states.length}` : undefined;

    return this.frame.render(width, {
      title: this.title,
      metadata,
      content,
      actions,
      actionFocusLine: focusActionIndex,
      hints,
    });
  }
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
    const validated = validateScalarInput(field, raw);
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

      return new ElicitationFormComponent(tui, theme, title, fields, finish);
    },
    { blocked: { kind: "question", message: summary } }
  );
}
