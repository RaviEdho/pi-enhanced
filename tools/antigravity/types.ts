/**
 * Antigravity ACP integration types.
 *
 * Wire shapes are transcribed from live `agy acp` traffic (agent 1.5.23,
 * protocol version 1) and are intentionally permissive: unknown fields are
 * ignored rather than rejected so a newer agent does not break us.
 */

/** A single JSON-RPC envelope on the stdio transport. */
export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface ConfigOptionValue {
  value?: string;
  name?: string;
  description?: string;
}

export interface ConfigOption {
  id?: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: ConfigOptionValue[];
}

export interface SessionMode {
  id?: string;
  name?: string;
  description?: string;
}

export interface AvailableModel {
  modelId?: string;
  name?: string;
}

export interface AntigravityTier {
  name?: string;
  id?: string;
  upgradeUri?: string;
}

export interface SessionNewResult {
  sessionId?: string;
  models?: { availableModels?: AvailableModel[]; currentModelId?: string };
  modes?: { currentModeId?: string; availableModes?: SessionMode[] };
  configOptions?: ConfigOption[];
  _meta?: { antigravity?: { tier?: AntigravityTier } };
}

export interface PromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface PromptResult {
  stopReason?: string;
  usage?: PromptUsage;
}

/** A `session/update` notification payload. */
export interface SessionUpdate {
  sessionUpdate?: string;
  /** usage_update */
  used?: number;
  size?: number;
  /** agent_message_chunk / agent_thought_chunk */
  content?: { type?: string; text?: string };
  /** tool_call / tool_call_update */
  toolCallId?: string;
  name?: string;
  args?: Record<string, unknown>;
  status?: string;
  kind?: string;
  title?: string;
  locations?: Array<{ path?: string }>;
  rawOutput?: { output?: string } & Record<string, unknown>;
}

export interface PermissionOption {
  optionId?: string;
  name?: string;
  kind?: string;
}

export interface PermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    args?: Record<string, unknown>;
    status?: string;
    kind?: string;
    title?: string;
    locations?: Array<{ path?: string }>;
    content?: Array<{ type?: string; path?: string; newText?: string; oldText?: string }>;
  };
  options?: PermissionOption[];
}

/** Effective local `agy` policy, read from its settings file. */
export interface AgyPolicy {
  toolPermission?: string;
  agentMode?: string;
  allowNonWorkspaceAccess?: boolean;
}

export interface AgyDetection {
  ok: boolean;
  /** Absolute path or bare command used to spawn `agy`. */
  command: string;
  version?: string;
  acpVersion?: string;
  supportsAcp: boolean;
  policy?: AgyPolicy;
  /** Human-readable reasons the integration cannot run, if any. */
  problems: string[];
  /** Non-fatal warnings (e.g. a policy that defeats the approval gate). */
  warnings: string[];
}

export type AntigravityEffort = "low" | "medium" | "high" | "xhigh";

export interface AntigravityTaskOptions {
  task: string;
  cwd: string;
  model?: string;
  effort?: AntigravityEffort;
  /** Hard wall-clock limit for the whole task. 0 disables. */
  timeoutMs?: number;
  /** Called for streamed progress. */
  onProgress?: (progress: AntigravityProgress) => void;
  /** Called for each agent approval request; return true to allow. */
  onPermission?: (request: PermissionRequest) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface AntigravityProgress {
  /** Cumulative assistant text. */
  text: string;
  /** Cumulative reasoning text, when the model emits it. */
  thought: string;
  /** Completed tool calls, in order. */
  tools: Array<{ name: string; title: string; output?: string }>;
  /** Context window consumption, when reported. */
  context?: { used: number; size: number };
}

export interface AntigravityTaskResult {
  text: string;
  thought: string;
  tools: Array<{ name: string; title: string; output?: string }>;
  usage?: PromptUsage;
  stopReason?: string;
  sessionId?: string;
  model?: string;
  tier?: AntigravityTier;
  context?: { used: number; size: number };
  durationMs: number;
  /** Whether the ACP transport was used (false means headless fallback). */
  transport: "acp" | "headless";
}
