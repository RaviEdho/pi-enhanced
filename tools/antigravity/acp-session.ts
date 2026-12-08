/**
 * ACP session driver.
 *
 * Antigravity owns the agent loop, its tools, and its permission decisions.
 * This module only orchestrates sessions and forwards observations. It exposes
 * two shapes:
 *
 *  - `runTaskAcp` / `runTaskHeadless`: one-shot delegation (used when `subagent` routes to a `google-antigravity/*` model)
 *  - `Conversation`: a long-lived multi-turn session (pipe mode)
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AskUserResultDetails } from "../feedback/types.js";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { AcpClient, AcpError, type AcpSpawnOptions } from "./acp-client.js";
import { summarizeElicitationResponse } from "./elicitation.js";
import { normalizeCommandOutput, normalizeSearchWebOutput } from "./normalize.js";
import { getAgyPluginStatus, getScoutMcpEntryPath } from "./plugin-sync.js";
import type {
  AgyExecutionMode,
  AntigravityProgress,
  ToolCallRecord,
  AntigravityTaskOptions,
  AntigravityTaskResult,
  ConfigOption,
  ElicitationRequest,
  ElicitationResponse,
  PermissionRequest,
  PromptResult,
  PromptUsage,
  SessionContent,
  SessionNewResult,
  SessionUpdate,
} from "./types.js";

export interface ConversationConfig {
  model?: string;
  effort?: string;
  mode?: AgyExecutionMode;
}

const INITIALIZE_TIMEOUT_MS = 30_000;

interface AcpMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

function hasInstalledScoutPlugin(cwd?: string): boolean {
  return (
    getAgyPluginStatus("global").mcpInstalled ||
    Boolean(cwd && getAgyPluginStatus("workspace", cwd).mcpInstalled)
  );
}

function buildAcpSpawnOptions(cwd?: string): AcpSpawnOptions {
  const env: NodeJS.ProcessEnv = {};
  if (cwd) {
    env.PI_SCOUT_CWD = cwd;
  }
  let toolOutputDir: string | undefined;
  try {
    toolOutputDir = mkdtempSync(join(tmpdir(), "pi-agy-tools-"));
    env.PI_AGY_TOOL_OUTPUT_DIR = toolOutputDir;
  } catch {
    toolOutputDir = undefined;
  }
  try {
    const store = EnhancedSettingsStore.getInstance();
    const syncPlugin = store.get("antigravity.syncPlugin");
    const scoutEnabled = store.get("scout.enabled");
    const hasWorkspaceScout = Boolean(cwd && getAgyPluginStatus("workspace", cwd).mcpInstalled);
    if (scoutEnabled && (syncPlugin || hasWorkspaceScout)) {
      env.PI_SCOUT_MCP_SERVER = hasInstalledScoutPlugin(cwd) ? "pi-enhanced_pi-scout" : "pi-scout";
    }
  } catch {
    // Ignore settings lookup errors when preparing child env.
  }
  return {
    cwd,
    env: Object.keys(env).length > 0 ? env : undefined,
    toolOutputDir,
    onClose: toolOutputDir
      ? () => {
          rmSync(toolOutputDir, { recursive: true, force: true });
        }
      : undefined,
  };
}

function consumeSpooledToolOutput(
  toolOutputDir: string | undefined,
  toolCallId: string | undefined
): { result?: string; error?: string } | undefined {
  if (!toolOutputDir || !toolCallId) return undefined;
  const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = join(toolOutputDir, `${safeId}.json`);
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { result?: unknown; error?: unknown };
    return {
      result: typeof parsed.result === "string" ? parsed.result : undefined,
      error: typeof parsed.error === "string" && parsed.error.trim() ? parsed.error : undefined,
    };
  } catch {
    return undefined;
  } finally {
    try {
      unlinkSync(filePath);
    } catch {
      // ignore cleanup errors
    }
  }
}

function readTranscriptSearchOutput(
  sessionId: string | undefined,
  query: string | undefined,
  consumedSteps: Set<number>
): string | undefined {
  if (!sessionId) return undefined;
  const transcriptPath = join(
    homedir(),
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl"
  );
  if (!existsSync(transcriptPath)) return undefined;
  try {
    const raw = readFileSync(transcriptPath, "utf8").trim();
    if (!raw) return undefined;
    const lines = raw.split("\n");
    const expectedPrefix = query ? `The search for "${query}" returned the following summary:` : undefined;
    let fallbackContent: { stepIndex: number; content: string } | undefined;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let step: { step_index?: unknown; type?: unknown; content?: unknown };
      try {
        step = JSON.parse(line) as { step_index?: unknown; type?: unknown; content?: unknown };
      } catch {
        continue;
      }
      if (step.type === "USER_INPUT") break;
      if (step.type !== "GENERIC" || typeof step.content !== "string") continue;
      const stepIndex = typeof step.step_index === "number" ? step.step_index : i;
      if (consumedSteps.has(stepIndex)) continue;
      const body = step.content.replace(/^(?:Created At|Completed At):[^\n]*\n+/gim, "").trim();
      if (!/^The search for .* returned the following summary:/i.test(body)) continue;
      if (expectedPrefix && body.startsWith(expectedPrefix)) {
        consumedSteps.add(stepIndex);
        return step.content;
      }
      fallbackContent ??= { stepIndex, content: step.content };
    }

    if (!expectedPrefix && fallbackContent) {
      consumedSteps.add(fallbackContent.stepIndex);
      return fallbackContent.content;
    }
  } catch {
    // Best-effort fallback only.
  }
  return undefined;
}

/**
 * Attach `pi-scout` over ACP when Antigravity plugin sync and Scout are enabled
 * and no plugin already provides it for the target scope, avoiding duplicate indexers.
 */
function resolveAcpMcpServers(cwd?: string): AcpMcpServerSpec[] {
  try {
    const store = EnhancedSettingsStore.getInstance();
    if (!store.get("antigravity.syncPlugin") || !store.get("scout.enabled")) {
      return [];
    }
    if (hasInstalledScoutPlugin(cwd)) {
      return [];
    }
    const mcpEntry = getScoutMcpEntryPath();
    if (!mcpEntry) return [];
    return [
      {
        name: "pi-scout",
        command: process.execPath,
        args: cwd ? [mcpEntry, "--cwd", cwd] : [mcpEntry],
        env: cwd ? [{ name: "PI_SCOUT_CWD", value: cwd }] : [],
      },
    ];
  } catch {
    return [];
  }
}

/**
 * Text of a message/thought chunk. ACP puts a single content block on chunks
 * and an array of `ToolCallContent` parts on tool calls, so both shapes appear
 * on the same field.
 */
function textContent(content: SessionUpdate["content"]): string {
  if (!content) return "";
  if (Array.isArray(content)) return content.map((part) => part?.text ?? "").join("");
  return content.text ?? "";
}

/** First `diff` part of a tool call, which carries the edited file's contents. */
function diffPart(content: SessionUpdate["content"]): SessionContent | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.find((part) => part?.type === "diff");
}
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Default inactivity limit (10 minutes) when a task/prompt omits an explicit wall-clock cap. */
export const PROMPT_TIMEOUT_FLOOR_MS = 600_000;
/** Inactivity limit (30 minutes of complete ACP silence) for interactive pipe turns. */
export const PIPE_IDLE_TIMEOUT_MS = 1_800_000;
/** Grace window after sending `session/cancel` before killing a hung process. */
const CANCEL_GRACE_MS = 3_000;
const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  elicitation: { form: {}, url: {} },
};
const MAX_TIMER_MS = 2_147_483_647;

/** Validate a requested config value against what the session advertises. */
function planConfig(
  configOptions: ConfigOption[] | undefined,
  wanted: Record<string, string | undefined>
): Array<{ configId: string; value: string }> {
  const changes: Array<{ configId: string; value: string }> = [];
  for (const [configId, value] of Object.entries(wanted)) {
    if (!value) continue;
    const option = configOptions?.find((candidate) => candidate.id === configId);
    if (!option) continue;
    const allowed = (option.options ?? [])
      .map((o) => o.value)
      .filter((v): v is string => Boolean(v));
    // `agy` silently ignores a value it does not offer, so a typo or a variant
    // id such as `gemini-4-hydrogen-low` would look like success while changing
    // nothing. Fail loudly instead.
    if (allowed.length > 0 && !allowed.includes(value)) {
      throw new AcpError(
        `Antigravity rejected ${configId}="${value}". Allowed: ${allowed.join(", ")}.` +
          (configId === "model"
            ? " Use the base model id; choose reasoning effort with 'effort' instead of a -low/-high suffix."
            : "")
      );
    }
    if (option.currentValue === value) continue;
    changes.push({ configId, value });
  }
  return changes;
}

/**
 * Apply the requested model/effort to a session.
 *
 * Both `session/new` and `session/resume` return the same `configOptions`, so a
 * resumed session is re-pointed at the currently selected model here rather
 * than by starting over.
 */
async function applyConfig(
  client: AcpClient,
  result: SessionNewResult,
  config: ConversationConfig
): Promise<void> {
  for (const change of planConfig(result.configOptions, {
    model: config.model,
    thought_level: config.effort,
  })) {
    const updated = await client.request<{ configOptions?: ConfigOption[] }>(
      "session/set_config_option",
      { sessionId: result.sessionId, configId: change.configId, value: change.value }
    );
    if (updated?.configOptions) result.configOptions = updated.configOptions;
  }
}

function recordCurrentMode(result: SessionNewResult, modeId: string): void {
  if (result.modes) {
    result.modes.currentModeId = modeId;
  } else {
    result.modes = { currentModeId: modeId };
  }
  const modeOption = result.configOptions?.find((option) => option.id === "mode");
  if (modeOption) modeOption.currentValue = modeId;
}

/**
 * Determine the session's non-plan mode id so exiting Plan Mode preserves
 * whatever `agy` mode (e.g. `default` or `accept-edits`) the session started with.
 */
function resolveImplementModeId(result: SessionNewResult): string {
  const current = result.modes?.currentModeId;
  if (current && current !== "plan") return current;
  const available = (result.modes?.availableModes ?? [])
    .map((mode) => mode.id)
    .filter((id): id is string => Boolean(id));
  if (available.length === 0 || available.includes("default")) return "default";
  return available.find((id) => id !== "plan") ?? "default";
}

async function applyMode(
  client: AcpClient,
  result: SessionNewResult,
  implementModeId: string,
  mode: AgyExecutionMode
): Promise<void> {
  const currentModeId =
    result.modes?.currentModeId ??
    result.configOptions?.find((option) => option.id === "mode")?.currentValue;
  const availableModes = (result.modes?.availableModes ?? [])
    .map((entry) => entry.id)
    .filter((id): id is string => Boolean(id));

  if (mode === "plan") {
    if (availableModes.length > 0 && !availableModes.includes("plan")) {
      throw new AcpError(
        `Antigravity rejected mode "plan". Allowed: ${availableModes.join(", ")}.`
      );
    }
    if (currentModeId === "plan") return;
    await client.request("session/set_mode", { sessionId: result.sessionId, modeId: "plan" });
    recordCurrentMode(result, "plan");
    return;
  }

  // Only leave plan mode when the session is actually in it; otherwise keep
  // whatever non-plan mode the agent started with (and avoid sending
  // session/set_mode to older binaries that do not advertise modes).
  if (currentModeId !== "plan") return;
  await client.request("session/set_mode", {
    sessionId: result.sessionId,
    modeId: implementModeId,
  });
  recordCurrentMode(result, implementModeId);
}

/**
 * Run an attach/fork request while discarding any `session/update` replay
 * notifications emitted by the agent before the response arrives.
 */
async function withDiscardedUpdates<T>(client: AcpClient, fn: () => Promise<T>): Promise<T> {
  const discard = () => {};
  client.onNotification("session/update", discard);
  try {
    return await fn();
  } finally {
    client.onNotification("session/update", undefined);
  }
}

async function initializeClient(
  timeoutMs = INITIALIZE_TIMEOUT_MS,
  spawnOptions?: AcpSpawnOptions
): Promise<AcpClient> {
  const client = AcpClient.spawn("agy", ["acp"], spawnOptions);
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: CLIENT_CAPABILITIES,
      },
      timeoutMs
    );
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export interface TurnHandlers {
  onProgress?: (progress: AntigravityProgress) => void;
  onPermission?: (request: PermissionRequest) => Promise<boolean>;
  onElicitation?: (request: ElicitationRequest) => Promise<ElicitationResponse>;
  /** Fires right after the initial `session/prompt` request has been sent. */
  onTurnStarted?: () => void;
  /** Fires after a permission or elicitation request settles. */
  onInteractionSettled?: () => void;
  signal?: AbortSignal;
  /** Optional images attached to the prompt. */
  images?: ImageContent[];
  /** Wall-clock limit in ms (`0` disables; omit to rely on `idleTimeoutMs`). */
  timeoutMs?: number;
  /** Inactivity limit in ms (`0` disables; defaults to `PROMPT_TIMEOUT_FLOOR_MS` when both are omitted). */
  idleTimeoutMs?: number;
}

interface ActiveTurnState {
  pendingPrompts: Set<Promise<void>>;
  results: PromptResult[];
  fatalError?: unknown;
  wallTimeoutMs: number;
  idleTimeoutMs: number;
  activeInteractions: number;
  aborted: boolean;
  onInteractionSettled?: () => void;
}

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
] as const;

function mergeTurnUsage(results: PromptResult[]): PromptUsage | undefined {
  const usages = results.map((r) => r.usage).filter((u): u is PromptUsage => Boolean(u));
  if (usages.length === 0) return undefined;
  if (usages.length === 1) return usages[0];
  const merged: PromptUsage = {};
  for (const key of USAGE_KEYS) {
    let sum = 0;
    let seen = false;
    for (const usage of usages) {
      const value = usage[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        sum += value;
        seen = true;
      }
    }
    if (seen) merged[key] = sum;
  }
  return merged;
}

function isSteerBlockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /waiting for a permission or question answer/i.test(message);
}

export interface TurnResult {
  text: string;
  thought: string;
  tools: ToolCallRecord[];
  usage?: PromptUsage;
  stopReason?: string;
  context?: { used: number; size: number };
  /** Session title emitted via `session_info_update`, when reported. */
  title?: string;
  /** Milliseconds from prompt submission to the first streamed token. */
  ttftMs?: number;
  /** Milliseconds spanned by streamed token output; used for throughput. */
  decodeMs?: number;
}

/**
 * One multi-turn ACP conversation.
 *
 * `open()` performs the handshake and `session/new`; `send()` runs one turn.
 * Notifications are wired once and reset per turn.
 */
export class Conversation {
  private readonly implementModeId: string;
  private configureQueue: Promise<void> = Promise.resolve();
  private activeTurn?: ActiveTurnState;

  private constructor(
    private readonly client: AcpClient,
    private readonly ownsClient: boolean,
    private result: SessionNewResult
  ) {
    this.implementModeId = resolveImplementModeId(result);
  }

  static async start(
    client: AcpClient,
    cwd: string,
    ownsClient: boolean,
    config: ConversationConfig = {}
  ): Promise<Conversation> {
    const result = await client.request<SessionNewResult>(
      "session/new",
      { cwd, mcpServers: resolveAcpMcpServers(cwd) },
      HANDSHAKE_TIMEOUT_MS
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a session id");

    const conversation = new Conversation(client, ownsClient, result);
    await conversation.configure(config);
    return conversation;
  }

  /**
   * Attach to an existing Antigravity session so its history, artifacts, and
   * plan context continue.
   *
   * `session/resume` is used rather than `session/load`: verified on `agy`
   * 1.5.24, resume returns the session info without replaying history, while
   * load replays every prior turn as `session/update` notifications *before* its
   * own response (which would duplicate the transcript Pi already has). The
   * discarded handler below is insurance for agent versions that do replay.
   */
  static async resume(
    client: AcpClient,
    sessionId: string,
    ownsClient: boolean,
    config: ConversationConfig = {},
    cwd?: string
  ): Promise<Conversation> {
    // History replay is never wanted here, because Pi already renders its own
    // transcript on `pi -r`. Wire a discarding handler for the whole attach and
    // use it explicitly for `session/load`, which does replay.
    const mcpServers = resolveAcpMcpServers(cwd);
    const result = await withDiscardedUpdates(client, async () => {
      try {
        return await client.request<SessionNewResult>(
          "session/resume",
          { sessionId, mcpServers },
          HANDSHAKE_TIMEOUT_MS
        );
      } catch (error) {
        // Verified on 1.5.24, a session whose index could not be read says
        // "…retry, or load it with session/load". Honor that once before
        // reporting the session gone: load restores the same session id.
        const message = error instanceof Error ? error.message : String(error);
        if (!/session\/load/i.test(message)) throw error;
        return await client.request<SessionNewResult>(
          "session/load",
          { sessionId, mcpServers },
          HANDSHAKE_TIMEOUT_MS
        );
      }
    });
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a session id");
    if (result.sessionId !== sessionId) {
      throw new AcpError(
        `Antigravity resumed a different session (${result.sessionId}) than requested (${sessionId})`
      );
    }

    const conversation = new Conversation(client, ownsClient, result);
    await conversation.configure(config);
    return conversation;
  }

  /**
   * Fork an existing Antigravity session into a brand-new `sessionId` that
   * carries a copy of the parent's history, artifacts, and plan context.
   */
  static async fork(
    client: AcpClient,
    sessionId: string,
    cwd: string,
    ownsClient: boolean,
    config: ConversationConfig = {}
  ): Promise<Conversation> {
    const result = await withDiscardedUpdates(
      client,
      async () =>
        await client.request<SessionNewResult>(
          "session/fork",
          { sessionId, cwd, mcpServers: resolveAcpMcpServers(cwd) },
          HANDSHAKE_TIMEOUT_MS
        )
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a forked session id");
    if (result.sessionId === sessionId) {
      throw new AcpError(
        `Antigravity fork returned the parent session (${sessionId}) instead of a new session`
      );
    }

    const conversation = new Conversation(client, ownsClient, result);
    await conversation.configure(config);
    return conversation;
  }

  get sessionId(): string {
    return this.result.sessionId!;
  }

  get tier(): { name?: string; id?: string } | undefined {
    return this.result._meta?.antigravity?.tier;
  }

  get model(): string | undefined {
    return (
      this.result.configOptions?.find((option) => option.id === "model")?.currentValue ??
      this.result.models?.currentModelId
    );
  }

  get mode(): string | undefined {
    return (
      this.result.modes?.currentModeId ??
      this.result.configOptions?.find((option) => option.id === "mode")?.currentValue
    );
  }

  /** Re-point the conversation at a different model, effort, or execution mode. */
  configure(config: ConversationConfig): Promise<void> {
    const next = this.configureQueue
      .catch(() => {})
      .then(async () => {
        await applyConfig(this.client, this.result, config);
        if (config.mode) {
          await applyMode(this.client, this.result, this.implementModeId, config.mode);
        }
      });
    this.configureQueue = next;
    return next;
  }

  async send(task: string, handlers: TurnHandlers = {}): Promise<TurnResult> {
    const progress: AntigravityProgress = { text: "", thought: "", tools: [] };
    // Timing for telemetry: first token (TTFT) and the decode window (TPS).
    const requestedAt = Date.now();
    let firstTokenAt: number | undefined;
    let lastTokenAt: number | undefined;
    const markToken = () => {
      const now = Date.now();
      firstTokenAt ??= now;
      lastTokenAt = now;
    };
    const toolIndex = new Map<string, ToolCallRecord & { startedAt?: number }>();
    const elicitationResults = new Map<string, AskUserResultDetails>();
    const consumedTranscriptSteps = new Set<number>();
    const wallTimeoutMs =
      handlers.timeoutMs !== undefined && handlers.timeoutMs > 0 ? handlers.timeoutMs : 0;
    const idleTimeoutMs =
      handlers.idleTimeoutMs !== undefined
        ? Math.max(0, handlers.idleTimeoutMs)
        : handlers.timeoutMs === undefined
          ? PROMPT_TIMEOUT_FLOOR_MS
          : 0;

    const emit = () =>
      handlers.onProgress?.({
        text: progress.text,
        thought: progress.thought,
        tools: progress.tools,
        context: progress.context,
        title: progress.title,
      });

    this.client.onNotification("session/update", (params) => {
      const update = (params as { update?: SessionUpdate } | undefined)?.update;
      if (!update) return;
      switch (update.sessionUpdate) {
        case "session_info_update": {
          const title = typeof update.title === "string" ? update.title.trim() : "";
          if (title && title !== progress.title) {
            progress.title = title;
            emit();
          }
          return;
        }
        case "current_mode_update":
          if (typeof update.currentModeId === "string" && update.currentModeId) {
            recordCurrentMode(this.result, update.currentModeId);
          }
          return;
        case "config_option_update":
          if (Array.isArray(update.configOptions)) {
            this.result.configOptions = update.configOptions;
          }
          return;
        case "usage_update":
          if (typeof update.used === "number" && typeof update.size === "number") {
            progress.context = { used: update.used, size: update.size };
            emit();
          }
          return;
        case "agent_message_chunk":
          markToken();
          progress.text += textContent(update.content);
          emit();
          return;
        case "agent_thought_chunk":
          markToken();
          progress.thought += textContent(update.content);
          emit();
          return;
        case "tool_call": {
          // The pending call already carries the intended diff (ACP sends it with
          // the permission request), so an edit previews before it settles.
          const pendingDiff = diffPart(update.content) ?? update.diffContent?.find((part) => part.type === "diff");
          const entry: ToolCallRecord & { startedAt?: number } = {
            id: update.toolCallId,
            name: update.name ?? "tool",
            title: update.title ?? "",
            kind: update.kind,
            args: update.args,
            status: update.status,
            startedAt: Date.now(),
            diff: pendingDiff
              ? { path: pendingDiff.path, oldText: pendingDiff.oldText, newText: pendingDiff.newText }
              : undefined,
          };
          if (update.toolCallId) {
            const buffered = elicitationResults.get(update.toolCallId);
            if (buffered) {
              entry.askUser = buffered;
              elicitationResults.delete(update.toolCallId);
            }
            toolIndex.set(update.toolCallId, entry);
          }
          progress.tools.push(entry);
          emit();
          return;
        }
        case "tool_call_update": {
          const entry = update.toolCallId ? toolIndex.get(update.toolCallId) : undefined;
          const toolName = update.name ?? entry?.name ?? "tool";
          const toolKind = update.kind ?? entry?.kind;
          const isCommandTool = toolName === "run_command" || toolKind === "execute";
          const isSearchTool = toolName === "search_web" || toolKind === "search";
          const rawOutput = update.rawOutput?.output;
          const settledStatus =
            typeof update.status === "string" &&
            (update.status.toLowerCase().includes("complet") ||
              update.status === "failed" ||
              update.status === "cancelled");

          let spooledError: string | undefined;
          let searchRawOutput = rawOutput;
          if (isSearchTool && !searchRawOutput?.trim() && settledStatus) {
            const spooled = consumeSpooledToolOutput(this.client.toolOutputDir, update.toolCallId);
            if (spooled) {
              searchRawOutput = spooled.result;
              spooledError = spooled.error;
            } else if (!entry?.output) {
              const args = update.args ?? entry?.args;
              const queryArg =
                typeof args?.query === "string"
                  ? args.query
                  : typeof args?.Query === "string"
                    ? args.Query
                    : undefined;
              searchRawOutput = readTranscriptSearchOutput(
                this.sessionId,
                queryArg,
                consumedTranscriptSteps
              );
            }
          }

          // run_command returns an envelope, not raw stdout. `exit_code` is the
          // snake_case field the agent actually sends.
          // search_web omits rawOutput over ACP, so normalize the hook/transcript
          // summary into Pi's web_search format when present.
          const normalized = isCommandTool
            ? normalizeCommandOutput(rawOutput)
            : isSearchTool
              ? {
                  output: normalizeSearchWebOutput(
                    searchRawOutput,
                    typeof (update.args ?? entry?.args)?.query === "string"
                      ? ((update.args ?? entry?.args)?.query as string)
                      : undefined
                  ),
                }
              : { output: rawOutput ?? "" };
          const output = normalized.output;
          const exitCode = update.rawOutput?.exit_code ?? update.rawOutput?.exitCode;
          const diff = diffPart(update.content) ?? update.diffContent?.find((part) => part.type === "diff");
          if (
            output === undefined &&
            diff === undefined &&
            update.error === undefined &&
            spooledError === undefined &&
            entry === undefined
          ) {
            return;
          }
          const target: ToolCallRecord & { startedAt?: number } = entry ?? {
            id: update.toolCallId,
            name: toolName,
            title: update.title ?? "",
            kind: toolKind,
            args: update.args,
            startedAt: Date.now(),
          };
          if (!entry) {
            if (update.toolCallId) {
              const buffered = elicitationResults.get(update.toolCallId);
              if (buffered) {
                target.askUser = buffered;
                elicitationResults.delete(update.toolCallId);
              }
              toolIndex.set(update.toolCallId, target);
            }
            progress.tools.push(target);
          }
          if (update.status) target.status = update.status;
          if (output !== undefined && (output !== "" || target.output === undefined)) {
            target.output = output;
          }
          if (typeof exitCode === "number") target.exitCode = exitCode;
          else if ("exitCode" in normalized && typeof normalized.exitCode === "number") {
            target.exitCode = normalized.exitCode;
          }
          if ("truncated" in normalized && normalized.truncated) {
            target.truncated = true;
            target.fullOutputPath = normalized.fullOutputPath;
          }
          if (update.error?.message) target.error = update.error.message;
          else if (spooledError) target.error = spooledError;
          if (diff) {
            target.diff = {
              path: diff.path,
              oldText: diff.oldText,
              newText: diff.newText,
            };
          }
          if (target.startedAt !== undefined) target.durationMs = Date.now() - target.startedAt;
          emit();
          return;
        }
        default:
          return;
      }
    });

    const runInteraction = async <T>(fn: () => Promise<T>): Promise<T> => {
      const turn = this.activeTurn;
      if (turn) turn.activeInteractions += 1;
      try {
        return await fn();
      } finally {
        if (turn) {
          turn.activeInteractions = Math.max(0, turn.activeInteractions - 1);
          if (turn.activeInteractions === 0) {
            turn.onInteractionSettled?.();
          }
        }
      }
    };

    this.client.onRequest("session/request_permission", async (params) => {
      return await runInteraction(async () => {
        const request = params as PermissionRequest;
        const options = request.options ?? [];
        const allowOption =
          options.find((option) => option.kind === "allow_once" || option.kind === "allow_always") ??
          options.find((option) => option.optionId === "allow");
        const denyOption =
          options.find((option) => option.kind === "reject_once" || option.kind === "reject_always") ??
          options.find((option) => option.optionId === "deny");

        // Deny when no approval channel exists. Never silently allow.
        let allowed = false;
        if (handlers.onPermission) {
          try {
            allowed = await handlers.onPermission(request);
          } catch {
            allowed = false;
          }
        }
        const chosen = allowed ? allowOption ?? denyOption : denyOption ?? allowOption;
        return { outcome: { outcome: "selected", optionId: chosen?.optionId } };
      });
    });

    this.client.onRequest("elicitation/create", async (params) => {
      return await runInteraction(async () => {
        const request = (params && typeof params === "object" ? params : {}) as ElicitationRequest;
        let response: ElicitationResponse;
        if (!handlers.onElicitation) {
          response = { action: "decline" };
        } else {
          try {
            response = await handlers.onElicitation(request);
          } catch {
            response = { action: "cancel" };
          }
        }
        const details = summarizeElicitationResponse(request, response);
        const isSettledStatus = (status?: string) => {
          const lowered = status?.toLowerCase() ?? "";
          return lowered.includes("complet") || lowered === "failed" || lowered === "cancelled";
        };
        const target =
          (request.toolCallId ? toolIndex.get(request.toolCallId) : undefined) ??
          [...progress.tools].reverse().find((call) => call.name === "ask_question" && !isSettledStatus(call.status));
        if (target) {
          target.askUser = details;
        } else if (request.toolCallId) {
          elicitationResults.set(request.toolCallId, details);
        }
        return response;
      });
    });

    // Notify `session/cancel` so the agent aborts the active turn cleanly and
    // keeps the session process warm; fall back to closing the client if an
    // older agent does not settle within the grace window.
    let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const abortListener = () => {
      if (this.activeTurn) this.activeTurn.aborted = true;
      this.client.notify("session/cancel", { sessionId: this.sessionId });
      cancelGraceTimer = setTimeout(() => {
        this.client.close();
      }, CANCEL_GRACE_MS);
      cancelGraceTimer.unref?.();
    };
    if (handlers.signal?.aborted) {
      abortListener();
    } else {
      handlers.signal?.addEventListener("abort", abortListener, { once: true });
    }

    const promptBlocks: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [];
    if (task.length > 0) {
      promptBlocks.push({ type: "text", text: task });
    }
    for (const image of handlers.images ?? []) {
      if (image?.data && image?.mimeType) {
        promptBlocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }
    }
    if (promptBlocks.length === 0) {
      promptBlocks.push({ type: "text", text: task });
    }

    const turn: ActiveTurnState = {
      pendingPrompts: new Set(),
      results: [],
      wallTimeoutMs,
      idleTimeoutMs,
      activeInteractions: 0,
      aborted: Boolean(handlers.signal?.aborted),
      onInteractionSettled: handlers.onInteractionSettled,
    };
    this.activeTurn = turn;

    const trackInitial = this.trackPromptRequest(
      turn,
      this.client.request<PromptResult>(
        "session/prompt",
        { sessionId: this.sessionId, prompt: promptBlocks },
        { timeoutMs: wallTimeoutMs, idleTimeoutMs }
      )
    );
    handlers.onTurnStarted?.();

    try {
      while (turn.pendingPrompts.size > 0) {
        await Promise.allSettled([...turn.pendingPrompts]);
      }
      if (turn.fatalError !== undefined) {
        throw turn.fatalError;
      }
    } finally {
      void trackInitial;
      if (this.activeTurn === turn) this.activeTurn = undefined;
      if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
      handlers.signal?.removeEventListener("abort", abortListener);
      // Stop routing updates/requests to this turn's buffers even if prompt failed.
      this.client.onNotification("session/update", undefined);
      this.client.onRequest("session/request_permission", undefined);
      this.client.onRequest("elicitation/create", undefined);
    }

    const finalResult = turn.results.at(-1);
    return {
      text: progress.text,
      thought: progress.thought,
      tools: progress.tools,
      usage: mergeTurnUsage(turn.results),
      stopReason: finalResult?.stopReason,
      context: progress.context,
      title: progress.title,
      ttftMs: firstTokenAt !== undefined ? firstTokenAt - requestedAt : undefined,
      decodeMs:
        firstTokenAt !== undefined && lastTokenAt !== undefined
          ? Math.max(0, lastTokenAt - firstTokenAt)
          : undefined,
    };
  }

  /**
   * Steer the currently running turn by sending another `session/prompt` on
   * the same `sessionId`. Returns `"blocked"` while a permission or
   * elicitation prompt is awaiting an answer, or `"idle"` if no turn is active.
   */
  steer(text: string, options?: { onBlocked?: () => void }): "sent" | "blocked" | "idle" {
    const turn = this.activeTurn;
    if (!turn || turn.aborted || turn.pendingPrompts.size === 0) return "idle";
    if (turn.activeInteractions > 0) return "blocked";

    this.trackPromptRequest(
      turn,
      this.client.request<PromptResult>(
        "session/prompt",
        { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
        { timeoutMs: turn.wallTimeoutMs, idleTimeoutMs: turn.idleTimeoutMs }
      ),
      (error) => {
        if (isSteerBlockedError(error)) {
          options?.onBlocked?.();
          return true;
        }
        return false;
      }
    );
    return "sent";
  }

  private trackPromptRequest(
    turn: ActiveTurnState,
    requestPromise: Promise<PromptResult>,
    ignoreError?: (error: unknown) => boolean
  ): Promise<void> {
    const tracked = requestPromise
      .then(
        (result) => {
          turn.results.push(result);
        },
        (error) => {
          if (ignoreError?.(error)) return;
          turn.fatalError ??= error;
        }
      )
      .finally(() => {
        turn.pendingPrompts.delete(tracked);
      });
    turn.pendingPrompts.add(tracked);
    return tracked;
  }

  close(): void {
    this.activeTurn = undefined;
    this.client.onNotification("session/update", undefined);
    this.client.onRequest("session/request_permission", undefined);
    this.client.onRequest("elicitation/create", undefined);
    if (this.ownsClient) this.client.close();
  }
}

/** One-shot delegation over a private agent process. */
export async function runTaskAcp(options: AntigravityTaskOptions): Promise<AntigravityTaskResult> {
  const startedAt = Date.now();
  const client = AcpClient.spawn("agy", ["acp"], buildAcpSpawnOptions(options.cwd));
  const wallTimeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_TIMER_MS)
      : 0;
  const idleTimeoutMs = options.timeoutMs === undefined ? PROMPT_TIMEOUT_FLOOR_MS : 0;
  let timedOut = false;
  const taskAbort = new AbortController();
  const onAbort = () => taskAbort.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    wallTimeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          taskAbort.abort();
        }, wallTimeoutMs)
      : undefined;

  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: CLIENT_CAPABILITIES,
      },
      INITIALIZE_TIMEOUT_MS
    );

    const conversation = await Conversation.start(client, options.cwd, true, {
      model: options.model,
      effort: options.effort,
      mode: options.mode,
    });
    const turn = await conversation.send(options.task, {
      onProgress: options.onProgress,
      onPermission: options.onPermission,
      onElicitation: options.onElicitation,
      signal: taskAbort.signal,
      timeoutMs: wallTimeoutMs,
      idleTimeoutMs,
    });

    if (timedOut && !options.signal?.aborted) {
      throw new AcpError(`Antigravity task timed out after ${wallTimeoutMs}ms`);
    }
    if (options.signal?.aborted) {
      throw new AcpError("Antigravity task aborted");
    }

    return {
      text: turn.text,
      thought: turn.thought,
      tools: turn.tools,
      usage: turn.usage,
      stopReason: turn.stopReason,
      sessionId: conversation.sessionId,
      model: conversation.model,
      tier: conversation.tier,
      context: turn.context,
      durationMs: Date.now() - startedAt,
      transport: "acp",
    };
  } catch (error) {
    if (timedOut && !options.signal?.aborted) {
      throw new AcpError(`Antigravity task timed out after ${wallTimeoutMs}ms`, error);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    client.close();
  }
}

/**
 * Open a long-lived conversation on the shared agent.
 *
 * `resumeId` continues an existing Antigravity session instead of creating one.
 * Returns `undefined` when the shared agent cannot be started, so callers can
 * fall back or report cleanly.
 */
async function openAgent(
  cwd: string,
  config: ConversationConfig,
  resumeId?: string
): Promise<Conversation | undefined> {
  let client: AcpClient | undefined;
  try {
    client = await initializeClient(INITIALIZE_TIMEOUT_MS, buildAcpSpawnOptions(cwd));
    return resumeId
      ? await Conversation.resume(client, resumeId, true, config, cwd)
      : await Conversation.start(client, cwd, true, config);
  } catch {
    client?.close();
    return undefined;
  }
}

export async function openConversation(
  cwd: string,
  config: ConversationConfig = {}
): Promise<Conversation | undefined> {
  return openAgent(cwd, config);
}

async function connectAndAttach(
  attach: (client: AcpClient) => Promise<Conversation>,
  spawnOptions?: AcpSpawnOptions
): Promise<Conversation> {
  let client: AcpClient | undefined;
  try {
    client = await initializeClient(INITIALIZE_TIMEOUT_MS, spawnOptions);
    return await attach(client);
  } catch (error) {
    client?.close();
    throw error instanceof Error ? error : new AcpError(String(error));
  }
}

/**
 * Continue an existing Antigravity session.
 *
 * Unlike `openConversation` this reports *why* it failed: a binding is only
 * dropped when Antigravity no longer knows the session, not when the agent
 * could not be started at all.
 */
export async function resumeConversation(
  sessionId: string,
  config: ConversationConfig = {},
  cwd?: string
): Promise<Conversation> {
  return connectAndAttach(
    (client) => Conversation.resume(client, sessionId, true, config, cwd),
    buildAcpSpawnOptions(cwd)
  );
}

/**
 * Fork an existing Antigravity session into a new independent `sessionId`
 * carrying the parent's history and context.
 */
export async function forkConversation(
  sessionId: string,
  cwd: string,
  config: ConversationConfig = {}
): Promise<Conversation> {
  return connectAndAttach(
    (client) => Conversation.fork(client, sessionId, cwd, true, config),
    buildAcpSpawnOptions(cwd)
  );
}
