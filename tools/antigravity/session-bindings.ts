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

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { AcpClient } from "./acp-client.js";
import { type Conversation, type ConversationConfig, forkConversation, resumeConversation } from "./acp-session.js";
import { AGY_PROVIDER_ID, isAgyModel } from "./catalog.js";
import { resolveAcpLaunchConfig } from "./detect.js";
import { DEFAULT_AGY_PROFILE_NAME, getActiveAgyProfileName } from "./profiles.js";

/** Custom entry name carrying this Pi session's Antigravity binding. */
export const AGY_SESSION_ENTRY_TYPE = "antigravity-session";
/** Custom entry tracking titles written by Antigravity so user `/name` overrides are preserved. */
export const AGY_TITLE_ENTRY_TYPE = "antigravity-title";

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
   * Antigravity profile that owns this session (`"default"` if omitted).
   */
  profile?: string;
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
  profile?: unknown;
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

function parseBindingProfile(rawProfile: unknown): string {
  return typeof rawProfile === "string" && rawProfile.trim() ? rawProfile.trim() : DEFAULT_AGY_PROFILE_NAME;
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
    profile: parseBindingProfile(raw.profile),
    ownerSessionId: typeof raw.ownerSessionId === "string" ? raw.ownerSessionId : undefined,
  };
}

/**
 * The binding recorded on the active branch for the active (or given) profile.
 *
 * Only the leaf path counts: a fork that branched before the binding was
 * written must not inherit a sibling's session. `undefined` means either "never
 * had one" or "explicitly detached" — both start a fresh Antigravity session.
 */
export function activeBinding(
  ctx: ExtensionContext,
  profileName: string = getActiveAgyProfileName()
): AgySessionBinding | undefined {
  const entries = ctx.sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "custom" || entry.customType !== AGY_SESSION_ENTRY_TYPE) continue;
    const data = entry.data as BindingEntryData | undefined;
    const entryProfile = parseBindingProfile(data?.profile);
    if (data?.cleared === true) {
      if (data.profile === undefined || entryProfile === profileName) return undefined;
      continue;
    }
    if (entryProfile !== profileName) continue;
    return parseBinding(data);
  }
  return undefined;
}

/** Record (or replace) this Pi session's Antigravity binding. */
export function persistBinding(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  binding: { sessionId: string; model?: string; cwd: string; profile?: string }
): void {
  ensurePiSessionPersisted(ctx);
  pi.appendEntry(AGY_SESSION_ENTRY_TYPE, {
    sessionId: binding.sessionId,
    model: binding.model,
    cwd: binding.cwd,
    attachedAt: Date.now(),
    profile: binding.profile ?? getActiveAgyProfileName(),
    ownerSessionId: piSessionId(ctx),
  } satisfies BindingEntryData);
}

interface PersistableSessionManager {
  isPersisted?: () => boolean;
  setSessionFile?: (path: string) => void;
  branch?: (id: string) => void;
  resetLeaf?: () => void;
}

const MAX_PIPE_SESSION_TITLE_CHARS = 60;
const MAX_AGY_FORWARDED_TITLE_CHARS = 120;
const AGY_ENTRY_PREFIX = "antigravity-";

/**
 * Flush Pi's `.jsonl` session file when pipe mode runs without Pi messages.
 *
 * Pi creates a session file only once a `user` or `assistant` message exists,
 * whereas pipe mode handles prompts in the `input` hook and records only
 * `custom` entries. Materializing the file and calling `setSessionFile` sets
 * `SessionManager`'s flushed flag without writing synthetic LLM messages, so
 * `pi -r`, `pi -c`, `/resume`, and forks see Antigravity-only sessions too.
 */
export function ensurePiSessionPersisted(ctx: ExtensionContext): boolean {
  try {
    const manager = ctx.sessionManager as unknown as PersistableSessionManager;
    if (typeof manager.isPersisted === "function" && !manager.isPersisted()) return false;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) return false;
    if (existsSync(sessionFile)) return true;
    if (typeof manager.setSessionFile !== "function") return false;

    const header = ctx.sessionManager.getHeader();
    if (!header) return false;

    const entries = ctx.sessionManager.getEntries();
    const previousLeafId = ctx.sessionManager.getLeafId();
    const payload = `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`;

    mkdirSync(dirname(sessionFile), { recursive: true });
    try {
      writeFileSync(sessionFile, payload, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return true;
      return false;
    }

    manager.setSessionFile(sessionFile);
    if (ctx.sessionManager.getLeafId() !== previousLeafId) {
      if (previousLeafId === null) manager.resetLeaf?.();
      else manager.branch?.(previousLeafId);
    }
    return true;
  } catch {
    return false;
  }
}

function normalizePipeTitle(text: string, maxChars: number): string | undefined {
  const normalized = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Compact single-line label for an unnamed Antigravity-only Pi session. */
export function derivePipeSessionTitle(text: string): string | undefined {
  return normalizePipeTitle(text, MAX_PIPE_SESSION_TITLE_CHARS);
}

function isConversationMessageEntry(entry: SessionEntry): boolean {
  return (
    entry.type === "message" &&
    (entry.message.role === "user" || entry.message.role === "assistant")
  );
}

function lastManagedPipeTitle(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type !== "custom" || entry.customType !== AGY_TITLE_ENTRY_TYPE) continue;
    const rawTitle = (entry.data as { title?: unknown } | undefined)?.title;
    if (typeof rawTitle === "string" && rawTitle.trim()) return rawTitle.trim();
  }
  return undefined;
}

function recordManagedPipeTitle(pi: ExtensionAPI, title: string): void {
  pi.setSessionName(title);
  pi.appendEntry(AGY_TITLE_ENTRY_TYPE, { title });
}

/**
 * Give an Antigravity-only Pi session a readable title in `pi -r` / `/resume`.
 *
 * Pi's session list reads `firstMessage` from `user`/`assistant` message
 * entries and otherwise displays `(no messages)`. Writing a `session_info`
 * name once — only when the branch has no messages and no prior `session_info`
 * entry — avoids `(no messages)` without overwriting user names or running an
 * extra LLM call.
 */
export function ensurePipeSessionName(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  candidateText: string
): void {
  try {
    if (pi.getSessionName()?.trim()) return;
    const branch = ctx.sessionManager.getBranch();
    const hasMessageOrInfo = branch.some(
      (entry) => entry.type === "session_info" || isConversationMessageEntry(entry)
    );
    if (hasMessageOrInfo) return;
    const title = derivePipeSessionTitle(candidateText);
    if (title) recordManagedPipeTitle(pi, title);
  } catch {
    // Session naming is best-effort.
  }
}

/**
 * Forward a session title reported by `agy` (`session_info_update` or resume)
 * to Pi's session name, replacing only unnamed or Antigravity-managed titles so
 * explicit `/name` overrides and Pi-titled sessions are never overwritten.
 */
export function forwardAgySessionTitle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  rawTitle: string | undefined
): boolean {
  if (!rawTitle) return false;
  try {
    const title = normalizePipeTitle(rawTitle, MAX_AGY_FORWARDED_TITLE_CHARS);
    if (!title) return false;
    const current = pi.getSessionName()?.trim() ?? "";
    if (current === title) return false;
    const managed = lastManagedPipeTitle(ctx);
    if (current && current !== managed) return false;
    ensurePiSessionPersisted(ctx);
    recordManagedPipeTitle(pi, title);
    return true;
  } catch {
    return false;
  }
}

function hasCliFlag(argv: readonly string[], names: readonly string[]): boolean {
  return argv.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
}

/**
 * Strip the `[model_change?, thinking_level_change]` tail appended by Pi's
 * `createAgentSession()` when a session has zero `message` entries.
 */
function stripStartupTail(branch: readonly SessionEntry[]): readonly SessionEntry[] {
  let end = branch.length;
  if (end > 0 && branch[end - 1]!.type === "thinking_level_change") {
    end -= 1;
    if (end > 0 && branch[end - 1]!.type === "model_change") {
      end -= 1;
    }
  }
  return branch.slice(0, end);
}

/**
 * Restore the last Antigravity model and thinking level for Antigravity-only sessions.
 *
 * Pi only restores `model_change` / `thinking_level_change` natively when
 * `messages.length > 0`; for Antigravity-only transcripts it falls back to the
 * global default. On `pi -r`, `pi -c`, `/resume`, `--session`, and forks,
 * re-apply the session's recorded Antigravity model and thinking level unless
 * overridden via CLI flags.
 */
export async function restorePipeSessionSelection(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  reason?: string
): Promise<void> {
  if (reason !== "startup" && reason !== "resume" && reason !== "fork") return;

  const branch = ctx.sessionManager.getBranch();
  if (branch.some(isConversationMessageEntry)) return;

  const priorBranch = stripStartupTail(branch);
  const hasAntigravityEntry = priorBranch.some(
    (entry) => entry.type === "custom" && entry.customType.startsWith(AGY_ENTRY_PREFIX)
  );
  if (!hasAntigravityEntry) return;

  const cliArgs = reason === "startup" ? process.argv.slice(2) : [];
  const skipModel = hasCliFlag(cliArgs, ["--model", "--provider"]);
  const skipThinking = hasCliFlag(cliArgs, ["--thinking", "--model"]);

  let lastModel: { provider: string; modelId: string } | undefined;
  let lastThinking: string | undefined;
  for (let index = priorBranch.length - 1; index >= 0; index -= 1) {
    const entry = priorBranch[index]!;
    if (!lastModel && entry.type === "model_change") {
      lastModel = { provider: entry.provider, modelId: entry.modelId };
    }
    if (!lastThinking && entry.type === "thinking_level_change") {
      lastThinking = entry.thinkingLevel;
    }
    if (lastModel && lastThinking) break;
  }

  if (!lastModel || lastModel.provider !== AGY_PROVIDER_ID) return;

  if (!skipModel && (ctx.model?.provider !== AGY_PROVIDER_ID || ctx.model?.id !== lastModel.modelId)) {
    const candidate = ctx.modelRegistry.find(AGY_PROVIDER_ID, lastModel.modelId);
    if (candidate) {
      await pi.setModel(candidate);
    }
  }

  if (
    !skipThinking &&
    lastThinking &&
    isAgyModel(ctx.model) &&
    ctx.thinkingLevel !== lastThinking
  ) {
    pi.setThinkingLevel(lastThinking as NonNullable<ExtensionContext["thinkingLevel"]>);
  }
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
export function clearBinding(pi: ExtensionAPI, profileName: string = getActiveAgyProfileName()): void {
  pi.appendEntry(AGY_SESSION_ENTRY_TYPE, {
    cleared: true,
    profile: profileName,
  } satisfies BindingEntryData);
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

/** An inherited binding from a parent session that this fork has not yet forked for itself. */
export function inheritedBinding(ctx: ExtensionContext): AgySessionBinding | undefined {
  const bound = activeBinding(ctx);
  return bound && !ownsBinding(ctx, bound) ? bound : undefined;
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
export async function listAgySessions(cwd: string, signal?: AbortSignal): Promise<AgySessionSummary[]> {
  if (signal?.aborted) return [];
  const launch = await resolveAcpLaunchConfig();
  if (signal?.aborted) return [];
  const client = AcpClient.spawn(launch.command, launch.args, { env: launch.env });
  const onAbort = () => client.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      LIST_TIMEOUT_MS
    );
    if (signal?.aborted) return [];
    // Antigravity 1.5.24 ignores paging and `cwd` filters and returns every
    // session it knows (order not guaranteed), so filter and sort here.
    const result = await client.request<{ sessions?: Array<Partial<AgySessionSummary>> }>(
      "session/list",
      { cwd },
      LIST_TIMEOUT_MS
    );
    if (signal?.aborted) return [];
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
    signal?.removeEventListener("abort", onAbort);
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
  const launch = await resolveAcpLaunchConfig();
  const client = AcpClient.spawn(launch.command, launch.args, { env: launch.env });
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

export type ForkOutcome =
  | { status: "forked"; conversation: Conversation }
  | { status: "gone"; error: string }
  | { status: "unsupported"; error: string }
  | { status: "unavailable"; error: string };

export function isGoneSessionError(message: string): boolean {
  // Verified on 1.5.24: an unknown id fails with
  // `Failed to read session <id>; retry, or load it with session/load`.
  return /Failed to read session|unknown session|session not found|Invalid session/i.test(message);
}

function isUnsupportedForkError(message: string): boolean {
  return /Method not found|-32601|unsupported/i.test(message);
}

/**
 * Reattach to a bound Antigravity session on a fresh `agy acp` process.
 *
 * `gone` means Antigravity no longer knows the session (it was deleted or the
 * agent rejected the id); `unavailable` means the agent itself could not be
 * reached, so the binding is still worth keeping for a later attempt.
 */
export async function resumeBinding(
  sessionId: string,
  config: ConversationConfig,
  cwd?: string
): Promise<ResumeOutcome> {
  try {
    const conversation = await resumeConversation(sessionId, config, cwd);
    return { status: "resumed", conversation };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: isGoneSessionError(message) ? "gone" : "unavailable", error: message };
  }
}

/**
 * Fork an inherited parent Antigravity session onto its own independent
 * `sessionId` via `session/fork`.
 */
export async function forkBinding(
  sessionId: string,
  cwd: string,
  config: ConversationConfig
): Promise<ForkOutcome> {
  try {
    const conversation = await forkConversation(sessionId, cwd, config);
    return { status: "forked", conversation };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isGoneSessionError(message)) return { status: "gone", error: message };
    if (isUnsupportedForkError(message)) return { status: "unsupported", error: message };
    return { status: "unavailable", error: message };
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
