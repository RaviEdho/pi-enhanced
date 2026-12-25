import { Box, Text } from "@earendil-works/pi-tui";
import type { SubagentReportDetails } from "./types.ts";

/**
 * Custom message renderer for "subagent_report" customType.
 * Keeps terminal clean by rendering a compact 2-line badge when collapsed,
 * expandable by user interaction to see full details.
 */
export function renderSubagentReportMessage(
  message: { content: any; details?: any },
  options: { expanded: boolean; outputPad: number },
  theme: any
): any {
  const details = message.details as SubagentReportDetails | undefined;
  const isCompleted = details?.status === "completed";
  const isEscalated = details?.status === "escalated";
  const icon = isEscalated ? "▲" : isCompleted ? "✓" : "✗";
  const statusColor = isEscalated ? "warning" : isCompleted ? "muted" : "error";
  const titlePrefix = isEscalated ? "Subagent Escalation: " : "Subagent Report: ";
  const title = details?.description || details?.jobId || "Subagent Task";
  const durationSec = details ? (details.durationMs / 1000).toFixed(1) : "0.0";
  const turns = details?.turns ?? 0;
  const tokens = details?.tokens ?? 0;

  let text = `${theme.fg(statusColor, icon)} ${theme.bold(theme.fg("toolTitle", titlePrefix))}${theme.fg("muted", `"${title}"`)}`;
  text += ` ${theme.fg("dim", `(${details?.jobId || "sub"})`)}`;
  text += `\n${theme.fg("dim", `  ${durationSec}s • ${turns} turn${turns === 1 ? "" : "s"} • ${tokens} tokens • `)}`;

  if (isEscalated && details?.escalation) {
    text += `${theme.fg("warning", `[${details.escalation.reason}]`)} • `;
  }

  if (options.expanded) {
    text += `${theme.fg("dim", "[Press Enter to collapse]")}\n`;
    const pad = Math.max(30, Math.min(options.outputPad || 50, 70));
    text += `\n${theme.fg("dim", "─".repeat(pad))}\n`;
    if ((isCompleted || isEscalated) && details?.output) {
      text += details.output;
    } else if (details?.error) {
      text += theme.fg("error", `Error: ${details.error}`);
    } else {
      text += "(No content)";
    }
  } else {
    text += `${theme.fg("dim", "[Press Enter to expand full output]")}`;
  }

  const box = new Box(options.outputPad ?? 0, 1, (t) => theme.bg("customMessageBg", t));
  box.addChild(new Text(text, 0, 0));
  return box;
}
