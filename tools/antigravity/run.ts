/**
 * Antigravity delegation facade.
 *
 * Picks a transport, enforces the "Antigravity owns the agent loop" rule, and
 * normalises results. It deliberately exposes no streaming-inference entry
 * point: Pi may delegate a task to Antigravity, never use it as a model.
 */

import { detectAgy } from "./detect.js";
import { runTaskAcp } from "./acp-session.js";
import { runTaskHeadless } from "./headless.js";
import type { AgyDetection, AntigravityTaskOptions, AntigravityTaskResult } from "./types.js";

export interface RunTaskOutcome {
  result?: AntigravityTaskResult;
  detection: AgyDetection;
  error?: string;
}

/** Run one delegated task, choosing ACP when available. */
export async function runAntigravityTask(options: AntigravityTaskOptions): Promise<RunTaskOutcome> {
  const detection = await detectAgy();
  if (!detection.ok) {
    return { detection, error: detection.problems.join(" ") };
  }
  try {
    const result = detection.supportsAcp
      ? await runTaskAcp(options)
      : await runTaskHeadless(options);
    return { result, detection };
  } catch (error) {
    return {
      detection,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export { detectAgy } from "./detect.js";
export type {
  AgyDetection,
  AntigravityEffort,
  AntigravityProgress,
  AntigravityTaskOptions,
  AntigravityTaskResult,
} from "./types.js";
