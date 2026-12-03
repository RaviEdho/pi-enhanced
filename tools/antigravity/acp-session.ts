/**
 * ACP session driver.
 *
 * Antigravity owns the agent loop, its tools, and its permission decisions.
 * This module only orchestrates sessions and forwards observations. It exposes
 * two shapes:
 *
 *  - `runTaskAcp` / `runTaskHeadless`: one-shot delegation (the `antigravity_task` tool)
 *  - `Conversation`: a long-lived multi-turn session (pipe mode)
 */

import { AcpClient, AcpError } from "./acp-client.js";
import type {
  AntigravityProgress,
  AntigravityTaskOptions,
  AntigravityTaskResult,
  ConfigOption,
  PermissionRequest,
  PromptResult,
  PromptUsage,
  SessionNewResult,
  SessionUpdate,
} from "./types.js";

const INITIALIZE_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;
export const PROMPT_TIMEOUT_FLOOR_MS = 600_000;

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

export interface TurnHandlers {
  onProgress?: (progress: AntigravityProgress) => void;
  onPermission?: (request: PermissionRequest) => Promise<boolean>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TurnResult {
  text: string;
  thought: string;
  tools: Array<{ name: string; title: string; output?: string }>;
  usage?: PromptUsage;
  stopReason?: string;
  context?: { used: number; size: number };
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
  private constructor(
    private readonly client: AcpClient,
    private readonly ownsClient: boolean,
    private result: SessionNewResult
  ) {}

  static async start(
    client: AcpClient,
    cwd: string,
    ownsClient: boolean,
    config: { model?: string; effort?: string } = {}
  ): Promise<Conversation> {
    const result = await client.request<SessionNewResult>(
      "session/new",
      { cwd, mcpServers: [] },
      HANDSHAKE_TIMEOUT_MS
    );
    if (!result.sessionId) throw new AcpError("Antigravity agent did not return a session id");

    const conversation = new Conversation(client, ownsClient, result);
    for (const change of planConfig(result.configOptions, {
      model: config.model,
      thought_level: config.effort,
    })) {
      const updated = await client.request<{ configOptions?: ConfigOption[] }>(
        "session/set_config_option",
        { sessionId: result.sessionId, configId: change.configId, value: change.value }
      );
      if (updated?.configOptions) conversation.result.configOptions = updated.configOptions;
    }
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

  /** Re-point the conversation at a different model/effort. */
  async configure(config: { model?: string; effort?: string }): Promise<void> {
    for (const change of planConfig(this.result.configOptions, {
      model: config.model,
      thought_level: config.effort,
    })) {
      const updated = await this.client.request<{ configOptions?: ConfigOption[] }>(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: change.configId, value: change.value }
      );
      if (updated?.configOptions) this.result.configOptions = updated.configOptions;
    }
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
    const toolIndex = new Map<string, { name: string; title: string; output?: string }>();
    const timeoutMs =
      handlers.timeoutMs && handlers.timeoutMs > 0 ? handlers.timeoutMs : PROMPT_TIMEOUT_FLOOR_MS;

    const emit = () =>
      handlers.onProgress?.({
        text: progress.text,
        thought: progress.thought,
        tools: progress.tools,
        context: progress.context,
      });

    this.client.onNotification("session/update", (params) => {
      const update = (params as { update?: SessionUpdate } | undefined)?.update;
      if (!update) return;
      switch (update.sessionUpdate) {
        case "usage_update":
          if (typeof update.used === "number" && typeof update.size === "number") {
            progress.context = { used: update.used, size: update.size };
            emit();
          }
          return;
        case "agent_message_chunk":
          markToken();
          progress.text += update.content?.text ?? "";
          emit();
          return;
        case "agent_thought_chunk":
          markToken();
          progress.thought += update.content?.text ?? "";
          emit();
          return;
        case "tool_call": {
          const entry = { name: update.name ?? "tool", title: update.title ?? "" };
          if (update.toolCallId) toolIndex.set(update.toolCallId, entry);
          progress.tools.push(entry);
          emit();
          return;
        }
        case "tool_call_update": {
          const output = update.rawOutput?.output;
          if (output === undefined) return;
          const entry = update.toolCallId ? toolIndex.get(update.toolCallId) : undefined;
          if (entry) entry.output = output;
          else {
            const fallback = { name: update.name ?? "tool", title: update.title ?? "", output };
            if (update.toolCallId) toolIndex.set(update.toolCallId, fallback);
            progress.tools.push(fallback);
          }
          emit();
          return;
        }
        default:
          return;
      }
    });

    this.client.onRequest("session/request_permission", async (params) => {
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

    // ACP has no cancel method we rely on; aborting means ending the agent
    // process, which rejects the pending prompt.
    const abortListener = () => this.client.close();
    handlers.signal?.addEventListener("abort", abortListener, { once: true });

    let response: PromptResult;
    try {
      response = await this.client.request<PromptResult>(
        "session/prompt",
        { sessionId: this.sessionId, prompt: [{ type: "text", text: task }] },
        timeoutMs
      );
    } finally {
      handlers.signal?.removeEventListener("abort", abortListener);
    }

    // Stop routing updates to this turn's buffers.
    this.client.onNotification("session/update", undefined);
    this.client.onRequest("session/request_permission", undefined);

    return {
      text: progress.text,
      thought: progress.thought,
      tools: progress.tools,
      usage: response?.usage,
      stopReason: response?.stopReason,
      context: progress.context,
      ttftMs: firstTokenAt !== undefined ? firstTokenAt - requestedAt : undefined,
      decodeMs:
        firstTokenAt !== undefined && lastTokenAt !== undefined
          ? Math.max(0, lastTokenAt - firstTokenAt)
          : undefined,
    };
  }

  close(): void {
    this.client.onNotification("session/update", undefined);
    this.client.onRequest("session/request_permission", undefined);
    if (this.ownsClient) this.client.close();
  }
}

/** One-shot delegation over a private agent process. */
export async function runTaskAcp(options: AntigravityTaskOptions): Promise<AntigravityTaskResult> {
  const startedAt = Date.now();
  const client = AcpClient.spawn();
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : PROMPT_TIMEOUT_FLOOR_MS;

  const onAbort = () => client.close();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => client.close(), timeoutMs);

  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      INITIALIZE_TIMEOUT_MS
    );

    const conversation = await Conversation.start(client, options.cwd, true, {
      model: options.model,
      effort: options.effort,
    });
    const turn = await conversation.send(options.task, {
      onProgress: options.onProgress,
      onPermission: options.onPermission,
      signal: options.signal,
      timeoutMs,
    });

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
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    client.close();
  }
}

/**
 * Open a long-lived conversation on the shared agent.
 *
 * Returns `undefined` when the shared agent cannot be started, so callers can
 * fall back or report cleanly.
 */
export async function openConversation(
  cwd: string,
  config: { model?: string; effort?: string } = {}
): Promise<Conversation | undefined> {
  const client = AcpClient.spawn();
  try {
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      INITIALIZE_TIMEOUT_MS
    );
    return await Conversation.start(client, cwd, true, config);
  } catch {
    client.close();
    return undefined;
  }
}
