/**
 * Antigravity delegation facade.
 *
 * Picks a transport, enforces the "Antigravity owns the agent loop" rule, and
 * normalises results. It deliberately exposes no streaming-inference entry
 * point: Pi may delegate a task to Antigravity, never use it as a model.
 */

import { isGatewayChildProcess } from "./catalog.ts";
import { detectAgy, getConfiguredAgyToolPermission, resolveAgyCommand } from "./detect.ts";
import { runTaskAcp } from "./acp-session.ts";
import { runTaskHeadless } from "./headless.ts";
import type { AgyDetection, AntigravityTaskOptions, AntigravityTaskResult } from "./types.ts";

export interface RunTaskOutcome {
  result?: AntigravityTaskResult;
  detection: AgyDetection;
  error?: string;
}

/** Run one delegated task, choosing ACP when available. */
export async function runAntigravityTask(options: AntigravityTaskOptions): Promise<RunTaskOutcome> {
  if (isGatewayChildProcess()) {
    const error =
      "Antigravity is disabled in Discord/WhatsApp gateway sessions to comply with Google Antigravity Terms of Service §6(c) (no multi-user sharing of individual entitlements).";
    return {
      detection: { ok: false, command: resolveAgyCommand(), supportsAcp: false, problems: [error], warnings: [] },
      error,
    };
  }
  const detection = await detectAgy();
  if (!detection.ok) {
    return { detection, error: detection.problems.join(" ") };
  }
  if (!detection.supportsAcp && detection.auth?.supported && !detection.auth.signedIn) {
    return {
      detection,
      error: "Antigravity CLI is not signed in. Run /antigravity login to authenticate.",
    };
  }
  const effectiveOptions: AntigravityTaskOptions = {
    ...options,
    toolPermission: options.toolPermission ?? getConfiguredAgyToolPermission(),
  };
  try {
    const result = detection.supportsAcp
      ? await runTaskAcp(effectiveOptions)
      : await runTaskHeadless(effectiveOptions);
    return { result, detection };
  } catch (error) {
    return {
      detection,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export { detectAgy } from "./detect.ts";
export type {
  AgyDetection,
  AntigravityEffort,
  AntigravityProgress,
  AntigravityTaskOptions,
  AntigravityTaskResult,
} from "./types.ts";
