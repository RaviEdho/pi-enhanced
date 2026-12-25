import type { QuotaBarMode } from "../settings/types.ts";

export interface ProgressBarTheme {
  fg(color: "error" | "warning" | "success" | "accent" | "dim", text: string): string;
}

const ANSI_FALLBACK: Record<"error" | "warning" | "success" | "accent" | "dim", string> = {
  error: "\x1b[31m",
  warning: "\x1b[33m",
  success: "\x1b[32m",
  accent: "\x1b[36m",
  dim: "\x1b[90m",
};

const ANSI_THEME: ProgressBarTheme = {
  fg: (color, text) => `${ANSI_FALLBACK[color]}${text}\x1b[0m`,
};

/**
 * Generates a proportional 10-block or custom-width progress bar with optional
 * elapsed/remaining time marker (`┃`).
 */
export function makeProgressBar(
  fraction: number,
  width = 25,
  timeElapsedFraction?: number,
  themeOrColorize: boolean | ProgressBarTheme = false,
  allowHalfBlock = false,
  mode: QuotaBarMode = "remaining"
): string {
  const safeWidth = Math.max(1, width);
  const clampedFraction = Math.max(0, Math.min(1, fraction));
  const clampedUsed = mode === "remaining" ? 1 - clampedFraction : clampedFraction;

  let markerIndex: number | undefined;
  if (timeElapsedFraction !== undefined && !Number.isNaN(timeElapsedFraction)) {
    const clampedTime = Math.max(0, Math.min(1, timeElapsedFraction));
    const markerFraction = mode === "remaining" ? 1 - clampedTime : clampedTime;
    markerIndex = Math.min(safeWidth - 1, Math.max(0, Math.floor(markerFraction * safeWidth)));
  }

  let theme: ProgressBarTheme | undefined;
  if (typeof themeOrColorize === "object" && themeOrColorize !== null) {
    theme = themeOrColorize;
  } else if (themeOrColorize === true) {
    theme = ANSI_THEME;
  }

  const fillChar = "█";
  const emptyChar = "░";
  const markerChar = "┃";
  const colorToken = clampedUsed >= 0.95 ? "error" : clampedUsed >= 0.8 ? "warning" : "success";

  if (!theme || !allowHalfBlock) {
    const filledSlots = Math.round(clampedFraction * safeWidth);
    let bar = "";
    for (let i = 0; i < safeWidth; i++) {
      if (markerIndex !== undefined && i === markerIndex) {
        bar += theme ? theme.fg("accent", markerChar) : markerChar;
      } else if (i < filledSlots) {
        bar += theme ? theme.fg(colorToken, fillChar) : fillChar;
      } else {
        bar += theme ? theme.fg("dim", emptyChar) : emptyChar;
      }
    }
    return bar;
  }

  const totalHalfSlots = Math.round(clampedFraction * safeWidth * 2);
  const fullSlots = Math.floor(totalHalfSlots / 2);
  const hasHalf = totalHalfSlots % 2 === 1;

  let bar = "";
  for (let i = 0; i < safeWidth; i++) {
    if (markerIndex !== undefined && i === markerIndex) {
      bar += theme.fg("accent", markerChar);
    } else if (i < fullSlots) {
      bar += theme.fg(colorToken, fillChar);
    } else if (i === fullSlots && hasHalf) {
      bar += theme.fg(colorToken, emptyChar);
    } else {
      bar += theme.fg("dim", emptyChar);
    }
  }

  return bar;
}
