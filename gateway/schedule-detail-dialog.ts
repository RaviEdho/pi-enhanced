import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { matchesKey, SelectList, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getSelectListTheme, keyHint, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { DialogFrame } from "../ux/dialog.js";
import {
  formatScheduleDelivery,
  formatSchedulePattern,
  formatScheduleTimestamp,
  scheduleStatusLabel,
  type GatewayScheduleSummary,
} from "./schedules.js";

export interface DiscordScheduleDetailOptions {
  job: GatewayScheduleSummary;
  canCancel: boolean;
  readOnlyReason?: string;
}

/** Scrollable inspector for a single Discord gateway scheduled job. */
export class DiscordScheduleDetailDialog implements Component {
  private readonly frame: DialogFrame;
  private readonly list?: SelectList;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly options: DiscordScheduleDetailOptions,
    private readonly onDone: (action: "cancel" | undefined) => void,
    private readonly keybindings?: KeybindingsManager,
  ) {
    this.frame = new DialogFrame(tui, theme);
    if (options.canCancel) {
      this.list = new SelectList(
        [{ value: "cancel", label: "Cancel future runs" }],
        1,
        getSelectListTheme(),
      );
      this.list.onSelect = () => onDone("cancel");
      this.list.onCancel = () => onDone(undefined);
    }
  }

  invalidate(): void {
    this.list?.invalidate();
  }

  handleInput(data: string): void {
    if (this.frame.handleInput(data)) return;
    if (data === "\x03" || data.toLowerCase() === "q" || this.keybindings?.matches(data, "app.interrupt")) {
      this.onDone(undefined);
      return;
    }
    if (this.list) {
      this.list.handleInput(matchesKey(data, "tab") ? "\x1b[B" : data);
    } else if (matchesKey(data, "up") || data === "k") {
      this.frame.scrollBy(-1);
      return;
    } else if (matchesKey(data, "down") || data === "j") {
      this.frame.scrollBy(1);
      return;
    } else if (matchesKey(data, "escape") || matchesKey(data, "return")) {
      this.onDone(undefined);
      return;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.list) {
      const row = this.frame.actionRowAt(event.y);
      if (row !== undefined) {
        return this.list.handleMouse({ ...event, x: event.x - 2, y: row, height: 1 });
      }
    }
    return this.frame.handleMouse(event);
  }

  render(width: number): string[] {
    const { job, canCancel, readOnlyReason } = this.options;
    const contentWidth = Math.max(1, width - 4);
    const wrapField = (label: string, value: string, tone: "text" | "muted" | "warning" = "text") =>
      wrapTextWithAnsi(`${label}: ${value}`, contentWidth).map((line) => `  ${this.theme.fg(tone, line)}`);

    const origin = job.guildId === null
      ? `DM (${job.channelId}) · user ${job.userId}`
      : `Server ${job.guildId} · channel ${job.channelId} · user ${job.userId}`;
    const nextRun = job.cancelled
      ? "cancelled"
      : job.nextAt !== null
        ? formatScheduleTimestamp(job.nextAt)
        : "none (no future runs)";
    const lastRun = job.last
      ? `${job.last.outcome} · ${formatScheduleTimestamp(job.last.at)}`
      : "never";

    const content: string[] = [
      ...wrapField("ID", job.id),
      ...wrapField("Kind", job.kind),
      ...wrapField("Status", scheduleStatusLabel(job)),
      ...wrapField("Schedule", formatSchedulePattern(job.schedule)),
      ...wrapField("Next run", nextRun),
      ...wrapField("Delivery", formatScheduleDelivery(job.delivery)),
      ...wrapField("Last run", lastRun),
      ...wrapField("Created", formatScheduleTimestamp(job.createdAt)),
      ...wrapField("Origin", origin, "muted"),
      ...(job.cwd ? wrapField("Workspace", job.cwd, "muted") : []),
      "",
      ...(job.text !== undefined
        ? [
            `  ${this.theme.fg("accent", job.kind === "reminder" ? "Reminder text" : "Agent instructions")}`,
            ...wrapTextWithAnsi(job.text, contentWidth).map((line) => `  ${this.theme.fg("text", line)}`),
          ]
        : wrapField("Command", "hidden in listings (stored in schedules.json)", "muted")),
      ...(readOnlyReason ? ["", ...wrapField("Note", readOnlyReason, "warning")] : []),
    ];

    return this.frame.render(width, {
      title: `Scheduled ${job.kind} job`,
      metadata: job.id.slice(0, 8),
      content,
      ...(this.list
        ? {
            actions: this.list.render(Math.max(1, width - 2)).map((line) => `  ${line}`),
            actionFocusLine: 0,
            hints: [
              keyHint("tui.select.confirm", "select"),
              "PgUp/PgDn scroll",
              keyHint("tui.select.cancel", "back"),
            ],
          }
        : {
            hints: [
              "↑/↓/PgUp/PgDn scroll",
              keyHint("tui.select.cancel", "back"),
            ],
          }),
    });
  }
}
