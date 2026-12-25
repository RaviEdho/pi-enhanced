/**
 * Headless fallback: one delegated task over `agy -p --output-format stream-json`.
 *
 * Used only when the installed CLI has no ACP server. Consequences of this
 * transport, accepted deliberately:
 *  - no approval channel (permission decisions are `agy`'s alone),
 *  - no plan tier, no context-window reporting,
 *  - model and effort are chosen with `--model` / `--effort` flags.
 */

import { spawn } from "node:child_process";
import {
  getConfiguredAgyToolPermission,
  resolveAgyCommand,
  supportsAgySettingsFlag,
} from "./detect.ts";
import { getAgyCliEnv } from "./profiles.ts";
import { normalizeToolOutput } from "./normalize.ts";
import type {
  AntigravityProgress,
  AntigravityTaskOptions,
  AntigravityTaskResult,
  PromptUsage,
} from "./types.ts";

const HEADLESS_IDLE_TIMEOUT_MS = 600_000;
const MAX_TIMER_MS = 2_147_483_647;

interface StreamEvent {
  event?: string;
  init?: { model?: string; cwd?: string };
  step_update?: {
    step_type?: string;
    state?: string;
    text_delta?: string;
    tool_name?: string;
    tool_info?: { name?: string; output?: string; parameters?: Record<string, unknown> };
    usage?: Record<string, number>;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    usage?: Record<string, number>;
  };
}

function toUsage(raw: Record<string, number> | undefined): PromptUsage | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    cachedReadTokens: raw.cache_read_tokens,
    cachedWriteTokens: raw.cache_write_tokens,
    thoughtTokens: raw.thinking_tokens,
    totalTokens: raw.total_tokens,
  };
}

export async function runTaskHeadless(options: AntigravityTaskOptions): Promise<AntigravityTaskResult> {
  const startedAt = Date.now();
  const command = resolveAgyCommand();
  const args = ["-p", options.task, "--output-format", "stream-json"];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  if (options.mode === "plan") args.push("--mode", "plan");
  if (await supportsAgySettingsFlag(command)) {
    const toolPermission = options.toolPermission ?? getConfiguredAgyToolPermission();
    args.push("--settings", JSON.stringify({ toolPermission }));
  }

  const progress: AntigravityProgress = { text: "", thought: "", tools: [] };
  const wallTimeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_TIMER_MS)
      : 0;
  const idleTimeoutMs = options.timeoutMs === undefined ? HEADLESS_IDLE_TIMEOUT_MS : 0;

  const cliEnv = getAgyCliEnv();
  const spawnEnv =
    cliEnv || options.cwd
      ? {
          ...(cliEnv ?? process.env),
          ...(options.cwd ? { PI_SCOUT_CWD: options.cwd } : {}),
        }
      : undefined;

  return new Promise<AntigravityTaskResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let sessionId: string | undefined;
    let model: string | undefined;
    let final: StreamEvent["result"];
    let failure: Error | undefined;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const emit = () =>
      options.onProgress?.({
        text: progress.text,
        thought: progress.thought,
        tools: progress.tools,
        context: progress.context,
      });

    const finish = () => {
      if (settled) return;
      settled = true;
      if (wallTimer) clearTimeout(wallTimer);
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener("abort", onAbort);

      if (failure) {
        reject(failure);
        return;
      }
      if (!final) {
        reject(new Error(`Antigravity headless run produced no result${stderr ? "" : " (no output)"}`));
        return;
      }
      if (final.status && final.status !== "SUCCESS") {
        reject(new Error(`Antigravity headless run failed: ${final.error ?? final.status}`));
        return;
      }
      resolve({
        text: progress.text || final.response || "",
        thought: progress.thought,
        tools: progress.tools,
        usage: toUsage(final.usage),
        stopReason: "end_turn",
        sessionId,
        model,
        durationMs: Date.now() - startedAt,
        transport: "headless",
      });
    };

    const killAndFail = (error: Error) => {
      failure ??= error;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish();
    };

    if (wallTimeoutMs > 0) {
      wallTimer = setTimeout(
        () => killAndFail(new Error(`Antigravity headless run timed out after ${wallTimeoutMs}ms`)),
        wallTimeoutMs
      );
    }

    const resetIdle = () => {
      if (settled || idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => killAndFail(new Error(`Antigravity headless run timed out after ${idleTimeoutMs}ms of inactivity`)),
        idleTimeoutMs
      );
    };
    resetIdle();

    const onAbort = () => {
      failure ??= new Error("Antigravity headless run aborted");
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      resetIdle();
      stdout += chunk;
      let index: number;
      while ((index = stdout.indexOf("\n")) >= 0) {
        const line = stdout.slice(0, index).trim();
        stdout = stdout.slice(index + 1);
        if (!line) continue;
        let event: StreamEvent;
        try {
          event = JSON.parse(line) as StreamEvent;
        } catch {
          continue;
        }
        switch (event.event) {
          case "init":
            model = event.init?.model;
            break;
          case "step_update": {
            const step = event.step_update;
            if (!step) break;
            if (step.step_type === "agent_response" && step.text_delta) {
              progress.text += step.text_delta;
              emit();
            } else if (step.step_type === "tool" && step.tool_info) {
              const name = step.tool_info.name ?? step.tool_name ?? "tool";
              const params = step.tool_info.parameters;
              const normalized =
                step.tool_info.output !== undefined
                  ? normalizeToolOutput({ name, args: params, rawOutput: step.tool_info.output })
                  : undefined;
              progress.tools.push({
                name,
                title: step.tool_info.name ?? step.tool_name ?? "",
                args: params,
                status: step.state,
                output: normalized?.output,
                exitCode: normalized?.exitCode,
                truncated: normalized?.truncated,
                fullOutputPath: normalized?.fullOutputPath,
              });
              emit();
            }
            break;
          }
          case "result":
            final = event.result;
            sessionId = event.result?.conversation_id;
            break;
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      resetIdle();
      // Retained only for an error suffix; never logged or returned verbatim.
      stderr = String(chunk).slice(-2000);
    });
    child.on("error", (error) => {
      failure ??= new Error(`Failed to run the Antigravity CLI: ${error.message}`);
      finish();
    });
    child.on("close", () => finish());
  });
}
