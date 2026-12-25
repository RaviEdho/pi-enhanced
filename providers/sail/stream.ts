import { randomUUID } from "node:crypto";
import {
  calculateCost,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  withoutInitialSystemMessage,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";
import {
  FLEX_MAX_WAIT_MS,
  FLEX_POLL_INITIAL_MS,
  FLEX_POLL_MAX_MS,
  RESPONSES_URL,
} from "./constants.ts";
import { fetchSailJson, record, redactSailSecret, SailHttpError } from "./http.ts";
import type { SailModel, SailServiceTier } from "./models.ts";

const TERMINAL_RESPONSE_STATUSES = new Set(["completed", "incomplete", "failed", "cancelled"]);

/** Failover on 429, 402, and 503 capacity misses; never rotate on 400/401/403 errors. */
export function canFailoverSail(error: unknown): boolean {
  if (error instanceof SailHttpError) {
    if (error.status === 402 || error.status === 429 || error.status === 503) return true;
    return false;
  }
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status: unknown }).status
    : undefined;
  if (status === 402 || status === 429 || status === 503) return true;
  if (status !== undefined) return false;
  const text = error instanceof Error ? error.message : String(error);
  if (/\b400\b|\b401\b|\b403\b|invalid_api_key|api_key_expired|authentication_error|invalid_request_error|unsupported_asap_request/i.test(text)) {
    return false;
  }
  return /\b429\b|\b402\b|\b503\b|rate.?limit|credits_exhausted|model_capacity_unavailable|service_overloaded/i.test(text);
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function resolveSailMeta(model: Model<"openai-completions">): {
  baseModelId: string;
  serviceTier: SailServiceTier;
  alwaysOnReasoning: boolean;
} {
  const typed = model as Partial<SailModel>;
  if (typed.sailBaseModelId && typed.sailServiceTier) {
    return {
      baseModelId: typed.sailBaseModelId,
      serviceTier: typed.sailServiceTier,
      alwaysOnReasoning: typed.sailAlwaysOnReasoning === true,
    };
  }
  if (model.id.endsWith(":balanced")) {
    return {
      baseModelId: model.id.slice(0, -":balanced".length),
      serviceTier: "balanced",
      alwaysOnReasoning: model.thinkingLevelMap?.off === null,
    };
  }
  if (model.id.endsWith(":flex")) {
    return {
      baseModelId: model.id.slice(0, -":flex".length),
      serviceTier: "flex",
      alwaysOnReasoning: model.thinkingLevelMap?.off === null,
    };
  }
  return {
    baseModelId: model.id,
    serviceTier: "asap",
    alwaysOnReasoning: model.thinkingLevelMap?.off === null,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function convertMessagesForResponses(messages: Message[], supportsVision: boolean): unknown[] {
  const items: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        items.push({ role: "user", content: msg.content });
      } else {
        const parts: unknown[] = [];
        for (const part of msg.content) {
          if (part.type === "text") {
            parts.push({ type: "input_text", text: part.text });
          } else if (part.type === "image" && supportsVision) {
            parts.push({
              type: "input_image",
              image_url: `data:${part.mimeType};base64,${part.data}`,
              detail: "auto",
            });
          }
        }
        if (parts.length > 0) items.push({ role: "user", content: parts });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const calls: ToolCall[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text) textParts.push(block.text);
        else if (block.type === "toolCall") calls.push(block);
      }
      if (textParts.length > 0) {
        items.push({
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: textParts.join("\n"), annotations: [] }],
        });
      }
      for (const call of calls) {
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        });
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const chunks: string[] = [];
      for (const part of msg.content) {
        if (part.type === "text") chunks.push(part.text);
        else if (part.type === "image") chunks.push("[Image omitted]");
      }
      const text = chunks.join("\n") || (msg.isError ? "Tool execution failed." : "");
      items.push({
        type: "function_call_output",
        call_id: msg.toolCallId,
        output: msg.isError && !text.toLowerCase().includes("error") ? `Error: ${text}` : text,
      });
    }
  }
  return items;
}

function parseJsonObjectArguments(raw: unknown): { args: JsonObject; error?: string } {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return { args: raw as JsonObject };
  }
  if (typeof raw !== "string") {
    return { args: {}, error: "Tool call arguments were not a JSON object." };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as JsonObject };
    }
    return { args: {}, error: `Expected JSON object for tool arguments, got: ${trimmed.slice(0, 200)}` };
  } catch {
    return { args: {}, error: `Invalid JSON in tool arguments: ${trimmed.slice(0, 200)}` };
  }
}

function parseResponsesOutput(rawOutput: unknown): (TextContent | ThinkingContent | ToolCall)[] {
  const blocks: (TextContent | ThinkingContent | ToolCall)[] = [];
  if (typeof rawOutput === "string") {
    if (rawOutput) blocks.push({ type: "text", text: rawOutput });
    return blocks;
  }
  if (!Array.isArray(rawOutput)) return blocks;

  for (const rawItem of rawOutput) {
    const item = record(rawItem);
    if (!item) continue;
    const itemType = item.type;

    if (itemType === "reasoning") {
      const parts: string[] = [];
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          const sr = record(s);
          if (typeof sr?.text === "string" && sr.text) parts.push(sr.text);
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          const cr = record(c);
          if (typeof cr?.text === "string" && cr.text) parts.push(cr.text);
        }
      }
      if (typeof item.text === "string" && item.text) parts.push(item.text);
      const thinking = parts.join("\n").trim();
      if (thinking) blocks.push({ type: "thinking", thinking });
      continue;
    }

    if (itemType === "message" || item.role === "assistant") {
      if (typeof item.content === "string" && item.content) {
        blocks.push({ type: "text", text: item.content });
      } else if (Array.isArray(item.content)) {
        for (const rawPart of item.content) {
          const part = record(rawPart);
          if (!part) continue;
          if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string" && part.text) {
            blocks.push({ type: "text", text: part.text });
          } else if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal) {
            blocks.push({ type: "text", text: part.refusal });
          }
        }
      }
      continue;
    }

    if (itemType === "function_call") {
      const name = typeof item.name === "string" ? item.name : "";
      if (!name) continue;
      const callId = typeof item.call_id === "string" && item.call_id
        ? item.call_id
        : typeof item.id === "string" && item.id
          ? item.id
          : `call_${randomUUID().slice(0, 12)}`;
      const { args, error } = parseJsonObjectArguments(item.arguments);
      const call: ToolCall = {
        type: "toolCall",
        id: callId,
        name,
        arguments: args,
        ...(error ? { argumentsError: error } : {}),
      };
      blocks.push(call);
    }
  }

  return blocks;
}

function parseResponsesUsage(model: Model<"openai-completions">, rawUsage: unknown): Usage {
  const usage = emptyUsage();
  const u = record(rawUsage);
  if (!u) return usage;
  const rawInput = typeof u.input_tokens === "number" ? u.input_tokens
    : typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0;
  const rawOutput = typeof u.output_tokens === "number" ? u.output_tokens
    : typeof u.completion_tokens === "number" ? u.completion_tokens : 0;
  const inputDetails = record(u.input_tokens_details);
  const outputDetails = record(u.output_tokens_details);
  const cached = typeof inputDetails?.cached_tokens === "number" ? Math.max(0, inputDetails.cached_tokens) : 0;
  const reasoning = typeof outputDetails?.reasoning_tokens === "number" ? Math.max(0, outputDetails.reasoning_tokens) : undefined;

  usage.input = Math.max(0, rawInput - cached);
  usage.cacheRead = cached;
  usage.cacheWrite = 0;
  usage.output = Math.max(0, rawOutput);
  if (reasoning !== undefined) usage.reasoning = reasoning;
  usage.totalTokens = typeof u.total_tokens === "number"
    ? Math.max(0, u.total_tokens)
    : usage.input + usage.cacheRead + usage.output;
  calculateCost(model, usage);
  return usage;
}

/**
 * Sail's Flex tier is strictly background-only via POST /v1/responses (background: true)
 * and polling GET /v1/responses/{id}; Chat Completions and foreground Responses reject Flex with HTTP 400.
 */
async function runFlexBackgroundResponse(
  model: Model<"openai-completions">,
  baseModelId: string,
  alwaysOnReasoning: boolean,
  transcript: TranscriptContext,
  options: SimpleStreamOptions | OpenAICompletionsOptions | undefined,
  simple: boolean,
  apiKey: string,
  output: AssistantMessageEventStream,
): Promise<void> {
  const collapsed = collapseSystemMessages(transcript);
  const systemPrompt = getCurrentSystemPrompt(collapsed.messages).trim();
  const tools = getCurrentTools(collapsed.messages);
  const conversation = withoutInitialSystemMessage(collapsed.messages);
  const input = convertMessagesForResponses(conversation, model.input.includes("image"));

  const payload: Record<string, unknown> = {
    model: baseModelId,
    input: input.length > 0 ? input : [{ role: "user", content: "" }],
    background: true,
    service_tier: "flex",
  };
  if (systemPrompt) payload.instructions = systemPrompt;
  if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
    payload.max_output_tokens = options.maxTokens;
  }
  if (typeof options?.temperature === "number") {
    payload.temperature = options.temperature;
  }
  if (options?.cacheRetention !== "none" && options?.sessionId) {
    payload.prompt_cache_key = options.sessionId.slice(0, 64);
  }
  if (tools.length > 0) {
    payload.tools = tools.map(tool => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
  const toolChoice = (options as SimpleStreamOptions | undefined)?.toolChoice;
  if (toolChoice !== undefined) {
    payload.tool_choice = toolChoice;
  }

  const requested = simple
    ? (options as SimpleStreamOptions | undefined)?.reasoning
    : (options as OpenAICompletionsOptions | undefined)?.reasoningEffort;
  if (model.reasoning && requested !== undefined) {
    const mapped = model.thinkingLevelMap?.[requested] ?? requested;
    if (typeof mapped === "string" && (!alwaysOnReasoning || mapped !== "none")) {
      payload.reasoning = { effort: mapped, generate_summary: "auto" };
    }
  }

  const replaced = await options?.onPayload?.(payload, model);
  const finalPayload = record(replaced === undefined ? payload : replaced);
  if (!finalPayload || finalPayload.model !== baseModelId) {
    throw new Error("Sail model substitution requires selecting that model first.");
  }
  finalPayload.background = true;
  finalPayload.service_tier = "flex";
  delete finalPayload.stream;

  const startedAt = Date.now();
  const idempotencyKey = randomUUID();
  let response = record(await fetchSailJson(RESPONSES_URL, apiKey, {
    method: "POST",
    body: finalPayload,
    headers: { "Idempotency-Key": idempotencyKey },
    signal: options?.signal,
  }));

  const responseId = typeof response?.id === "string" ? response.id : undefined;
  if (!response || !responseId) {
    throw new SailHttpError("Sail Flex response submission did not return a response ID.", 502);
  }

  let status = typeof response.status === "string" ? response.status : "queued";
  let delayMs = FLEX_POLL_INITIAL_MS;
  while (!TERMINAL_RESPONSE_STATUSES.has(status)) {
    if (Date.now() - startedAt > FLEX_MAX_WAIT_MS) {
      throw new Error(`Sail Flex response ${responseId} did not complete within 90 minutes.`);
    }
    await sleepAbortable(delayMs, options?.signal);
    delayMs = Math.min(FLEX_POLL_MAX_MS, Math.round(delayMs * 1.5));
    response = record(await fetchSailJson(
      `${RESPONSES_URL}/${encodeURIComponent(responseId)}`,
      apiKey,
      { signal: options?.signal },
    ));
    if (!response) throw new SailHttpError("Sail Flex polling returned an invalid response.", 502);
    status = typeof response.status === "string" ? response.status : "failed";
  }

  if (status === "failed" || status === "cancelled") {
    const errObj = record(response.error);
    const errMsg = typeof errObj?.message === "string" && errObj.message.trim()
      ? redactSailSecret(errObj.message.trim(), apiKey)
      : `Sail Flex response ${status}.`;
    throw new Error(errMsg);
  }

  let stopReason: "stop" | "length" | "toolUse" = "stop";
  if (status === "incomplete") {
    const details = record(response.incomplete_details);
    const reason = typeof details?.reason === "string" ? details.reason : "unknown";
    if (reason !== "max_output_tokens") {
      throw new Error(`Sail Flex response stopped early (${reason}).`);
    }
    stopReason = "length";
  }

  const blocks = parseResponsesOutput(response.output);
  if (stopReason === "stop" && blocks.some(b => b.type === "toolCall")) {
    stopReason = "toolUse";
  }
  const usage = parseResponsesUsage(model, response.usage);

  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseModel: typeof response.model === "string" ? response.model : baseModelId,
    responseId,
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: startedAt,
  };
  output.push({ type: "start", partial });

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    partial.content.push(block);
    if (block.type === "thinking") {
      output.push({ type: "thinking_start", contentIndex: i, partial });
      output.push({ type: "thinking_delta", contentIndex: i, delta: block.thinking, partial });
      output.push({ type: "thinking_end", contentIndex: i, content: block.thinking, partial });
    } else if (block.type === "text") {
      output.push({ type: "text_start", contentIndex: i, partial });
      output.push({ type: "text_delta", contentIndex: i, delta: block.text, partial });
      output.push({ type: "text_end", contentIndex: i, content: block.text, partial });
    } else if (block.type === "toolCall") {
      output.push({ type: "toolcall_start", contentIndex: i, partial });
      output.push({ type: "toolcall_delta", contentIndex: i, delta: JSON.stringify(block.arguments), partial });
      output.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial });
    }
  }

  const finalMessage: AssistantMessage = {
    ...partial,
    content: blocks,
    usage,
    stopReason,
    durationMs: Date.now() - startedAt,
  };
  output.push({ type: "done", reason: stopReason, message: finalMessage });
}

/**
 * Streams Sail ASAP and Balanced turns via Chat Completions, and executes Flex turns
 * via Sail's background Responses API polling loop.
 */
export function streamSail(
  model: Model<"openai-completions">,
  transcript: TranscriptContext,
  options: SimpleStreamOptions | OpenAICompletionsOptions | undefined,
  simple = true,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const key = options?.apiKey?.trim();
  const redact = (text: string) => redactSailSecret(text, key);
  const finalize = (message: AssistantMessage) => {
    message.model = model.id;
    if (message.errorMessage) message.errorMessage = redact(message.errorMessage);
  };

  void (async () => {
    try {
      options?.signal?.throwIfAborted();
      if (!key) throw new Error("No Sail API key; run /login sail or set SAIL_API_KEY.");

      const { baseModelId, serviceTier, alwaysOnReasoning } = resolveSailMeta(model);

      if (serviceTier === "flex") {
        await runFlexBackgroundResponse(
          model,
          baseModelId,
          alwaysOnReasoning,
          transcript,
          options,
          simple,
          key,
          output,
        );
        return;
      }

      const requested = simple
        ? (options as SimpleStreamOptions | undefined)?.reasoning
        : (options as OpenAICompletionsOptions | undefined)?.reasoningEffort;
      const wireModel: Model<"openai-completions"> = {
        ...model,
        id: baseModelId,
        thinkingLevelMap: requested === undefined || alwaysOnReasoning
          ? { ...model.thinkingLevelMap, off: null }
          : model.thinkingLevelMap,
      };

      const requestOptions: SimpleStreamOptions | OpenAICompletionsOptions = {
        ...options,
        apiKey: key,
        onPayload: async (payload: unknown, requestModel: Model<Api>) => {
          const replacement = await options?.onPayload?.(payload, requestModel);
          const actual = replacement === undefined ? payload : replacement;
          const body = record(actual);
          if (!body || body.model !== baseModelId) {
            throw new Error("Sail model substitution requires selecting that model first.");
          }
          body.service_tier = serviceTier;
          // Sail Chat Completions rejects deprecated max_tokens and store: false.
          delete body.max_tokens;
          delete body.store;
          if (typeof body.max_completion_tokens === "number" && body.max_completion_tokens <= 0) {
            delete body.max_completion_tokens;
          }
          if (alwaysOnReasoning && body.reasoning_effort === "none") {
            delete body.reasoning_effort;
          }
          return actual;
        },
      };

      const implementation = openAICompletionsApi();
      const inner = simple
        ? implementation.streamSimple(wireModel, transcript, requestOptions as SimpleStreamOptions)
        : implementation.stream(wireModel, transcript, requestOptions as OpenAICompletionsOptions);

      for await (const event of inner) {
        if ("partial" in event && event.partial) {
          event.partial.model = model.id;
        }
        if (event.type === "done") finalize(event.message);
        if (event.type === "error") finalize(event.error);
        output.push(event);
      }
    } catch (error) {
      const reason = options?.signal?.aborted ? "aborted" : "error";
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [],
        timestamp: Date.now(),
        stopReason: reason,
        errorMessage: reason === "aborted"
          ? "Request cancelled by caller"
          : error instanceof Error
            ? redact(error.message)
            : "Sail stream failed.",
        usage: emptyUsage(),
      };
      output.push({ type: "error", reason, error: message });
    } finally {
      output.end();
    }
  })();

  return output;
}
