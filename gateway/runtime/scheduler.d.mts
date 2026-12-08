export type ScheduleKind = "reminder" | "agent" | "shell";
export type ScheduleOutcome = "running" | "sent" | "completed" | "blocked" | "failed" | "timed out" | "access denied" | "interrupted";

export type ScheduleSpec =
  | { kind: "once"; timezone?: string }
  | { kind: "interval"; ms: number }
  | { kind: "cron"; expression: string; timezone: string };

export interface GatewayScheduleSummary {
  id: string;
  kind: ScheduleKind;
  preview: string;
  schedule: ScheduleSpec;
  nextAt: number | null;
  last?: { at: number; outcome: ScheduleOutcome };
  cancelled?: true;
  delivery: string;
  userId: string;
  channelId: string;
  guildId: string | null;
  parentChannelId: string | null;
  createdAt: number;
  cwd?: string;
  text?: string;
}

export function isActiveSchedule(job: Pick<GatewayScheduleSummary, "nextAt" | "last">): boolean;
export function listOfflineSchedules(path: string): GatewayScheduleSummary[];
export function cancelOfflineSchedule(path: string, id: string): { id: string; running: boolean };
