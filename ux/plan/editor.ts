import { stripVTControlCharacters } from "node:util";
import {
  CustomEditor,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { clampEffort, isAgyModel, loadCachedModels } from "../../tools/antigravity/catalog.ts";
import { currentPipeEffort } from "../../tools/antigravity/pipe-state.ts";
import { PlanModeManager } from "./manager.ts";

type EditorStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
const TRAILING_BORDER = "──";
const STATUS_PREFIX = "── ";
const STATUS_BORDER_WIDTH = STATUS_PREFIX.length + " ──".length;

/** Compact only Pi Enhanced's known telemetry format, not arbitrary loader messages. */
function workingVariants(message: string): string[] | undefined {
  if (message === "Working") return [""];
  const match = /^Working \((\d+[hms](?: \d+[ms])*)(?: · (↑[\d.kM]+(?: ↓[\d.kM]+)?|↓[\d.kM]+))?(?: · (TTFT [\d.]+m?s))?(?: · ([\d.]+ tps(?: e2e)?))?\)$/.exec(message);
  if (!match) return;
  const [, elapsed, tokens = "", ttft, rate] = match;
  const output = tokens.startsWith("↓") ? tokens : tokens.split(" ")[1];
  const counts = [elapsed, tokens].filter(Boolean).join(" · ");
  return [
    [counts, ttft, rate].filter(Boolean).join(" · "),
    [counts, rate].filter(Boolean).join(" · "),
    counts,
    [elapsed, output].filter(Boolean).join(" · "),
    elapsed,
    "",
  ];
}

function renderTitle(name: string, width: number): string {
  // Pi's truncator can insert SGR resets around the ellipsis. The title must
  // be plain text before the editor applies the current border color.
  const title = stripVTControlCharacters(truncateToWidth(name, width - 2 - TRAILING_BORDER.length, "…"));
  return title && title !== "…" ? ` ${title} ${TRAILING_BORDER}` : "";
}

function effectiveThinkingLevel(ctx: ExtensionContext | undefined): string {
  // Pi invalidates the extension ctx after a session replacement or reload, and
  // every property access on it then throws. This getter also runs from the
  // working spinner's animation timer, so it must never propagate that error.
  let model: unknown;
  let raw: string | undefined;
  try {
    model = ctx?.model;
    raw = ctx?.thinkingLevel;
  } catch {
    model = undefined;
  }
  if (isAgyModel(model as ExtensionContext["model"])) {
    const active = currentPipeEffort();
    if (active) return active;
    const entry = loadCachedModels()?.find((m) => m.id === (model as { id?: string } | undefined)?.id);
    return clampEffort(raw || "off", entry?.efforts) ?? raw ?? "off";
  }
  return raw || lastThinkingLevel || "off";
}

function resolveThinkingBorderColor(level: string): ((s: string) => string) | undefined {
  const globals = globalThis as Record<symbol, { getThinkingBorderColor?: (lvl: string) => (s: string) => string } | undefined>;
  const theme =
    globals[Symbol.for("@earendil-works/pi-coding-agent:theme")] ??
    globals[Symbol.for("@mariozechner/pi-coding-agent:theme")];
  if (typeof theme?.getThinkingBorderColor === "function") {
    try {
      return theme.getThinkingBorderColor(level);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Last thinking level observed on a live ctx. Used only after that ctx went
 * stale, so the border keeps its last color instead of throwing.
 */
let lastThinkingLevel: string | undefined;

function rememberThinkingLevel(level: string): void {
  lastThinkingLevel = level;
}

/** Preserve Pi's editor controls and spinner, with responsive top-border labels. */
export class PlanModeEditor extends CustomEditor {
  private _nativeBorderColor?: (s: string) => string;
  private ctx?: ExtensionContext;
  private unsubscribeMode: () => void;
  private status: EditorStatus;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    ctx?: ExtensionContext
  ) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.ctx = ctx;

    // Cache initial border color function
    this._nativeBorderColor = this.borderColor;

    // Dynamically intercept borderColor property so both border drawing
    // and working status indicator ("⠏ Working (...)") stay consistent:
    // - Plan mode uses the Plan Mode palette (clamped for Antigravity models)
    // - Bash mode (`!…`) keeps Pi's bashMode border color
    // - Otherwise, compute from the live theme and effective thinking level so
    //   stale `defaultEditor.borderColor` copies on editor swaps and unclamped
    //   levels on virtual Antigravity models never produce a wrong/two-tone border.
    Object.defineProperty(this, "borderColor", {
      get: () => {
        let thinking = "off";
        try {
          thinking = effectiveThinkingLevel(this.ctx);
          rememberThinkingLevel(thinking);
        } catch {
          thinking = lastThinkingLevel ?? "off";
        }
        if (PlanModeManager.getInstance().isEnabled()) {
          return (s: string) => PlanModeManager.getInstance().formatPlanText(s, thinking);
        }
        if (this.getText().trimStart().startsWith("!")) {
          return this._nativeBorderColor || ((s: string) => s);
        }
        if (this.ctx) {
          const themed = resolveThinkingBorderColor(thinking);
          if (themed) return themed;
        }
        return this._nativeBorderColor || ((s: string) => s);
      },
      set: (fn: (s: string) => string) => {
        this._nativeBorderColor = fn;
      },
      configurable: true,
      enumerable: true,
    });

    // Immediately re-render when switching between Plan and Implement mode
    this.unsubscribeMode = PlanModeManager.getInstance().onModeChange(() => {
      tui.requestRender();
    });
  }

  dispose(): void {
    this.unsubscribeMode();
  }

  override setWorkingStatusIndicator(indicator: EditorStatus): void {
    super.setWorkingStatusIndicator(indicator);
    this.status = indicator;
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (width <= 0) return "";
    // Renders on every frame; the ctx throws once Pi invalidated it.
    let sessionName = "";
    try {
      sessionName = this.ctx?.sessionManager?.getSessionName?.() ?? "";
    } catch {
      sessionName = "";
    }
    const name = stripVTControlCharacters(sessionName)
      .replace(/[\r\n\t]+/g, " ").trim();
    const overflow = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : "";
    const indicator = this.status;
    const spinner = indicator?.renderSpinnerInBorder(width) ?? "";
    const spinnerWidth = visibleWidth(spinner);
    // The native loader wraps at its render width; measure its first line
    // before allocating space to the title. Telemetry fits within 128 cells.
    let status = indicator?.renderInBorder(Math.max(width, spinnerWidth + 128)) ?? "";
    if (!indicator || !visibleWidth(status)) {
      const title = renderTitle(name, width - Math.max(3, visibleWidth(overflow) + 2));
      return super.renderTopBorder(width - visibleWidth(title), hiddenLineCount) + this.borderColor(title);
    }

    let hint = overflow;
    if (visibleWidth(hint) + spinnerWidth + 1 > width) hint = hiddenLineCount > 0 ? ` ↑${hiddenLineCount}` : "";
    if (visibleWidth(hint) + spinnerWidth + 1 > width) hint = "";
    const statusSpace = width - visibleWidth(hint);
    const normalSpace = statusSpace - STATUS_BORDER_WIDTH;
    const titleWidth = name ? visibleWidth(name) + 2 + TRAILING_BORDER.length : 0;
    const indicatorText = stripVTControlCharacters(spinner);
    const plain = stripVTControlCharacters(status);
    const message = (indicatorText && plain.startsWith(indicatorText + " ") ? plain.slice(indicatorText.length + 1) : plain).trim();
    const withSpinner = (text: string) => text ? (spinnerWidth ? `${spinner} ` : "") + text : spinner;
    const isWorking = indicator.kind === "working";
    const variants = isWorking && (spinnerWidth || message !== "Working")
      ? workingVariants(message)?.map(withSpinner)
      : undefined;
    if (variants && visibleWidth(status) + titleWidth > normalSpace) status = variants[0];

    // Give the title only the space left after the full compact telemetry (or
    // the native status, including a waiting prompt) has been accounted for.
    const title = renderTitle(name, normalSpace - visibleWidth(status));
    if (visibleWidth(status) > statusSpace) {
      if (variants) {
        status = variants.find((variant) => visibleWidth(variant) <= statusSpace) ?? spinner;
      } else if (isWorking && message === "Waiting for your response…") {
        status = ["Waiting for reply…", "Waiting…", "Wait"].map(withSpinner)
          .find((variant) => visibleWidth(variant) <= statusSpace) ?? spinner;
      } else {
        status = spinnerWidth && statusSpace <= spinnerWidth + 1 ? spinner : truncateToWidth(status, statusSpace, "…");
      }
    }

    const remaining = statusSpace - visibleWidth(status) - visibleWidth(title);
    const prefix = remaining >= STATUS_BORDER_WIDTH && visibleWidth(status) ? STATUS_PREFIX : "";
    const fillWidth = remaining - visibleWidth(prefix);
    const fill = fillWidth > 0 && visibleWidth(status) ? ` ${"─".repeat(fillWidth - 1)}` : "─".repeat(fillWidth);
    const suffix = fill + hint + title;
    // Reuse the current editor color rather than the loader's cached ANSI.
    // Leave native retry/compaction colors alone.
    if (isWorking) return this.borderColor(prefix + stripVTControlCharacters(status) + suffix);
    return this.borderColor(prefix) + status + this.borderColor(suffix);
  }
}
