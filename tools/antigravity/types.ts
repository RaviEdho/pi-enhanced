/**
 * Antigravity ACP integration types.
 *
 * Wire shapes are transcribed from live `agy acp` traffic (agent 1.5.23,
 * protocol version 1) and are intentionally permissive: unknown fields are
 * ignored rather than rejected so a newer agent does not break us.
 */

import type { AskUserResultDetails } from "../feedback/types.js";
import type { AntigravityToolPermission } from "../../ux/settings/types.js";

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
  /**
   * `agent_message_chunk` / `agent_thought_chunk`: `{ type: "text", text }`.
   * `tool_call` / `tool_call_update`: an array of `ToolCallContent` parts, whose
   * `diff` entries carry the edited file (`path`, optional `oldText`, `newText`).
   */
  content?: SessionContent | SessionContent[];
  /** current_mode_update */
  currentModeId?: string;
  /** config_option_update */
  configOptions?: ConfigOption[];
  /** plan update entries (ACP standard `plan` notification) */
  entries?: Array<{ content?: string; title?: string; status?: string; priority?: string }>;
  /** tool_call / tool_call_update / session_info_update */
  toolCallId?: string;
  messageId?: string;
  name?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  status?: string;
  kind?: string;
  title?: string;
  locations?: Array<{ path?: string }>;
  rawOutput?:
    | string
    | ({
        output?: string;
        result?: string;
        content?: string;
        text?: string;
        exit_code?: number;
        exitCode?: number;
      } & Record<string, unknown>);
  /**
   * Diff parts for edit/write calls. ACP names this `content`; `diffContent` is
   * tolerated as a legacy alias so a harness that sends either is understood.
   */
  diffContent?: SessionContent[];
  error?: { type?: string; message?: string };
}

/** One `ContentBlock` / `ToolCallContent` entry, covering text, nested content, and file diffs. */
export interface SessionContent {
  type?: string;
  text?: string;
  content?: { type?: string; text?: string };
  path?: string;
  oldText?: string;
  newText?: string;
}

/** One tool invocation observed during an ACP turn. */
export interface ToolCallRecord {
  id?: string;
  /** Canonical agent tool name, e.g. `run_command`. */
  name: string;
  /** `execute` | `edit` | `read` | …; drives the header format. */
  kind?: string;
  /** Human title from the agent, e.g. the command line or file path. */
  title: string;
  args?: Record<string, unknown>;
  status?: string;
  output?: string;
  exitCode?: number;
  /** Diff payload for edit calls, when the agent supplies one.
   *  Note: ACP typically sends only `newText` (not `oldText`), so line counts
   *  are omitted unless a true diff can be computed. */
  diff?: { path?: string; oldText?: string; newText?: string };
  error?: string;
  /** Antigravity spilled the full output to a file in its own workspace. */
  truncated?: boolean;
  fullOutputPath?: string;
  /** Milliseconds between the call starting and completing. */
  durationMs?: number;
  /** Captured elicitation outcome for `ask_question` transcript rendering. */
  askUser?: AskUserResultDetails;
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

export interface ElicitationOption {
  const?: string | number | boolean;
  title?: string;
  description?: string;
}

export interface ElicitationPropertySchema {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: ElicitationOption[];
  anyOf?: ElicitationOption[];
  items?: {
    type?: string;
    enum?: unknown[];
    oneOf?: ElicitationOption[];
    anyOf?: ElicitationOption[];
  };
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
}

export interface ElicitationRequest {
  sessionId?: string;
  toolCallId?: string;
  mode?: "form" | "url" | string;
  message?: string;
  url?: string;
  elicitationId?: string;
  requestedSchema?: {
    type?: string;
    properties?: Record<string, ElicitationPropertySchema>;
    required?: string[];
  };
}

export type ElicitationResponse =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** Effective local `agy` policy, read from its settings file. */
export interface AgyPolicy {
  toolPermission?: string;
  agentMode?: string;
  allowNonWorkspaceAccess?: boolean;
}

/** Authentication status reported by `agy login --status` (never inspects token files). */
export interface AgyAuthStatus {
  signedIn: boolean;
  /** False when the installed `agy` build does not support `login --status`. */
  supported: boolean;
  /** Sanitized single-line summary from `agy login --status` stdout, when available. */
  summary?: string;
}

export interface AgyDetection {
  ok: boolean;
  /** Absolute path or bare command used to spawn `agy`. */
  command: string;
  version?: string;
  acpVersion?: string;
  supportsAcp: boolean;
  /** Whether `agy acp` advertises `--cli_dir_name` for per-profile `settings.json` overrides. */
  supportsCliDirName?: boolean;
  /** Whether `agy acp` advertises `--gemini-dir` for profile directory isolation. */
  supportsGeminiDir?: boolean;
  /** Active Antigravity profile name (`default` unless switched). */
  profile?: string;
  auth?: AgyAuthStatus;
  policy?: AgyPolicy;
  /** Pi's configured default tool permission (`antigravity.toolPermission`). */
  configuredToolPermission?: AntigravityToolPermission;
  /** Effective tool permission applied when Pi runs `agy`. */
  effectiveToolPermission?: string;
  /** Human-readable reasons the integration cannot run, if any. */
  problems: string[];
  /** Non-fatal warnings (e.g. a policy that defeats the approval gate). */
  warnings: string[];
}

export type AntigravityEffort = "low" | "medium" | "high" | "xhigh";
export type AgyExecutionMode = "plan" | "implement";

export interface AntigravityTaskOptions {
  task: string;
  cwd: string;
  model?: string;
  effort?: AntigravityEffort;
  mode?: AgyExecutionMode;
  /** Tool permission preset enforced for this run (defaults to Pi's `antigravity.toolPermission` setting). */
  toolPermission?: AntigravityToolPermission;
  /** Hard wall-clock limit for the whole task. 0 disables. */
  timeoutMs?: number;
  /** Called for streamed progress. */
  onProgress?: (progress: AntigravityProgress) => void;
  /** Called for each agent approval request; return true to allow. */
  onPermission?: (request: PermissionRequest) => Promise<boolean>;
  /** Called for server-initiated `elicitation/create` requests (`ask_question`, forms, URLs). */
  onElicitation?: (request: ElicitationRequest) => Promise<ElicitationResponse>;
  signal?: AbortSignal;
}

export type AntigravityStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface AntigravityStep {
  title: string;
  status: AntigravityStepStatus;
}

export interface AntigravityProgress {
  /** Cumulative assistant text. */
  text: string;
  /** Cumulative reasoning text, when the model emits it. */
  thought: string;
  /** Completed tool calls, in order. */
  tools: ToolCallRecord[];
  /** Latest checklist emitted via `update_steps` or ACP `plan`, if any. */
  steps?: AntigravityStep[];
  /** Context window consumption, when reported. */
  context?: { used: number; size: number };
  /** Session title emitted via `session_info_update`, when reported. */
  title?: string;
}

export interface AntigravityTaskResult {
  text: string;
  thought: string;
  tools: ToolCallRecord[];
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
