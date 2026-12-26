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
import type { AskUserResultDetails } from "../feedback/types.ts";
import type { AntigravityToolPermission } from "../../ux/settings/types.ts";
import { AcpClient, AcpError, type AcpSpawnOptions } from "./acp-client.ts";
import { clampAgyContextUsage } from "./catalog.ts";
import { resolveAcpLaunchConfig, resolveAgyCommand } from "./detect.ts";
import { summarizeElicitationResponse } from "./elicitation.ts";
import { normalizeToolOutput } from "./normalize.ts";
import { parseSteps } from "./steps-widget.ts";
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
} from "./types.ts";

export interface ConversationConfig {
  model?: string;
  effort?: string;
  mode?: AgyExecutionMode;
  toolPermission?: AntigravityToolPermission;
}

const INITIALIZE_TIMEOUT_MS = 30_000;

function buildAcpSpawnOptions(cwd?: string, extraEnv?: NodeJS.ProcessEnv): AcpSpawnOptions {
  const env: NodeJS.ProcessEnv = extraEnv ? { ...extraEnv } : {};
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

interface TranscriptToolCall {
  name?: unknown;
  args?: unknown;
}

interface TranscriptStep {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  content?: unknown;
  tool_calls?: TranscriptToolCall[];
}

const DECORATOR_ARG_KEYS = new Set(["toolsummary", "toolaction"]);

function stripDecoratorArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (DECORATOR_ARG_KEYS.has(key.toLowerCase())) continue;
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function argsMatch(a: unknown, b: unknown): boolean {
  const left = stripDecoratorArgs(a);
  const right = stripDecoratorArgs(b);
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length === 0 || rightKeys.length === 0) return false;
  return stableJson(left) === stableJson(right);
}

/**
 * Best-effort fallback for settled Antigravity tools whose ACP `tool_call_update`
 * omits both `rawOutput` and `content` (observed on `search_web`, `manage_task`,
 * `manage_subagents`, and other `kind: "other"` tools).
 *
 * `transcript_full.jsonl` logs each `PLANNER_RESPONSE.tool_calls[]` batch
 * followed 1-to-1 by its `GENERIC` tool result steps. We only scan steps from
 * the current turn (after the latest `USER_INPUT`) and track consumed step
 * indices so repeated calls in one turn never collide.
 */
function readTranscriptToolOutput(
  sessionId: string | undefined,
  toolName: string,
  args: Record<string, unknown> | undefined,
  consumedSteps: Set<number>
): { output: string; isError: boolean } | undefined {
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
    const steps: Array<{ index: number; step: TranscriptStep }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const step = JSON.parse(line) as TranscriptStep;
        const stepIndex = typeof step.step_index === "number" ? step.step_index : i;
        steps.push({ index: stepIndex, step });
      } catch {
        continue;
      }
    }

    let turnStart = 0;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i]!.step.type === "USER_INPUT") {
        turnStart = i + 1;
        break;
      }
    }
    const turnSteps = steps.slice(turnStart);

    interface PairedResult {
      callName: string;
      callArgs: unknown;
      stepIndex: number;
      content: string;
      isError: boolean;
    }

    const pairs: PairedResult[] = [];
    for (let i = 0; i < turnSteps.length; i += 1) {
      const current = turnSteps[i]!.step;
      if (current.type !== "PLANNER_RESPONSE" || !Array.isArray(current.tool_calls) || current.tool_calls.length === 0) {
        continue;
      }
      const genericSteps: Array<{ index: number; step: TranscriptStep }> = [];
      for (let j = i + 1; j < turnSteps.length; j += 1) {
        const candidate = turnSteps[j]!;
        if (candidate.step.type === "PLANNER_RESPONSE" || candidate.step.type === "USER_INPUT") break;
        if (candidate.step.type === "GENERIC" && typeof candidate.step.content === "string") {
          genericSteps.push(candidate);
        }
      }
      const count = Math.min(current.tool_calls.length, genericSteps.length);
      for (let k = 0; k < count; k += 1) {
        const call = current.tool_calls[k];
        const result = genericSteps[k]!;
        if (typeof call?.name !== "string" || !call.name) continue;
        const status = typeof result.step.status === "string" ? result.step.status.trim().toLowerCase() : "";
        pairs.push({
          callName: call.name,
          callArgs: call.args,
          stepIndex: result.index,
          content: result.step.content as string,
          isError: status === "error" || status === "failed",
        });
      }
    }

    // 1. Exact tool name + args match in call order.
    const exactMatch = pairs.find(
      (pair) => !consumedSteps.has(pair.stepIndex) && pair.callName === toolName && argsMatch(pair.callArgs, args)
    );
    if (exactMatch) {
      consumedSteps.add(exactMatch.stepIndex);
      return { output: exactMatch.content, isError: exactMatch.isError };
    }

    // 2. Fallback to tool name match in call order (e.g. when a hook overwrote args).
    const nameMatch = pairs.find((pair) => !consumedSteps.has(pair.stepIndex) && pair.callName === toolName);
    if (nameMatch) {
      consumedSteps.add(nameMatch.stepIndex);
      return { output: nameMatch.content, isError: nameMatch.isError };
    }

    // 3. Legacy search_web content-prefix fallback when planner tool_calls are absent.
    if (toolName === "search_web") {
      const query =
        typeof args?.query === "string"
          ? args.query
          : typeof args?.Query === "string"
            ? args.Query
            : undefined;
      const expectedPrefix = query ? `The search for "${query}" returned the following summary:` : undefined;
      let fallbackContent: { stepIndex: number; content: string } | undefined;
      for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
        const candidate = turnSteps[i]!;
        if (candidate.step.type !== "GENERIC" || typeof candidate.step.content !== "string") continue;
        if (consumedSteps.has(candidate.index)) continue;
        const body = candidate.step.content.replace(/^(?:Created At|Completed At):[^\n]*\n+/gim, "").trim();
        if (!/^The search for .* returned the following summary:/i.test(body)) continue;
        if (expectedPrefix && body.startsWith(expectedPrefix)) {
          consumedSteps.add(candidate.index);
          return { output: candidate.step.content, isError: false };
        }
        fallbackContent ??= { stepIndex: candidate.index, content: candidate.step.content };
      }
      if (!expectedPrefix && fallbackContent) {
        consumedSteps.add(fallbackContent.stepIndex);
        return { output: fallbackContent.content, isError: false };
      }
    }
  } catch {
    // Best-effort fallback only.
  }
  return undefined;
}

/**
 * Text of a message/thought chunk. ACP puts a single content block on chunks
 * and an array of `ToolCallContent` parts on tool calls, so both shapes appear
 * on the same field.
 */
export function textContent(content: SessionUpdate["content"]): string {
  if (!content) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || part.type === "diff") return "";
        if (typeof part.text === "string") return part.text;
        if (part.type === "content" && typeof part.content?.text === "string") return part.content.text;
        return "";
      })
      .join("");
  }
  if (content.type === "diff") return "";
  if (typeof content.text === "string") return content.text;
  if (content.type === "content" && typeof content.content?.text === "string") return content.content.text;
  return "";
}

/**
 * Extract tool output text and exit code from all ACP `tool_call_update` shapes:
 * - plain string `rawOutput` (observed on `read_file`)
 * - structured `rawOutput` object (`output` / `result` / `content` / `text` or JSON fallback)
 * - non-diff text/content blocks in `update.content` (`{ type: "content", content: { type: "text", text } }`)
 */
export function extractAcpToolOutput(update: SessionUpdate): { output?: string; exitCode?: number } {
  const raw = update.rawOutput;
  let exitCode: number | undefined;
  let rawText: string | undefined;

  if (typeof raw === "string") {
    rawText = raw;
  } else if (raw && typeof raw === "object") {
    if (typeof raw.exit_code === "number") exitCode = raw.exit_code;
    else if (typeof raw.exitCode === "number") exitCode = raw.exitCode;

    if (typeof raw.output === "string") rawText = raw.output;
    else if (typeof raw.result === "string") rawText = raw.result;
    else if (typeof raw.content === "string") rawText = raw.content;
    else if (typeof raw.text === "string") rawText = raw.text;
  }

  if (rawText === undefined && update.content) {
    const parts = Array.isArray(update.content) ? update.content : [update.content];
    const texts: string[] = [];
    for (const part of parts) {
      if (!part || part.type === "diff") continue;
      if (typeof part.text === "string" && part.text) texts.push(part.text);
      else if (part.type === "content" && typeof part.content?.text === "string" && part.content.text) {
        texts.push(part.content.text);
      }
    }
    if (texts.length > 0) {
      rawText = texts.join("\n");
    }
  }

  if (rawText === undefined && raw && typeof raw === "object") {
    const payloadKeys = Object.keys(raw).filter((key) => key !== "exit_code" && key !== "exitCode");
    if (payloadKeys.length > 0) {
      try {
        rawText = JSON.stringify(raw, null, 2);
      } catch {
        // ignore unserializable rawOutput
      }
    }
  }

  return { output: rawText, exitCode };
}

/** First `diff` part of a tool call, which carries the edited file's contents. */
export function diffPart(content: SessionUpdate["content"]): SessionContent | undefined {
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
async function withDiscardedUpdates<T>(
  client: AcpClient,
  fn: () => Promise<T>,
  onTitle?: (title: string) => void
): Promise<T> {
  const discard = (params: unknown) => {
    const update = (params as { update?: SessionUpdate } | undefined)?.update;
    if (update?.sessionUpdate === "session_info_update") {
      const title = typeof update.title === "string" ? update.title.trim() : "";
      if (title) onTitle?.(title);
    }
  };
  client.onNotification("session/update", discard);
  try {
    return await fn();
  } finally {
    client.onNotification("session/update", undefined);
  }
}

async function initializeClient(
  timeoutMs = INITIALIZE_TIMEOUT_MS,
  spawnOptions?: AcpSpawnOptions,
  acpArgs: string[] = ["acp"],
  command: string = resolveAgyCommand()
): Promise<AcpClient> {
  const client = AcpClient.spawn(command, acpArgs, spawnOptions);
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
  private latestTitle?: string;
  private titleListener?: (title: string) => void;
  private activeUpdateHandler?: (update: SessionUpdate) => void;

  private constructor(
    private readonly client: AcpClient,
    private readonly ownsClient: boolean,
    private result: SessionNewResult,
    initialTitle?: string
  ) {
    this.implementModeId = resolveImplementModeId(result);
    this.latestTitle = initialTitle;
    this.client.onNotification("session/update", (params) => this.handleSessionUpdate(params));
  }

  private handleSessionUpdate(params: unknown): void {
    const update = (params as { update?: SessionUpdate } | undefined)?.update;
    if (!update) return;
    switch (update.sessionUpdate) {
      case "session_info_update": {
        const title = typeof update.title === "string" ? update.title.trim() : "";
        if (title && title !== this.latestTitle) {
          this.latestTitle = title;
          this.titleListener?.(title);
        }
        break;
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
    }
    this.activeUpdateHandler?.(update);
  }

  static async start(
    client: AcpClient,
    cwd: string,
    ownsClient: boolean,
    config: ConversationConfig = {}
  ): Promise<Conversation> {
    let initialTitle: string | undefined;
    const result = await withDiscardedUpdates(
      client,
      async () =>
        await client.request<SessionNewResult>(
          "session/new",
          { cwd, mcpServers: [] },
          HANDSHAKE_TIMEOUT_MS
        ),
      (title) => {
        initialTitle = title;
      }
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a session id");

    const conversation = new Conversation(client, ownsClient, result, initialTitle);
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
    const mcpServers: unknown[] = [];
    let initialTitle: string | undefined;
    const result = await withDiscardedUpdates(
      client,
      async () => {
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
      },
      (title) => {
        initialTitle = title;
      }
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a session id");
    if (result.sessionId !== sessionId) {
      throw new AcpError(
        `Antigravity resumed a different session (${result.sessionId}) than requested (${sessionId})`
      );
    }

    const conversation = new Conversation(client, ownsClient, result, initialTitle);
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
    let initialTitle: string | undefined;
    const result = await withDiscardedUpdates(
      client,
      async () =>
        await client.request<SessionNewResult>(
          "session/fork",
          { sessionId, cwd, mcpServers: [] },
          HANDSHAKE_TIMEOUT_MS
        ),
      (title) => {
        initialTitle = title;
      }
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a forked session id");
    if (result.sessionId === sessionId) {
      throw new AcpError(
        `Antigravity fork returned the parent session (${sessionId}) instead of a new session`
      );
    }

    const conversation = new Conversation(client, ownsClient, result, initialTitle);
    await conversation.configure(config);
    return conversation;
  }

  get title(): string | undefined {
    return this.latestTitle;
  }

  onTitleUpdate(listener: ((title: string) => void) | undefined): void {
    this.titleListener = listener;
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
        steps: progress.steps,
        context: progress.context,
        title: progress.title,
      });

    this.activeUpdateHandler = (update) => {
      switch (update.sessionUpdate) {
        case "session_info_update": {
          const title = typeof update.title === "string" ? update.title.trim() : "";
          if (title && title !== progress.title) {
            progress.title = title;
            emit();
          }
          return;
        }
        case "usage_update":
          if (typeof update.used === "number" && typeof update.size === "number") {
            progress.context = clampAgyContextUsage(this.model, {
              used: update.used,
              size: update.size,
            });
            emit();
          }
          return;
        case "plan": {
          const steps = parseSteps(update.entries);
          if (steps) {
            progress.steps = steps;
            emit();
          }
          return;
        }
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
          if (entry.name === "update_steps") {
            const steps = parseSteps(entry.args?.steps ?? entry.args);
            if (steps) progress.steps = steps;
          }
          emit();
          return;
        }
        case "tool_call_update": {
          const entry = update.toolCallId ? toolIndex.get(update.toolCallId) : undefined;
          const toolName = update.name ?? entry?.name ?? "tool";
          const toolKind = update.kind ?? entry?.kind;
          const mergedArgs = update.args ?? entry?.args;
          const diff = diffPart(update.content) ?? update.diffContent?.find((part) => part.type === "diff");
          const extracted = extractAcpToolOutput(update);
          let rawOutput = extracted.output;
          let recoveredError: string | undefined;

          const settledStatus =
            typeof update.status === "string" &&
            (update.status.toLowerCase().includes("complet") ||
              update.status === "failed" ||
              update.status === "cancelled");
          const isFailedStatus = update.status === "failed";
          const skipSuccessRecovery =
            !isFailedStatus &&
            (toolName === "update_steps" ||
              (toolName === "ask_question" && Boolean(entry?.askUser)) ||
              toolName === "write_file" ||
              toolName === "edit_file" ||
              diff !== undefined);

          if (settledStatus && !rawOutput?.trim() && !update.error?.message && !entry?.output && !skipSuccessRecovery) {
            const spooled = consumeSpooledToolOutput(this.client.toolOutputDir, update.toolCallId);
            if (spooled) {
              rawOutput = spooled.result;
              recoveredError = spooled.error;
            } else {
              const fromTranscript = readTranscriptToolOutput(
                this.sessionId,
                toolName,
                mergedArgs,
                consumedTranscriptSteps
              );
              if (fromTranscript) {
                if (fromTranscript.isError && isFailedStatus) {
                  recoveredError = normalizeToolOutput({
                    name: toolName,
                    kind: toolKind,
                    args: mergedArgs,
                    rawOutput: fromTranscript.output,
                  }).output;
                } else {
                  rawOutput = fromTranscript.output;
                }
              }
            }
          }

          const normalized =
            rawOutput !== undefined
              ? normalizeToolOutput({
                  name: toolName,
                  kind: toolKind,
                  args: mergedArgs,
                  rawOutput,
                })
              : undefined;
          const output = normalized?.output;
          const exitCode = extracted.exitCode;
          if (
            output === undefined &&
            diff === undefined &&
            update.error === undefined &&
            recoveredError === undefined &&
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
          if (update.args && !target.args) target.args = update.args;
          if (update.title && !target.title) target.title = update.title;
          if (output !== undefined && (output !== "" || target.output === undefined)) {
            target.output = output;
          }
          if (typeof exitCode === "number") target.exitCode = exitCode;
          else if (normalized && typeof normalized.exitCode === "number") {
            target.exitCode = normalized.exitCode;
          }
          if (normalized?.truncated) {
            target.truncated = true;
            target.fullOutputPath = normalized.fullOutputPath;
          }
          if (update.error?.message) target.error = update.error.message;
          else if (recoveredError) target.error = recoveredError;
          if (diff) {
            target.diff = {
              path: diff.path,
              oldText: diff.oldText,
              newText: diff.newText,
            };
          }
          if (target.startedAt !== undefined) target.durationMs = Date.now() - target.startedAt;
          if (toolName === "update_steps") {
            const steps = parseSteps((update.args ?? target.args)?.steps ?? update.args ?? target.args);
            if (steps) progress.steps = steps;
          }
          emit();
          return;
        }
        default:
          return;
      }
    };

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
      // Stop routing turn updates/requests to this turn's buffers even if prompt failed.
      // Keep the conversation-level `session/update` listener active so post-turn
      // `session_info_update` titles emitted by `agy` are still delivered.
      this.activeUpdateHandler = undefined;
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
    this.activeUpdateHandler = undefined;
    this.titleListener = undefined;
    this.client.onNotification("session/update", undefined);
    this.client.onRequest("session/request_permission", undefined);
    this.client.onRequest("elicitation/create", undefined);
    if (this.ownsClient) this.client.close();
  }
}

/** One-shot delegation over a private agent process. */
export async function runTaskAcp(options: AntigravityTaskOptions): Promise<AntigravityTaskResult> {
  const startedAt = Date.now();
  const launch = await resolveAcpLaunchConfig(options.toolPermission);
  const client = AcpClient.spawn(launch.command, launch.args, buildAcpSpawnOptions(options.cwd, launch.env));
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
    const launch = await resolveAcpLaunchConfig(config.toolPermission);
    client = await initializeClient(
      INITIALIZE_TIMEOUT_MS,
      buildAcpSpawnOptions(cwd, launch.env),
      launch.args,
      launch.command
    );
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
  cwd?: string,
  toolPermission?: AntigravityToolPermission
): Promise<Conversation> {
  let client: AcpClient | undefined;
  try {
    const launch = await resolveAcpLaunchConfig(toolPermission);
    client = await initializeClient(
      INITIALIZE_TIMEOUT_MS,
      buildAcpSpawnOptions(cwd, launch.env),
      launch.args,
      launch.command
    );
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
    cwd,
    config.toolPermission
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
    cwd,
    config.toolPermission
  );
}

/**
 * Load an existing Antigravity session via `session/load` on a short-lived ACP
 * process, collecting every replayed `session/update` notification emitted
 * before the `session/load` response resolves.
 */
export async function loadSessionHistory(
  sessionId: string,
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<{ result: SessionNewResult; updates: SessionUpdate[] }> {
  if (options.signal?.aborted) {
    throw new AcpError("Cancelled");
  }
  const launch = await resolveAcpLaunchConfig();
  if (options.signal?.aborted) {
    throw new AcpError("Cancelled");
  }
  const client = AcpClient.spawn(launch.command, launch.args, buildAcpSpawnOptions(cwd, launch.env));
  const onAbort = () => client.close();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const updates: SessionUpdate[] = [];
  const timeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      INITIALIZE_TIMEOUT_MS
    );
    if (options.signal?.aborted) {
      throw new AcpError("Cancelled");
    }
    client.onNotification("session/update", (params) => {
      const update = (params as { update?: SessionUpdate } | undefined)?.update;
      if (update) updates.push(update);
    });
    const result = await client.request<SessionNewResult>(
      "session/load",
      { sessionId, cwd, mcpServers: [] },
      timeoutMs
    );
    if (!result?.sessionId) {
      throw new AcpError("Antigravity agent did not return a session id");
    }
    if (result.sessionId !== sessionId) {
      throw new AcpError(
        `Antigravity loaded a different session (${result.sessionId}) than requested (${sessionId})`
      );
    }
    return { result, updates };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    client.onNotification("session/update", undefined);
    client.close();
  }
}
