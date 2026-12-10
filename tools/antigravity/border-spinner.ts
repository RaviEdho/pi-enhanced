/**
 * Embedded "working" spinner for Antigravity pipe-mode turns.
 *
 * Pi's native spinner lives in the editor's top border and is driven by the
 * private `InteractiveMode` instance, which an extension cannot reach: `ctx.ui`
 * is a `Proxy` over the `TUI`, and `TuiBase extends Container` with no back
 * reference. What *is* public is the editor factory plus `CustomEditor`, whose
 * `embedWorkingStatus` renders a spinner in that same top border.
 *
 * So this installs a `CustomEditor` for the duration of a turn, hands it a
 * `StatusIndicator`-shaped object, and restores the user's own editor after.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { Loader, type Component, type TUI } from "@earendil-works/pi-tui";
import { PlanModeManager } from "../../ux/plan/manager.js";
import { clampEffort, loadCachedModels } from "./catalog.js";
import { currentPipeEffort } from "./pipe.js";

type EditorTheme = Parameters<NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>>[1];
type Keybindings = Parameters<NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>>[2];
type EditorLike = ReturnType<NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>>;

/**
 * The theme's thinking-level color function, mirroring
 * `theme.getThinkingBorderColor(level)` in Pi. Falls back to no coloring when
 * the theme or level is unavailable.
 */
const THINKING_TOKENS = [
  "thinkingOff",
  "thinkingMinimal",
  "thinkingLow",
  "thinkingMedium",
  "thinkingHigh",
  "thinkingXhigh",
  "thinkingMax",
] as const;

/**
 * The theme's thinking-level color function.
 *
 * The editor factory hands us an `EditorTheme` (`{ borderColor, selectList }`),
 * not the full `Theme`, so `getThinkingBorderColor` is usually absent. The
 * process-wide `Theme` instance is the reliable source and is what the editor
 * border itself uses.
 */
function resolveThinkingColor(theme: EditorTheme, level?: string): (text: string) => string {
  const candidates = [theme as unknown as ThemeLike, globalTheme()];

  for (const candidate of candidates) {
    if (typeof candidate?.getThinkingBorderColor === "function") {
      try {
        return candidate.getThinkingBorderColor(level || "off");
      } catch {
        // Try the next candidate.
      }
    }
    if (typeof candidate?.fg === "function") {
      const token = thinkingToken(level);
      if (token) return (text: string) => candidate.fg!(token, text);
    }
  }
  return (text: string) => text;
}

interface ThemeLike {
  getThinkingBorderColor?: (lvl: string) => (text: string) => string;
  fg?: (token: string, text: string) => string;
}

/**
 * The live, process-wide theme.
 *
 * Pi keeps one instance on `globalThis` under a fixed symbol so every bundled
 * module copy (node and jiti) resolves the same theme. That is the object
 * carrying `thinkingLow`/`thinkingHigh`/… — the editor factory only supplies
 * `{ borderColor, selectList }`.
 */
function globalTheme(): ThemeLike | undefined {
  const globals = globalThis as Record<symbol, ThemeLike | undefined>;
  // Current key first, then the legacy key for older bundles.
  for (const key of [
    Symbol.for("@earendil-works/pi-coding-agent:theme"),
    Symbol.for("@mariozechner/pi-coding-agent:theme"),
  ]) {
    const found = globals[key];
    if (found) return found;
  }
  return undefined;
}

/** Maps a thinking level to its theme token, e.g. `low` → `thinkingLow`. */
function thinkingToken(level?: string): (typeof THINKING_TOKENS)[number] | undefined {
  const wanted = `thinking${capitalize(level || "off")}`;
  return THINKING_TOKENS.find((token) => token === wanted);
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);
}

/** Effective thinking level for an Antigravity turn, clamped to the model's catalog. */
function effectiveEffort(ctx: ExtensionContext): string | undefined {
  const active = currentPipeEffort();
  if (active) return active;
  // Pi invalidates the extension ctx once its session is replaced or reloaded;
  // every property access on it then throws. The animation timer may still
  // tick before the spinner is torn down, so fall back to the level last seen.
  const thinking = readThinkingLevel(ctx);
  const entry = loadCachedModels()?.find((m) => m.id === readModelId(ctx));
  // Unsupported selections collapse to a level the agent can run; the raw
  // value is only used when no Antigravity model is resolvable.
  return clampEffort(thinking, entry?.efforts) ?? thinking;
}

let lastKnownThinkingLevel: string | undefined;

/** `ctx.thinkingLevel` that never throws after the ctx went stale. */
function readThinkingLevel(ctx: ExtensionContext): string | undefined {
  try {
    lastKnownThinkingLevel = ctx.thinkingLevel;
  } catch {
    // Stale ctx: reuse the last value read while the session was live.
  }
  return lastKnownThinkingLevel;
}

function readModelId(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.model?.id;
  } catch {
    return undefined;
  }
}

/**
 * What `CustomEditor.renderTopBorder` calls on its indicator:
 * `renderInBorder(width)` plus `renderSpinnerInBorder(width)` for narrow widths.
 */
export class BorderSpinner implements Component {
  /** Matches Pi's WorkingStatusIndicator kind so PlanModeEditor reuses editor.borderColor. */
  readonly kind = "working" as const;
  private readonly loader: Loader;
  private message = "";
  private readonly readColor: () => (text: string) => string;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    message: string,
    /**
     * Current thinking level or border-color function; callbacks follow live
     * changes without reinstalling the spinner.
     */
    levelOrColor?: string | (() => string | undefined),
    borderColorFn?: () => (text: string) => string
  ) {
    this.readLevel = typeof levelOrColor === "function" ? levelOrColor : () => levelOrColor;
    this.readColor = borderColorFn ?? (() => resolveThinkingColor(theme, this.readLevel()));
    const colorFn = (text: string) => {
      // Runs on every animation frame (~12/s). A stale ctx, a disposed
      // editor, or a theme lookup must never surface as an uncaught
      // exception from a timer callback, which would take Pi down.
      try {
        return this.readColor()(text);
      } catch {
        return text;
      }
    };
    this.loader = new Loader(tui, colorFn, colorFn, message);
    this.message = message;
    this.lastLevel = this.readLevel();
    this.loader.start();
  }

  /** Re-render when the thinking level changed since the last frame. */
  private syncLevel(): void {
    const next = this.readLevel();
    if (next === this.lastLevel) return;
    this.lastLevel = next;
    // Loader applies its color functions in updateDisplay(), which otherwise
    // only runs on animation frames.
    this.loader.setMessage(this.message);
  }

  private readLevel: () => string | undefined;
  private lastLevel: string | undefined;

  setMessage(message: string): void {
    this.message = message;
    this.loader.setMessage(message);
  }

  /** Rendered inside the top border by `CustomEditor`. */
  renderInBorder(width: number): string {
    this.syncLevel();
    // `Loader.render` returns a leading empty line, then the spinner row.
    const lines = this.loader.render(Math.max(1, width));
    const line = lines.find((candidate) => candidate.trim().length > 0) ?? "";
    return line.trim();
  }

  /** Compact form used when the border is narrow. */
  renderSpinnerInBorder(width: number): string {
    const text = this.renderInBorder(width);
    // Keep only the leading spinner glyph.
    return text.split(" ")[0] ?? "";
  }

  render(width: number): readonly string[] {
    return this.loader.render(width);
  }

  invalidate(): void {
    this.loader.invalidate();
  }

  dispose(): void {
    this.loader.stop();
  }
}

type EditorStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

type BorderColorEditor = EditorLike & {
  borderColor?: (text: string) => string;
  setWorkingStatusIndicator?: (indicator: EditorStatus) => void;
};

/**
 * Intercept `borderColor` on the turn's editor instance so both top and bottom
 * borders match the clamped Antigravity effort without mutating Pi's session
 * thinking level or persisted defaults.
 *
 * Also bypasses InteractiveMode.setCustomEditorComponent()'s unconditional
 * `newEditor.borderColor = this.defaultEditor.borderColor` copy, which otherwise
 * copies a stale border color captured on `defaultEditor` before a custom editor
 * (such as PlanModeEditor) was installed.
 */
function attachBorderColorClamp(
  editor: BorderColorEditor,
  theme: EditorTheme,
  readLevel: () => string | undefined
): void {
  let nativeBorderColor: ((text: string) => string) | undefined = editor.borderColor;
  Object.defineProperty(editor, "borderColor", {
    get: () => {
      if (PlanModeManager.getInstance().isEnabled()) {
        const level = readLevel() || "off";
        return (text: string) => PlanModeManager.getInstance().formatPlanText(text, level);
      }
      if (editor.getText().trimStart().startsWith("!")) {
        return nativeBorderColor ?? ((text: string) => text);
      }
      const level = readLevel();
      if (level) return resolveThinkingColor(theme, level);
      return nativeBorderColor ?? ((text: string) => text);
    },
    set: (fn: (text: string) => string) => {
      nativeBorderColor = fn;
    },
    configurable: true,
    enumerable: true,
  });
}

let installed: {
  editor: BorderColorEditor;
  spinner: BorderSpinner;
  previous: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
} | undefined;

/**
 * Show the working spinner in the editor's top border.
 * Returns false when the editor surface is unavailable (print/json modes).
 */
export function showBorderSpinner(
  ctx: ExtensionContext,
  onEditorCreated?: (editor: EditorLike) => void,
  initialMessage = "Working"
): boolean {
  if (!ctx.hasUI || installed) return installed !== undefined;
  try {
    const previous = ctx.ui.getEditorComponent?.();
    let editor: BorderColorEditor | undefined;
    let spinner: BorderSpinner | undefined;

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      // Reuse the user's previous custom editor (e.g. PlanModeEditor) when it
      // supports embedded working status so session titles, Plan Mode borders,
      // and custom editor behavior stay intact during the turn.
      const prevEditor = previous ? (previous(tui, theme, keybindings) as BorderColorEditor) : undefined;
      let activeEditor: BorderColorEditor;
      if (prevEditor && typeof prevEditor.setWorkingStatusIndicator === "function") {
        activeEditor = prevEditor;
      } else {
        const fallback = new CustomEditor(tui, theme, keybindings as Keybindings, {
          embedWorkingStatus: true,
        });
        attachBorderColorClamp(fallback, theme as EditorTheme, () => effectiveEffort(ctx));
        activeEditor = fallback;
      }
      editor = activeEditor;

      const readLevel = () => effectiveEffort(ctx);
      spinner = new BorderSpinner(
        tui,
        theme as EditorTheme,
        initialMessage,
        readLevel,
        () => activeEditor.borderColor ?? resolveThinkingColor(theme as EditorTheme, readLevel())
      );
      activeEditor.setWorkingStatusIndicator?.(spinner as unknown as EditorStatus);
      onEditorCreated?.(activeEditor);
      return activeEditor;
    });

    if (!editor || !spinner) return false;
    installed = { editor, spinner, previous };
    return true;
  } catch {
    return false;
  }
}

/** Update the spinner text while the turn runs. */
export function setBorderSpinnerMessage(message: string): void {
  if (!installed) return;
  try {
    installed.spinner.setMessage(message);
    installed.editor.invalidate();
  } catch {
    // Best-effort.
  }
}

/** Remove the spinner and restore the editor the user had. */
export function hideBorderSpinner(ctx: ExtensionContext): void {
  if (!installed) return;
  const { previous } = installed;
  disposeInstalledSpinner();
  try {
    ctx.ui.setEditorComponent(previous ?? undefined);
  } catch {
    // Best-effort.
  }
}

/**
 * Stop the spinner without touching the extension ctx.
 *
 * Pi invalidates the ctx during session replacement (`/new`, `/resume`,
 * `/fork`, `/reload`), after which even `ctx.ui` throws. The spinner's
 * animation timer must be stopped *before* that happens, because it keeps
 * reading the editor's border color (and through it `ctx.thinkingLevel`) on
 * every frame. The replacement session installs its own editor, so the
 * editor restore is intentionally skipped here.
 */
export function disposeInstalledSpinner(): void {
  if (!installed) return;
  const { editor, spinner } = installed;
  installed = undefined;
  try {
    editor.setWorkingStatusIndicator?.(undefined);
  } catch {
    // Best-effort.
  }
  try {
    spinner.dispose();
  } catch {
    // Best-effort.
  }
}
