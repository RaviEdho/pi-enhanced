/**
 * Animated "working" row for pipe-mode turns.
 *
 * Pi only shows its built-in working loader on `turn_start`, and pipe mode
 * never starts a turn — Pi's agent is deliberately never invoked. So the
 * spinner is supplied as an extension widget instead, using Pi's own `Loader`
 * component so the animation and styling match native output.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CancellableLoader, type Component, type TUI } from "@earendil-works/pi-tui";

type Theme = ExtensionCommandContext["ui"]["theme"];

export class PipeLoader implements Component {
  private readonly loader: CancellableLoader;

  constructor(
    tui: TUI,
    theme: Theme,
    message: string,
    onAbort?: () => void
  ) {
    const accent = (text: string) => (theme?.fg ? theme.fg("accent", text) : text);
    const muted = (text: string) => (theme?.fg ? theme.fg("muted", text) : text);
    this.loader = new CancellableLoader(tui, accent, muted, message);
    if (onAbort) this.loader.onAbort = onAbort;
    this.loader.start();
  }

  /** Whether the user pressed Escape on this row. */
  get aborted(): boolean {
    return this.loader.aborted;
  }

  setMessage(message: string): void {
    this.loader.setMessage(message);
  }

  invalidate(): void {
    this.loader.invalidate();
  }

  render(width: number): string[] {
    return this.loader.render(width);
  }

  handleInput(data: string): void {
    this.loader.handleInput(data);
  }

  dispose(): void {
    this.loader.dispose();
  }
}
