import {
  createAssistantMessageEventStream,
  type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { OpenAICompletionsOptions } from "@earendil-works/pi-ai/api/openai-completions";
import { record } from "./http.ts";
import type { OpenKodoModel } from "./models.ts";

/** DeepSeek/GLM route thinking through `thinking`; compat sends reasoning_effort. */
const THINKING_BLOCKED = new Set(["deepseek", "glm"]);

/** Delegate message/tool/SSE conversion to Pi; only adapt routing and effort mapping. */
export function streamOpenKodo(
  model: Model<"openai-completions">,
  transcript: TranscriptContext,
  options: SimpleStreamOptions | OpenAICompletionsOptions | undefined,
  simple = true,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const key = options?.apiKey?.trim();
  const redact = (text: string) => (key ? text.replaceAll(key, "[redacted]") : text);
  const finalize = (message: AssistantMessage) => {
    if (message.errorMessage) message.errorMessage = redact(message.errorMessage);
  };
  void (async () => {
    try {
      options?.signal?.throwIfAborted();
      if (!key) throw new Error("No OpenKodo API key; run /login openkodo or set OPENKODO_API_KEY.");
      const efforts = (model as OpenKodoModel).openKodoReasoningEfforts ?? [];
      const requested = simple ? (options as SimpleStreamOptions | undefined)?.reasoning ?? "off"
        : (options as OpenAICompletionsOptions | undefined)?.reasoningEffort;
      const requestModel = requested === undefined
        ? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: null } } : model;
      const requestOptions = {
        ...options, apiKey: key,
        onPayload: async (payload: unknown, requestModel: Model<"openai-completions">) => {
          const replacement = await options?.onPayload?.(payload, requestModel);
          const actual = replacement === undefined ? payload : replacement;
          const body = record(actual);
          if (!body || body.model !== model.id) throw new Error("OpenKodo model substitution requires selecting that model first.");
          const effort = body.reasoning_effort;
          if (effort !== undefined && !efforts.includes(effort as string)) {
            throw new Error("OpenKodo reasoning effort is not supported by this model; refresh models or omit the effort.");
          }
          const vendor = model.id.split("-")[0]?.toLowerCase() ?? "";
          if (THINKING_BLOCKED.has(vendor) && typeof effort === "string") {
            const target = efforts.includes("none") ? "none" : null;
            if (requested === "off" && target) {
              if (target === "none") body.thinking = { type: "disabled" };
              delete body.reasoning_effort;
            } else if (target && effort === target) {
              body.thinking = { type: "disabled" };
              delete body.reasoning_effort;
            }
          }
          return actual;
        },
      };
      const implementation = openAICompletionsApi();
      const inner = simple ? implementation.streamSimple(requestModel, transcript, requestOptions as SimpleStreamOptions)
        : implementation.stream(requestModel, transcript, requestOptions as OpenAICompletionsOptions);
      for await (const event of inner) {
        if (event.type === "done") finalize(event.message);
        if (event.type === "error") finalize(event.error);
        output.push(event);
      }
    } catch (error) {
      const reason = options?.signal?.aborted ? "aborted" : "error";
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
        stopReason: reason,
        errorMessage: reason === "aborted" ? "Request cancelled by caller"
          : error instanceof Error ? redact(error.message) : "OpenKodo stream failed.",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      output.push({ type: "error", reason, error: message });
    } finally { output.end(); }
  })();
  return output;
}
