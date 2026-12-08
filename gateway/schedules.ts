import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { readGatewayPid } from "./runtime/process.js";
import {
  cancelOfflineSchedule,
  isActiveSchedule,
  listOfflineSchedules,
  type GatewayScheduleSummary,
  type ScheduleSpec,
} from "./runtime/scheduler.mjs";
import type { DiscordGatewayPaths } from "./storage.js";

export type { GatewayScheduleSummary };
export type ScheduleControlMode = "live" | "stopped" | "legacy-running" | "starting";

export interface GatewayScheduleList {
  jobs: GatewayScheduleSummary[];
  mode: ScheduleControlMode;
}

interface ControlFileRecord {
  pid: number;
  port: number;
  token: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREFIX_REGEX = /^[0-9a-f-]{4,36}$/;
const IPC_TIMEOUT_MS = 3000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function readControlRecord(controlPath: string, expectedPid: number): ControlFileRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(controlPath, "utf8")) as Partial<ControlFileRecord>;
    if (
      raw.pid !== expectedPid ||
      !Number.isInteger(raw.port) ||
      raw.port! <= 0 ||
      raw.port! > 65535 ||
      typeof raw.token !== "string" ||
      !raw.token
    ) {
      return undefined;
    }
    return { pid: raw.pid, port: raw.port!, token: raw.token };
  } catch {
    return undefined;
  }
}

function sendControlRequest<T>(control: ControlFileRecord, payload: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: control.port });
    let buffer = "";
    let settled = false;
    const finish = (err?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };

    socket.setTimeout(IPC_TIMEOUT_MS, () => {
      finish(new Error("Timed out waiting for Discord gateway schedule response."));
    });
    socket.on("error", (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ token: control.token, ...payload })}\n`);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 512 * 1024) {
        finish(new Error("Discord gateway schedule response exceeded size limit."));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as { result?: T; error?: string };
        if (typeof response.error === "string") {
          finish(new Error(response.error));
          return;
        }
        finish(undefined, response.result);
      } catch {
        finish(new Error("Invalid response from Discord gateway schedule control."));
      }
    });
    socket.on("end", () => {
      if (!settled) finish(new Error("Discord gateway closed the control connection before responding."));
    });
  });
}

export async function listGatewaySchedules(paths: DiscordGatewayPaths, bootActive = false): Promise<GatewayScheduleList> {
  const pid = readGatewayPid(paths.pid);
  if (pid) {
    const control = readControlRecord(paths.control, pid);
    if (control) {
      try {
        const result = await sendControlRequest<{ jobs: GatewayScheduleSummary[] }>(control, {
          operation: "list_schedules",
        });
        return { jobs: result.jobs, mode: "live" };
      } catch (error) {
        // If the daemon exited mid-request, fall back to offline storage.
        if (readGatewayPid(paths.pid)) {
          throw error;
        }
      }
    } else {
      return { jobs: listOfflineSchedules(paths.schedules), mode: "legacy-running" };
    }
  }

  return {
    jobs: listOfflineSchedules(paths.schedules),
    mode: bootActive ? "starting" : "stopped",
  };
}

async function resolveTargetScheduleId(
  paths: DiscordGatewayPaths,
  idOrPrefix: string,
  bootActive: boolean,
): Promise<string> {
  const normalized = idOrPrefix.trim().toLowerCase();
  if (!normalized) throw new Error("Provide a job ID to cancel.");
  if (UUID_REGEX.test(normalized)) return normalized;
  if (!PREFIX_REGEX.test(normalized)) throw new Error("Provide a valid job ID or unique ID prefix.");

  const { jobs } = await listGatewaySchedules(paths, bootActive);
  const matches = jobs.filter((job) => isActiveSchedule(job) && !job.cancelled && job.id.startsWith(normalized));
  if (matches.length === 0) throw new Error(`No active scheduled job matching "${normalized}".`);
  if (matches.length > 1) throw new Error(`Multiple active scheduled jobs match "${normalized}". Pass a longer ID.`);
  return matches[0]!.id;
}

export async function cancelGatewaySchedule(
  paths: DiscordGatewayPaths,
  idOrPrefix: string,
  bootActive = false,
): Promise<{ id: string; running: boolean }> {
  const targetId = await resolveTargetScheduleId(paths, idOrPrefix, bootActive);
  const pid = readGatewayPid(paths.pid);
  if (pid) {
    const control = readControlRecord(paths.control, pid);
    if (!control) {
      throw new Error(
        "The running Discord gateway predates live schedule control. Run /discord restart first, or stop the gateway before cancelling.",
      );
    }
    return sendControlRequest<{ id: string; running: boolean }>(control, {
      operation: "cancel_schedule",
      id: targetId,
    });
  }
  if (bootActive) {
    throw new Error("The Discord gateway is starting under systemd. Wait a moment and try again.");
  }
  return cancelOfflineSchedule(paths.schedules, targetId);
}

export function scheduleStatusLabel(job: GatewayScheduleSummary): string {
  if (job.cancelled) return "cancelled";
  if (job.last?.outcome === "running") return "running";
  if (job.nextAt !== null) return "active";
  return "finished";
}

export function isCancellableSchedule(job: GatewayScheduleSummary): boolean {
  return !job.cancelled && isActiveSchedule(job);
}

export function canCancelInMode(mode: ScheduleControlMode): boolean {
  return mode === "live" || mode === "stopped";
}

export function scheduleModeSummary(mode: ScheduleControlMode): string {
  switch (mode) {
    case "live":
      return "Live gateway connected — select a job to inspect or cancel.";
    case "stopped":
      return "Gateway is stopped — cancellations update schedules.json directly.";
    case "legacy-running":
      return "Gateway is running an older version — run /discord restart to cancel jobs live.";
    case "starting":
      return "Gateway is starting under systemd — wait a moment before cancelling jobs.";
  }
}

export function formatSchedulePattern(schedule: ScheduleSpec): string {
  if (schedule.kind === "cron") return `cron ${schedule.expression} (${schedule.timezone})`;
  if (schedule.kind === "interval") {
    if (schedule.ms % DAY_MS === 0) return `every ${schedule.ms / DAY_MS}d`;
    if (schedule.ms % HOUR_MS === 0) return `every ${schedule.ms / HOUR_MS}h`;
    return `every ${Math.round(schedule.ms / MINUTE_MS)}m`;
  }
  return `once${schedule.timezone ? ` (${schedule.timezone})` : ""}`;
}

export function formatScheduleDelivery(delivery: string): string {
  switch (delivery) {
    case "default":
      return "home if set";
    case "here":
      return "origin conversation";
    case "home":
      return "home channel";
    case "dm":
      return "requester DM";
    default:
      return `channel ${delivery}`;
  }
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const totalMinutes = Math.round(abs / MINUTE_MS);
  let amount: string;
  if (totalMinutes < 1) amount = "<1m";
  else if (totalMinutes < 60) amount = `${totalMinutes}m`;
  else if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    amount = minutes > 0 && hours < 12 ? `${hours}h ${minutes}m` : `${hours}h`;
  } else {
    const totalHours = Math.round(abs / HOUR_MS);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    amount = hours > 0 && days < 7 ? `${days}d ${hours}h` : `${days}d`;
  }
  return diff >= 0 ? `in ${amount}` : `${amount} ago`;
}

export function formatScheduleTimestamp(ms: number, now = Date.now()): string {
  const formatted = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms);
  return `${formatted} (${formatRelativeTime(ms, now)})`;
}

export function formatScheduleOption(job: GatewayScheduleSummary, now = Date.now()): {
  value: string;
  label: string;
  description: string;
} {
  const status = scheduleStatusLabel(job);
  const pattern = formatSchedulePattern(job.schedule);
  const preview = job.preview.replace(/\s+/g, " ").trim().slice(0, 48);
  const nextPart = job.cancelled
    ? "cancelled"
    : job.nextAt !== null
      ? `next ${formatScheduleTimestamp(job.nextAt, now)}`
      : "no future runs";
  const lastPart = job.last ? ` · last: ${job.last.outcome}` : "";
  return {
    value: job.id,
    label: `[${job.kind}] ${status} · ${pattern} · ${preview}`,
    description: `${job.id.slice(0, 8)} · ${nextPart} · delivery: ${formatScheduleDelivery(job.delivery)}${lastPart}`,
  };
}

export function formatSchedulesText(list: GatewayScheduleList, now = Date.now()): string {
  if (list.jobs.length === 0) {
    return "No Discord gateway scheduled jobs found.";
  }
  const lines = [scheduleModeSummary(list.mode), ""];
  for (const job of list.jobs) {
    const status = scheduleStatusLabel(job);
    const next = job.cancelled
      ? "cancelled"
      : job.nextAt !== null
        ? formatScheduleTimestamp(job.nextAt, now)
        : "none";
    const last = job.last ? `${job.last.outcome} (${formatScheduleTimestamp(job.last.at, now)})` : "never";
    lines.push(`${job.id} [${job.kind}] (${status})`);
    lines.push(`  Schedule: ${formatSchedulePattern(job.schedule)} | Next: ${next}`);
    lines.push(`  Delivery: ${formatScheduleDelivery(job.delivery)} | Last: ${last}`);
    if (job.cwd) lines.push(`  Workspace: ${job.cwd}`);
    lines.push(`  Preview: ${job.preview}`);
  }
  return lines.join("\n");
}
