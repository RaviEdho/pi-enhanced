import {
  Input,
  matchesKey,
  wrapTextWithAnsi,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  normalizeQuestionnaireItem,
  validateScalarAnswer,
  type NormalizedQuestionnaireItem,
  type QuestionItem,
  type QuestionnaireChoice,
  type QuestionnaireItem,
  type SingleAnswerDetail,
} from "./types.ts";
import { DialogFrame } from "../../ux/dialog.ts";

const CUSTOM_CHOICE_LABEL = "Type custom answer...";

function wrapQuestion(text: string, width: number): string[] {
  return text.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
}

interface InternalQuestionState {
  item: NormalizedQuestionnaireItem;
  isChoiceMode: boolean;
  options: QuestionnaireChoice[];
  hasCustomRow: boolean;
  rowCount: number;
  highlightedIndex: number;
  answered: boolean;
  selectedOptionIndex: number | null;
  selectedMultiIndices: Set<number>;
  selectedText: string | null;
  selectedValues?: Array<string | number | boolean>;
  value?: unknown;
  customText?: string;
  isCustom: boolean;
  textInput: Input;
  customInput: Input;
  error?: string;
}

export interface QuestionnaireResult {
  answers: SingleAnswerDetail[];
  cancelled: boolean;
}

/**
 * Interactive multi-step question form component shared by `ask_user` and ACP elicitation.
 *
 * Supports:
 * - Single-select, multi-select (`Space` toggle), boolean (`Yes`/`No`), number/integer, and text inputs.
 * - Navigating next/back using Right (→) and Left (←) arrow keys without answering.
 * - Answering questions strictly via Enter.
 * - Instant typing on custom choice: arrow down to it and start typing immediately.
 * - Wrapped choice labels on narrow terminals with `→ ` on the first line of the highlighted option.
 */
export class QuestionnaireComponent implements Component, Focusable {
  public focused = false;
  private frame: DialogFrame;
  private renderedIndex = -1;
  private tui: TUI;
  private theme: any;
  private onDone: (result: QuestionnaireResult | undefined) => void;
  private states: InternalQuestionState[];
  private currentIndex: number;
  private allowCustom: boolean;
  private title: string;

  constructor(
    tui: TUI,
    theme: any,
    questions: Array<QuestionItem | QuestionnaireItem>,
    onDone: (result: QuestionnaireResult | undefined) => void,
    options?: {
      allowCustom?: boolean;
      title?: string;
    }
  ) {
    this.tui = tui;
    this.theme = theme;
    this.frame = new DialogFrame(tui, theme);
    this.onDone = onDone;
    this.allowCustom = options?.allowCustom ?? true;
    this.title = options?.title ?? "Ask User";
    this.currentIndex = 0;

    this.states = questions.map((rawItem) => {
      const item = normalizeQuestionnaireItem(rawItem, this.allowCustom);
      const isChoiceMode = item.kind === "single" || item.kind === "multi" || item.kind === "boolean";
      const opts = isChoiceMode ? [...item.choices] : [];
      const hasCustomRow = item.allowCustom && (item.kind === "single" || item.kind === "multi");
      const rowCount = opts.length + (hasCustomRow ? 1 : 0);

      const textPlaceholder = item.kind === "number"
        ? (item.placeholder || "Enter a number...")
        : (item.placeholder || "Type your response...");
      const textInput = new Input({
        placeholder: textPlaceholder,
        placeholderStyle: (text) => this.theme.fg("dim", text),
      });
      if (
        (item.kind === "text" || item.kind === "number") &&
        item.defaultValue !== undefined &&
        item.defaultValue !== null
      ) {
        const initial = String(item.defaultValue);
        textInput.setValue(initial);
        (textInput as any).cursor = initial.length;
      }

      const customInput = new Input({
        prompt: "",
        placeholder: item.placeholder || CUSTOM_CHOICE_LABEL,
        placeholderStyle: (text) => this.theme.fg("dim", text),
      });

      const highlightedIndex =
        item.kind === "boolean" && item.defaultValue === false ? 1 : 0;

      return {
        item,
        isChoiceMode,
        options: opts,
        hasCustomRow,
        rowCount,
        highlightedIndex,
        answered: false,
        selectedOptionIndex: null,
        selectedMultiIndices: new Set<number>(),
        selectedText: null,
        isCustom: false,
        textInput,
        customInput,
      };
    });
  }

  public invalidate(): void {
    for (const st of this.states) {
      st.textInput.invalidate();
      st.customInput.invalidate();
    }
  }

  private requestRender(): void {
    // Controls have their own viewport; question changes reset the body.
    this.tui.requestRender();
  }

  public handleInput(data: string): boolean {
    // 1. Cancellation / Dismissal (Esc, Ctrl+C)
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "esc") ||
      data === "\x1b" ||
      data === "\x03"
    ) {
      this.onDone(undefined);
      return true;
    }

    if (this.frame.handleInput(data)) return true;

    const total = this.states.length;
    // Question Form Input Handling
    const st = this.states[this.currentIndex];
    st.error = undefined;

    // Branch A: Choice Mode (single, multi, boolean)
    if (st.isChoiceMode) {
      const isCustomHighlighted = st.hasCustomRow && st.highlightedIndex === st.options.length;

      // When highlighted on the custom choice, allow immediate direct typing!
      if (isCustomHighlighted) {
        // Enter: confirm typed custom answer (plus any toggled multi choices)
        if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
          const trimmed = st.customInput.getValue().trim();
          if (st.item.kind === "multi") {
            if (st.selectedMultiIndices.size === 0 && !trimmed && (st.item.required || st.item.requireCustom)) {
              st.error = "Select at least one option or enter a custom answer.";
              this.requestRender();
              return true;
            }
            this.confirmMultiChoice(st, trimmed);
            this.advanceNextQuestion();
            return true;
          }

          if (!trimmed && (st.item.requireCustom || st.item.required)) {
            st.error = "Type a custom answer or select an option above.";
            this.requestRender();
            return true;
          }
          st.answered = true;
          st.selectedOptionIndex = st.options.length;
          st.selectedText = trimmed.length > 0 ? trimmed : "(Empty custom response)";
          st.customText = trimmed.length > 0 ? trimmed : undefined;
          st.value = st.customText;
          st.selectedValues = undefined;
          st.isCustom = true;

          this.advanceNextQuestion();
          return true;
        }

        // Up Arrow: move highlight up to standard choices
        if (matchesKey(data, "up") || data === "\x1b[A") {
          st.highlightedIndex = Math.max(0, st.highlightedIndex - 1);
          this.requestRender();
          return true;
        }

        // Left Arrow at beginning of custom text: navigate back to previous question without answering
        if (
          (matchesKey(data, "left") || data === "\x1b[D" || data === "\x1b[Z") &&
          ((st.customInput as any).cursor === 0)
        ) {
          if (this.currentIndex > 0) {
            this.currentIndex--;
            this.syncHighlightedChoice(this.currentIndex);
            this.requestRender();
            return true;
          }
          return true;
        }

        // Right Arrow at end of custom text: navigate forward to next question without answering
        if (
          (matchesKey(data, "right") || data === "\x1b[C" || data === "\t") &&
          ((st.customInput as any).cursor === st.customInput.getValue().length)
        ) {
          if (this.currentIndex < total - 1) {
            this.currentIndex++;
            this.syncHighlightedChoice(this.currentIndex);
            this.requestRender();
            return true;
          }
          return true;
        }

        // Immediately handle typing (printable characters, backspace, cursor movement)
        st.customInput.handleInput(data);
        this.requestRender();
        return true;
      }

      // Standard Choice Navigation (not on custom option)
      // Left Arrow: Navigate to previous question without answering
      if (matchesKey(data, "left") || data === "\x1b[D" || data === "\x1b[Z") {
        if (this.currentIndex > 0) {
          this.currentIndex--;
          this.syncHighlightedChoice(this.currentIndex);
          this.requestRender();
          return true;
        }
        return true;
      }

      // Right Arrow: Navigate to next question without answering
      if (matchesKey(data, "right") || data === "\x1b[C" || data === "\t") {
        if (this.currentIndex < total - 1) {
          this.currentIndex++;
          this.syncHighlightedChoice(this.currentIndex);
          this.requestRender();
          return true;
        }
        return true;
      }

      // Up / Down: Move highlighted choice
      if (matchesKey(data, "up") || data === "k") {
        st.highlightedIndex = Math.max(0, st.highlightedIndex - 1);
        this.requestRender();
        return true;
      }

      if (matchesKey(data, "down") || data === "j") {
        st.highlightedIndex = Math.min(st.rowCount - 1, st.highlightedIndex + 1);
        this.requestRender();
        return true;
      }

      // Multi-select checkbox toggle with Space
      if (
        st.item.kind === "multi" &&
        st.highlightedIndex < st.options.length &&
        (data === " " || matchesKey(data, "space"))
      ) {
        if (st.selectedMultiIndices.has(st.highlightedIndex)) {
          st.selectedMultiIndices.delete(st.highlightedIndex);
        } else {
          st.selectedMultiIndices.add(st.highlightedIndex);
        }
        this.requestRender();
        return true;
      }

      // Numeric shortcut: pressing 1..9 jumps to that choice
      if (data.length === 1 && data >= "1" && data <= "9") {
        const numIdx = parseInt(data, 10) - 1;
        if (numIdx >= 0 && numIdx < st.rowCount) {
          st.highlightedIndex = numIdx;
          this.requestRender();
          return true;
        }
      }

      // Enter: Confirm answer for choice / multi-select
      if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
        if (st.item.kind === "multi") {
          const trimmed = st.customInput.getValue().trim();
          if (st.selectedMultiIndices.size === 0 && !trimmed && st.highlightedIndex < st.options.length) {
            st.selectedMultiIndices.add(st.highlightedIndex);
          }
          this.confirmMultiChoice(st, trimmed);
          this.advanceNextQuestion();
          return true;
        }

        const chosen = st.options[st.highlightedIndex]!;
        st.answered = true;
        st.selectedOptionIndex = st.highlightedIndex;
        st.selectedText = chosen.label;
        st.value = chosen.value;
        st.selectedValues = [chosen.value];
        st.customText = undefined;
        st.isCustom = false;

        this.advanceNextQuestion();
        return true;
      }

      return false;
    }

    // Branch B: Freeform Text / Number Input Mode
    if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
      const raw = st.textInput.getValue();
      const trimmed = raw.trim();
      const hasConstraints =
        st.item.kind === "number" ||
        st.item.required ||
        st.item.minLength !== undefined ||
        st.item.maxLength !== undefined;

      if (hasConstraints) {
        const validated = validateScalarAnswer(
          {
            kind: st.item.kind === "number" ? "number" : "text",
            required: st.item.required,
            integer: st.item.integer,
            minimum: st.item.minimum,
            maximum: st.item.maximum,
            minLength: st.item.minLength,
            maxLength: st.item.maxLength,
          },
          raw
        );
        if (!validated.ok) {
          st.error = validated.error;
          this.requestRender();
          return true;
        }
        st.answered = true;
        st.value = validated.value;
        st.selectedText = validated.value !== undefined ? String(validated.value) : "(Empty response)";
      } else {
        st.answered = true;
        st.value = trimmed.length > 0 ? trimmed : undefined;
        st.selectedText = trimmed.length > 0 ? trimmed : "(Empty response)";
      }
      st.isCustom = false;

      this.advanceNextQuestion();
      return true;
    }

    // Left Arrow at beginning of input: Go back to previous question without answering
    if (
      (matchesKey(data, "left") || data === "\x1b[D" || data === "\x1b[Z") &&
      ((st.textInput as any).cursor === 0)
    ) {
      if (this.currentIndex > 0) {
        this.currentIndex--;
        this.syncHighlightedChoice(this.currentIndex);
        this.requestRender();
        return true;
      }
      return true;
    }

    // Right Arrow at end of input: Go to next question without answering
    if (
      (matchesKey(data, "right") || data === "\x1b[C" || data === "\t") &&
      ((st.textInput as any).cursor === st.textInput.getValue().length)
    ) {
      if (this.currentIndex < total - 1) {
        this.currentIndex++;
        this.syncHighlightedChoice(this.currentIndex);
        this.requestRender();
        return true;
      }
      return true;
    }

    // Delegate text typing, cursor movement, Kitty keys to Input component
    st.textInput.handleInput(data);
    this.requestRender();
    return true;
  }

  private confirmMultiChoice(st: InternalQuestionState, trimmedCustom: string): void {
    const chosenOptions = [...st.selectedMultiIndices]
      .sort((a, b) => a - b)
      .map((idx) => st.options[idx])
      .filter((opt): opt is QuestionnaireChoice => Boolean(opt));
    const labels = chosenOptions.map((opt) => opt.label);
    if (trimmedCustom) labels.push(`Custom: ${trimmedCustom}`);

    st.answered = true;
    st.selectedOptionIndex = null;
    st.selectedValues = chosenOptions.map((opt) => opt.value);
    st.customText = trimmedCustom || undefined;
    st.isCustom = Boolean(trimmedCustom);
    st.value = trimmedCustom
      ? [...st.selectedValues, trimmedCustom]
      : st.selectedValues;
    st.selectedText = labels.length > 0 ? labels.join(", ") : "(None selected)";
  }

  private advanceNextQuestion(): void {
    const total = this.states.length;
    if (this.currentIndex < total - 1) {
      this.currentIndex++;
      this.syncHighlightedChoice(this.currentIndex);
    } else {
      const answers: SingleAnswerDetail[] = this.states.map((st) => ({
        question: st.item.question,
        response: st.answered ? (st.selectedText ?? "") : "(skipped)",
        isChoice: st.isChoiceMode,
        isMulti: st.item.kind === "multi",
        isCustom: st.isCustom,
        value: st.answered ? st.value : undefined,
        selectedValues: st.answered ? st.selectedValues : undefined,
        customText: st.answered ? st.customText : undefined,
        cancelled: !st.answered,
      }));
      this.onDone({ answers, cancelled: false });
      return;
    }
    this.requestRender();
  }

  /**
   * If a question was previously answered, sync its highlight to the original choice.
   */
  private syncHighlightedChoice(index: number): void {
    if (index >= 0 && index < this.states.length) {
      const s = this.states[index];
      if (s.isChoiceMode && s.answered && s.selectedOptionIndex !== null) {
        s.highlightedIndex = s.selectedOptionIndex;
      }
    }
  }

  public handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.frame.handleMouse(event);
  }

  public render(width: number): string[] {
    const lines: string[] = [];
    const actions: string[] = [];
    const total = this.states.length;
    if (this.renderedIndex !== this.currentIndex) {
      this.frame.resetScroll();
      this.renderedIndex = this.currentIndex;
    }
    for (const st of this.states) {
      st.textInput.focused = false;
      st.customInput.focused = false;
    }

    // Wrap body and controls separately so paging never hides the active control.
    const appendTo = (target: string[]) =>
      (text: string, prefix: string, style: (text: string) => string, continuation = prefix) => {
        wrapQuestion(text, width - Math.max(visibleWidth(prefix), visibleWidth(continuation)))
          .forEach((line, index) => target.push(`${index === 0 ? prefix : continuation}${style(line)}`));
      };
    const append = appendTo(lines);
    const appendAction = appendTo(actions);
    const color = (token: string) => (text: string) => this.theme?.fg ? this.theme.fg(token, text) : text;
    let actionFocusLine: number | undefined;
    let actionFocusEndLine: number | undefined;

    if (total > 1) {
      const tabs = this.states.map((st, index) => {
        const label = `Q${index + 1} ${st.answered ? "●" : "○"}`;
        return this.currentIndex === index
          ? this.theme.fg("accent", this.theme.bold(`[ ${label} ]`))
          : this.theme.fg(st.answered ? "success" : "dim", label);
      });
      append(tabs.join("  "), "  ", (text) => text);
      lines.push("");
    }

    {
      const st = this.states[this.currentIndex];
      append(st.item.question, "  ", (text) => this.theme.fg("accent", this.theme.bold(text)));
      if (st.item.description) {
        append(st.item.description, "  ", color("muted"));
      }
      lines.push("");

      if (st.isChoiceMode) {
        const pointer = color("accent")("→ ");
        const baseIndent = " ".repeat(2 + visibleWidth(pointer));
        const multiIndent = " ".repeat(baseIndent.length + 4);
        const isMulti = st.item.kind === "multi";

        for (let index = 0; index < st.rowCount; index++) {
          const isSelected = index === st.highlightedIndex;
          const isCustomRow = st.hasCustomRow && index === st.options.length;
          const startLine = actions.length;

          if (isCustomRow) {
            if (isSelected) {
              st.customInput.focused = this.focused;
              actions.push(`  ${pointer}${st.customInput.render(Math.max(1, width - baseIndent.length))[0]}`);
            } else if (isMulti) {
              const typed = st.customInput.getValue().trim();
              const box = typed ? color("accent")("[x] ") : color("dim")("[ ] ");
              const label = typed ? `Custom answer: ${typed}` : CUSTOM_CHOICE_LABEL;
              appendAction(label, `${baseIndent}${box}`, typed ? (t) => t : color("muted"), multiIndent);
            } else {
              const typed = st.customInput.getValue().trim();
              const rawLabel = st.isCustom && st.selectedText
                ? `Custom answer: ${st.selectedText}`
                : typed
                  ? `Custom answer: ${typed}`
                  : CUSTOM_CHOICE_LABEL;
              const label = st.answered && st.selectedOptionIndex === index ? `${rawLabel} (selected)` : rawLabel;
              appendAction(label, baseIndent, (t) => t, baseIndent);
            }
          } else {
            const opt = st.options[index]!;
            const style = isSelected ? color("accent") : (text: string) => text;
            if (isMulti) {
              const checked = st.selectedMultiIndices.has(index);
              const box = checked ? color("accent")("[x] ") : color("dim")("[ ] ");
              const prefix = `${isSelected ? `  ${pointer}` : baseIndent}${box}`;
              appendAction(opt.label, prefix, style, multiIndent);
              if (opt.description) {
                appendAction(opt.description, multiIndent, color("muted"), multiIndent);
              }
            } else {
              const label = st.answered && st.selectedOptionIndex === index ? `${opt.label} (selected)` : opt.label;
              const prefix = isSelected ? `  ${pointer}` : baseIndent;
              appendAction(label, prefix, style, baseIndent);
              if (opt.description) {
                appendAction(opt.description, baseIndent, color("muted"), baseIndent);
              }
            }
          }

          if (isSelected) {
            actionFocusLine = startLine;
            actionFocusEndLine = actions.length - 1;
          }
        }
      } else {
        const promptHint = st.item.kind === "number"
          ? st.item.integer
            ? "Enter a whole number (press Enter to confirm):"
            : "Enter a number (press Enter to confirm):"
          : "Type your response (press Enter to confirm):";
        append(promptHint, "  ", color("muted"));
        lines.push("");
        st.textInput.focused = this.focused;
        actionFocusLine = actions.length;
        actions.push(...st.textInput.render(Math.max(1, width - 2)).map((line) => `  ${line}`));
        actionFocusEndLine = actions.length - 1;
        if (st.answered && st.selectedText) {
          lines.push("");
          append(`${this.theme.fg("dim", "Confirmed answer: ")}${this.theme.fg("success", `"${st.selectedText}"`)}`,
            "  ", (text) => text);
        }
      }

      if (st.error) {
        actions.push("");
        appendAction(st.error, "  ", color("error"), "  ");
        actionFocusEndLine = actions.length - 1;
      }
    }

    const active = this.states[this.currentIndex];
    const metadata = total > 1 || this.title === "Ask User"
      ? `Question ${this.currentIndex + 1} of ${total}`
      : undefined;
    return this.frame.render(width, {
      title: this.title,
      metadata,
      content: lines,
      actions,
      actionFocusLine,
      actionFocusEndLine,
      hints: [
        ...(active?.item.kind === "multi" ? ["Space toggle"] : []),
        ...(total > 1 ? ["←/→ navigate questions"] : []),
        ...(active?.isChoiceMode ? ["↑/↓ choose"] : []),
        "Enter confirm",
        "Esc cancel",
      ],
    });
  }
}
