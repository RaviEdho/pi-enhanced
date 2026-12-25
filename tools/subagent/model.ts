import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findAvailablePickerModel } from "../../ux/available-models.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { MODEL_SETTING_SESSION_VALUE } from "../../ux/settings/types.ts";
import { resolveSessionThinkingLevel } from "../../ux/thinking-levels.ts";
import { isAgyModel, isAgyModelRef, isGatewayChildProcess } from "../antigravity/catalog.ts";
import {
  agyRequiresPermissionReview,
  getCachedAgySupportsCliDirName,
  getConfiguredAgyToolPermission,
  readAgyPolicy,
} from "../antigravity/detect.ts";
import type { SubagentRunOptions } from "./types.ts";

type ModelOptions = Pick<SubagentRunOptions, "model" | "thinkingLevel" | "modelRuntime">;

/**
 * Resolve Antigravity execution policy for a subagent run.
 * When `agy` uses `request-review` or `strict` (configured via Pi's
 * `antigravity.toolPermission` setting, defaulting to `request-review`),
 * subagents are forced into foreground mode so interactive permission prompts
 * can reach Pi.
 */
export function resolveAgySubagentExecution(
  model: SubagentRunOptions["model"]
): { isAgy: boolean; forceForeground: boolean } {
  if (!isAgyModel(model)) {
    return { isAgy: false, forceForeground: false };
  }
  const effectivePermission =
    getCachedAgySupportsCliDirName() === false
      ? readAgyPolicy()
      : getConfiguredAgyToolPermission();
  const forceForeground = agyRequiresPermissionReview(effectivePermission);
  return { isAgy: true, forceForeground };
}

/** Snapshot the model and thinking preference without mutating the parent session. */
export async function resolveSubagentModelOptions(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">,
  signal?: AbortSignal,
): Promise<{ options: ModelOptions } | { error: string }> {
  const store = EnhancedSettingsStore.getInstance();
  const configured = store.get("subagent.model");
  const thinking = store.get("subagent.thinkingLevel");
  const inheritModel = configured === MODEL_SETTING_SESSION_VALUE;
  if (isGatewayChildProcess() && (!inheritModel ? isAgyModelRef(configured) : isAgyModel(ctx.model))) {
    return {
      error:
        "Antigravity models cannot be used for subagents in Discord/WhatsApp gateway sessions (Google Antigravity Terms §6(c) prohibit sharing individual entitlements across users). Choose another 'subagent.model' in /settings-enhanced.",
    };
  }
  const model = inheritModel
    ? ctx.model
    : await findAvailablePickerModel(ctx, configured, signal).catch(() => undefined);

  if (signal?.aborted) return { error: "Subagent execution was cancelled before starting." };
  if (!model) {
    return {
      error: inheritModel
        ? "No active model selected in Pi session. Please select a model first."
        : `Configured subagent model '${configured}' is unavailable. Choose an available model or 'Use session model' in /settings-enhanced.`,
    };
  }

  return {
    options: {
      model,
      thinkingLevel: resolveSessionThinkingLevel(model, thinking, ctx.thinkingLevel),
      modelRuntime: (ctx.modelRegistry as any).runtime,
    },
  };
}
