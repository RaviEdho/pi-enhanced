/**
 * Antigravity session resumption.
 *
 * An `agy acp` session outlives a Pi session, so the link between the two has
 * to survive a restart. It is stored as an `antigravity-session` custom entry in
 * the Pi session itself: custom entries stay outside LLM context and travel
 * with the transcript, so `pi -r`, `pi --session <id>`, and `pi --continue` all
 * find the same binding with no sidecar file to keep in sync.
 *
 * `session/resume` then continues the Antigravity side, keeping its history,
 * artifacts, and plan context (verified on `agy` 1.5.24 — see
 * docs/antigravity.md).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AcpClient } from "./acp-client.js";
import { type Conversation, resumeConversation } from "./acp-session.js";

/** Custom entry name carrying this Pi session's Antigravity binding. */
export const AGY_SESSION_ENTRY_TYPE = "antigravity-session";

/** One Antigravity session continued by this Pi session. */
export interface AgySessionBinding {
  sessionId: string;
  /** Antigravity model id the conversation last ran, e.g. `gemini-4-hydrogen`. */
  model?: string;
  /** Workspace the Antigravity session belongs to. */
  cwd: string;
  /** When this Pi session last attached to it. */
  attachedAt: number;
  /**
   * Pi session id this binding was written for.
   *
   * A fork copies its parent's transcript, so this is what separates "my
   * binding" from "a binding I inherited": only the owning Pi session resumes
   * automatically. An explicit `/antigravity resume` writes a binding owned by
   * the fork, so a deliberate attach still survives a restart.
   */
  ownerSessionId?: string;
}

interface BindingEntryData {
  sessionId?: unknown;
  model?: unknown;
  cwd?: unknown;
  attachedAt?: unknown;
  ownerSessionId?: unknown;
  /** Explicit detach marker: the next turn must start a fresh session. */
  cleared?: unknown;
}

/** A `session/list` row, as `agy` reports it. */
export interface AgySessionSummary {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

const LIST_TIMEOUT_MS = 30_000;
const LIST_LIMIT = 60;

/** Antigravity session ids are UUIDs; anything else cannot be resumed. */
export function looksLikeSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function parseBinding(entry: unknown): AgySessionBinding | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const raw = entry as BindingEntryData;
  if (typeof raw.sessionId !== "string" || !looksLikeSessionId(raw.sessionId)) return undefined;
  return {
    sessionId: raw.sessionId,
    model: typeof raw.model === "string" ? raw.model : undefined,
    cwd: typeof raw.cwd === "string" ? raw.cwd : process.cwd(),
    attachedAt: typeof raw.attachedAt === "number" ? raw.attachedAt : 0,
    ownerSessionId: typeof raw.ownerSessionId === "string" ? raw.ownerSessionId : undefined,
  };
}

/**
 * The binding recorded on the active branch.
 *
 * Only the leaf path counts: a fork that branched before the binding was
 * written must not inherit a sibling's session. `undefined` means either "never
 * had one" or "explicitly detached" — both start a fresh Antigravity session.
 */
export function activeBinding(ctx: ExtensionContext): AgySessionBinding | undefined {
  const entries = ctx.sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "custom" || entry.customType !== AGY_SESSION_ENTRY_TYPE) continue;
    const data = entry.data as BindingEntryData | undefined;
    if (data?.cleared === true) return undefined;
    return parseBinding(data);
  }
  return undefined;
}

/** Record (or replace) this Pi session's Antigravity binding. */
export function persistBinding(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  binding: { sessionId: string; model?: string; cwd: string }
): void {
  pi.appendEntry(AGY_SESSION_ENTRY_TYPE, {
    sessionId: binding.sessionId,
    model: binding.model,
    cwd: binding.cwd,
    attachedAt: Date.now(),
    ownerSessionId: piSessionId(ctx),
  } satisfies BindingEntryData);
}

/** Session id of the owning Pi session, used to tell own from inherited bindings. */
export function piSessionId(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

/**
 * Forget the binding so the next turn starts a fresh Antigravity session.
 *
 * The marker is appended rather than the entry removed, because Pi sessions are
 * append-only and a fork may copy an older binding.
 */
export function clearBinding(pi: ExtensionAPI): void {
  pi.appendEntry(AGY_SESSION_ENTRY_TYPE, { cleared: true } satisfies BindingEntryData);
}

/**
 * A fork shares its parent's transcript, so resuming an inherited binding would
 * drive the parent's Antigravity session from two conversations at once. A
 * binding only applies when this Pi session owns it (`ownerSessionId`); a
 * deliberate `/antigravity resume` writes one that this session owns, so an
 * explicit attach still works and survives a restart.
 */
export function ownsBinding(ctx: ExtensionContext, binding: AgySessionBinding | undefined): boolean {
  if (!binding) return false;
  if (!binding.ownerSessionId) {
    // Written before ownership was recorded: usable unless this is a fork.
    return !isForkedSession(ctx);
  }
  return binding.ownerSessionId === piSessionId(ctx);
}

/** Whether this Pi transcript was forked from another session. */
export function isForkedSession(ctx: ExtensionContext): boolean {
  try {
    return Boolean(ctx.sessionManager.getHeader()?.parentSession);
  } catch {
    return false;
  }
}

/** Sessions `agy` remembers for the current workspace, newest first. */
export async function listAgySessions(cwd: string): Promise<AgySessionSummary[]> {
  const client = AcpClient.spawn();
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      LIST_TIMEOUT_MS
    );
    // Antigravity 1.5.24 ignores paging and `cwd` filters and returns every
    // session it knows (order not guaranteed), so filter and sort here.
    const result = await client.request<{ sessions?: Array<Partial<AgySessionSummary>> }>(
      "session/list",
      { cwd },
      LIST_TIMEOUT_MS
    );
    const sessions = (result?.sessions ?? []).filter(
      (session): session is AgySessionSummary =>
        typeof session?.sessionId === "string" && looksLikeSessionId(session.sessionId)
    );
    return sessions
      .filter((session) => !session.cwd || session.cwd === cwd)
      .sort((a, b) => ((a.updatedAt ?? "") < (b.updatedAt ?? "") ? 1 : -1))
      .slice(0, LIST_LIMIT);
  } catch {
    return [];
  } finally {
    client.close();
  }
}

/**
 * When Antigravity last recorded activity on `sessionId`, or `undefined` when
 * the session is absent from `session/list` or the list could not be read.
 *
 * Rows are filtered by id rather than by `cwd`: Antigravity ignores the `cwd`
 * parameter, so an exact match is the only trustworthy signal here.
 */
export async function lastAgyActivity(
  sessionId: string,
  /** Called with the Pi clock's reading of the response, to detect clock skew. */
  observe?: (serverNow: Date) => void
): Promise<Date | undefined> {
  const client = AcpClient.spawn();
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      LIST_TIMEOUT_MS
    );
    const result = await client.request<{ sessions?: Array<Partial<AgySessionSummary>> }>(
      "session/list",
      {},
      LIST_TIMEOUT_MS
    );
    observe?.(new Date());
    const row = (result?.sessions ?? []).find((session) => session?.sessionId === sessionId);
    if (!row?.updatedAt) return undefined;
    const parsed = new Date(row.updatedAt);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  } catch {
    return undefined;
  } finally {
    client.close();
  }
}

export type ResumeOutcome =
  | { status: "resumed"; conversation: Conversation }
  | { status: "gone"; error: string }
  | { status: "unavailable"; error: string };

/**
 * Reattach to a bound Antigravity session on a fresh `agy acp` process.
 *
 * `gone` means Antigravity no longer knows the session (it was deleted or the
 * agent rejected the id); `unavailable` means the agent itself could not be
 * reached, so the binding is still worth keeping for a later attempt.
 */
export async function resumeBinding(
  sessionId: string,
  config: { model?: string; effort?: string }
): Promise<ResumeOutcome> {
  try {
    const conversation = await resumeConversation(sessionId, config);
    return { status: "resumed", conversation };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Verified on 1.5.24: an unknown id fails with
    // `Failed to read session <id>; retry, or load it with session/load`.
    const gone = /Failed to read session|unknown session|session not found|Invalid session/i.test(message);
    return { status: gone ? "gone" : "unavailable", error: message };
  }
}

/** Compact `<title> · <time> · <dir>` label for the resume picker. */
export function formatAgySession(
  session: AgySessionSummary,
  options: { currentCwd?: string; boundSessionId?: string } = {}
): string {
  const title = (session.title ?? "").trim() || "(untitled)";
  const parts = [title.replace(/\s+/g, " ")];
  if (session.updatedAt) {
    const stamp = session.updatedAt.replace("T", " ").replace(/:?\d*Z$/, " UTC");
    parts.push(stamp);
  }
  if (session.cwd && session.cwd !== options.currentCwd) parts.push(session.cwd);
  if (options.boundSessionId === session.sessionId) parts.push("(bound)");
  return parts.join(" · ");
}
