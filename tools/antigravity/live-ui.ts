/**
 * Capture Pi's live TUI and optional InteractiveMode instance.
 *
 * The documented extension API has no accessor for either. `setWidget`'s factory
 * receives the TUI that `InteractiveMode` owns, and that TUI keeps a back
 * reference to `InteractiveMode` — which holds the investigation targets:
 * `showStatusIndicator()`, `clearStatusIndicator(kind)`, `statusContainer`,
 * and `session.isStreaming`.
 *
 * Everything here is best-effort: the methods are private/undocumented, so each
 * use is feature-detected and falls back to the documented widget loader.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

/** The InteractiveMode surface we rely on. All optional. */
interface InteractiveModeHandle {
  /** Builds and shows Pi's own `WorkingStatusIndicator` (the native spinner). */
  showWorkingStatusIndicator?: () => void;
  /** Focus target used to decide whether the spinner embeds in the editor border. */
  editor?: unknown;
  defaultEditor?: { setWorkingStatusIndicator?: (indicator: unknown) => void };
  showStatusIndicator?: (indicator: unknown) => void;
  clearStatusIndicator?: (kind?: string) => void;
  statusContainer?: { children: unknown[] };
  session?: { isStreaming?: boolean };
  workingMessage?: string;
  ui?: { requestRender: () => void };
}

let uiContext: ExtensionContext["ui"] | undefined;
let tui: TUI | undefined;
let mode: InteractiveModeHandle | undefined;
let probing = false;

export function setUiContext(ui: ExtensionContext["ui"] | undefined): void {
  uiContext = ui;
}

const deferredTui = {
  requestRender() {
    if (tui) tui.requestRender();
    else uiContext?.setStatus("antigravity:live", undefined);
  },
} as unknown as TUI;

/** The live TUI, or a lazy proxy that repaints once the TUI is captured. */
export function activeTui(): TUI {
  return tui ?? deferredTui;
}

export function getMode(): InteractiveModeHandle | undefined {
  return mode;
}

/** Whether driving Pi's own status indicator is possible. */
export function canDriveStatusIndicator(): boolean {
  return typeof mode?.showWorkingStatusIndicator === "function";
}

/**
 * Resolve the TUI and its InteractiveMode. Cheap after the first success; a
 * no-op when no UI exists (print/json modes).
 */
export function ensureTuiProbed(ctx: ExtensionContext): void {
  if (tui && mode) return;
  if (probing || !ctx.hasUI) return;
  probing = true;
  try {
    ctx.ui.setWidget("antigravity:probe", (candidate: TUI) => {
      tui = candidate;
      const parent = (candidate as unknown as { parent?: InteractiveModeHandle }).parent;
      if (parent) mode = parent;
      return { render: () => [], invalidate() {}, dispose() {} } as Component;
    });
  } catch {
    // Leave undefined; callers fall back.
  } finally {
    probing = false;
  }
}

/** Ask Pi to repaint the transcript. */
export function repaint(): void {
  if (tui) {
    tui.requestRender();
    return;
  }
  if (uiContext) {
    // setStatus with no text is the documented render nudge.
    uiContext.setStatus("antigravity:live", undefined);
  }
}


