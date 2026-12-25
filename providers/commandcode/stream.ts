import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  anthropicMessagesApi,
  openAICompletionsApi,
} from "@earendil-works/pi-ai/compat";
import type { ResolvedAccountAuth } from "../../accounts/types.ts";
import { COMMANDCODE_USER_AGENT } from "./constants.ts";

/**
 * Streams completion requests to Command Code's Provider API:
 * 1. Provider API (/provider/v1/messages) for Anthropic Claude models.
 * 2. Provider API (/provider/v1/chat/completions) for OpenAI and open-weight models.
 */
export function streamCommandCode(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  auth: ResolvedAccountAuth
): AssistantMessageEventStream {
  const customHeaders: Record<string, string> = {
    ...options?.headers,
    "User-Agent": COMMANDCODE_USER_AGENT,
  };

  // Optional Zero Data Retention header
  if (process.env.CMD_ZDR === "1" || process.env.COMMANDCODE_ZDR === "1") {
    customHeaders["x-cmd-zdr"] = "1";
  }

  const streamOptions: SimpleStreamOptions = {
    ...options,
    apiKey: auth.token,
    headers: customHeaders,
  };

  if (model.api === "anthropic-messages") {
    return anthropicMessagesApi().streamSimple(
      model as Model<"anthropic-messages">,
      context,
      streamOptions
    );
  }

  return openAICompletionsApi().streamSimple(
    model as Model<"openai-completions">,
    context,
    streamOptions
  );
}
