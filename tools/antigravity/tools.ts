/**
 * `antigravity_task` tool definition.
 *
 * Delegates a task to the Antigravity agent and returns its result. Antigravity
 * runs in its own loop with its own tools; Pi does not drive it as a model.
 */

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { detectAgy } from "./detect.js";
import { runAntigravityTask } from "./run.js";
import { formatStyledPreview } from "./tool-components.js";
import type { AntigravityEffort, AntigravityProgress, AntigravityTaskResult } from "./types.js";

const AntigravityTaskParametersSchema = Type.Object({
  task: Type.String({
    description:
      "The task for Antigravity to carry out in its own agent loop. State the goal and any constraints; Antigravity plans, edits files, and runs commands itself.",
  }),
  cwd: Type.Optional(
    Type.String({
      description: "Workspace directory for the task. Defaults to the current working directory.",
    })
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Antigravity model from its own catalog. Reasoning effort is a separate axis: use 'effort' rather than a -low/-high model suffix.",
    })
  ),
  effort: Type.Optional(
    Type.Union(
      [Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh")],
      { description: "Antigravity thinking level, when the model supports it." }
    )
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "Wall-clock limit for the whole task in milliseconds. When omitted, times out after 10 minutes of inactivity; 0 disables all timeouts.",
    })
  ),
});

export interface AntigravityTaskDetails {
  transport?: "acp" | "headless";
  sessionId?: string;
  model?: string;
  tier?: { name?: string; id?: string };
  usage?: AntigravityTaskResult["usage"];
  context?: { used: number; size: number };
  tools?: Array<{ name: string; title: string; output?: string }>;
  stopReason?: string;
  durationMs?: number;
  warnings?: string[];
  error?: string;
}

function describePermission(details: {
  toolCall?: { name?: string; title?: string; kind?: string; content?: Array<{ type?: string; path?: string; newText?: string }> };
}): { title: string; body: string } {
  const call = details.toolCall;
  const name = call?.name ?? "tool";
  const label = call?.title || name;
  const lines: string[] = [];
  lines.push(`Antigravity wants to run: ${name}`);
  if (call?.title) lines.push(call.title);
  const diff = call?.content?.find((entry) => entry.type === "diff");
  if (diff) {
    const path = diff.path ?? "file";
    lines.push("");
    lines.push(`Path: ${path}`);
    if (typeof diff.newText === "string") {
      const body = diff.newText.length > 1200 ? `${diff.newText.slice(0, 1200)}\n… (truncated)` : diff.newText;
      lines.push("Proposed content:");
      lines.push(body);
    }
  } else if (call?.kind === "execute") {
    lines.push("");
    lines.push("This runs a command in your workspace.");
  }
  return { title: `Antigravity: ${label}`, body: lines.filter(Boolean).join("\n") };
}

function formatResult(result: AntigravityTaskResult): string {
  const parts: string[] = [];
  parts.push(result.text.trim() || "(Antigravity returned no text)");
  if (result.tools.length > 0) {
    parts.push("");
    parts.push(`Tools used: ${result.tools.map((tool) => tool.name).join(", ")}`);
  }
  if (result.usage?.totalTokens) {
    parts.push(
      `Tokens: in ${result.usage.inputTokens ?? 0}, out ${result.usage.outputTokens ?? 0}, thoughts ${
        result.usage.thoughtTokens ?? 0
      }`
    );
  }
  return parts.join("\n");
}

export function createAntigravityTaskToolDefinition(): ToolDefinition<
  typeof AntigravityTaskParametersSchema,
  AntigravityTaskDetails
> {
  return {
    name: "antigravity_task",
    label: "Antigravity Task",
    description:
      "Delegate a coding task to Google Antigravity and return its result. Antigravity runs in its own agent loop with its own tools, approvals, and credentials; it is not a Pi model. Requires the Antigravity CLI ('agy') to be installed and signed in. Write the task as a goal, not a conversation turn.",
    promptSnippet:
      "antigravity_task(task, cwd?, model?, effort?): Delegate a task to Google Antigravity's own agent loop",
    promptGuidelines: [
      "Use 'antigravity_task' to hand a self-contained goal to Antigravity (for example a refactor or an investigation). It is a delegated subagent, not a chat model: it does not see this conversation.",
      "Do not use 'antigravity_task' for tasks that depend on the full current conversation, and do not expect it to inherit Pi's tools or context.",
      "Antigravity may prompt the user for approval. If the user's Antigravity CLI has 'toolPermission' set to 'always-proceed', no approval prompts are possible and the tool reports that warning.",
    ],
    parameters: AntigravityTaskParametersSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionContext) {
      const cwd = params.cwd?.trim() || process.cwd();

      const detection = await detectAgy();
      if (!detection.ok) {
        return {
          content: [
            {
              type: "text",
              text: `Antigravity is unavailable.\n\n${detection.problems.join("\n")}\n\nRun \`agy\` once in a terminal to sign in, then retry.`,
            },
          ],
          details: { error: detection.problems.join(" ") } satisfies AntigravityTaskDetails,
          isError: true,
        };
      }

      if (detection.warnings.length > 0 && ctx.hasUI) {
        for (const warning of detection.warnings) {
          if (warning.startsWith("agy toolPermission")) {
            const ok = await ctx.ui.confirm(
              "Antigravity approvals bypassed",
              `${warning}\n\nContinue and run the task without any approval prompts?`
            );
            if (!ok) {
              return {
                content: [{ type: "text", text: "Antigravity task cancelled: no approval channel is available." }],
                details: { error: "approvals unavailable", warnings: detection.warnings },
                isError: true,
              };
            }
          }
        }
      }

      const onPermission = async (request: {
        toolCall?: { name?: string; title?: string; kind?: string; content?: Array<{ type?: string; path?: string; newText?: string }> };
      }): Promise<boolean> => {
        const { title, body } = describePermission(request);
        return ctx.ui.confirm(title, body);
      };

      const outcome = await runAntigravityTask({
        task: params.task,
        cwd,
        model: params.model,
        effort: params.effort as AntigravityEffort | undefined,
        timeoutMs: params.timeoutMs,
        signal,
        onPermission,
        onProgress: (progress: AntigravityProgress) => {
          const snapshot = progress.text.trim();
          onUpdate?.({
            content: [
              {
                type: "text",
                text: snapshot.length > 0
                  ? `${snapshot.slice(-1500)}${progress.thought ? `\n\n(thinking: ${progress.thought.slice(-300)})` : ""}`
                  : "Antigravity is working…",
              },
            ],
            details: {
              tools: progress.tools,
              context: progress.context,
            } satisfies Partial<AntigravityTaskDetails>,
          });
        },
      });

      if (outcome.error || !outcome.result) {
        const warningText =
          outcome.detection.warnings.length > 0 ? `\n\n${outcome.detection.warnings.join("\n")}` : "";
        return {
          content: [
            { type: "text", text: `Antigravity task failed: ${outcome.error ?? "unknown error"}${warningText}` },
          ],
          details: { error: outcome.error, warnings: outcome.detection.warnings } satisfies AntigravityTaskDetails,
          isError: true,
        };
      }

      const result = outcome.result;
      return {
        content: [{ type: "text", text: formatResult(result) }],
        details: {
          transport: result.transport,
          sessionId: result.sessionId,
          model: result.model,
          tier: result.tier,
          usage: result.usage,
          context: result.context,
          tools: result.tools,
          stopReason: result.stopReason,
          durationMs: result.durationMs,
          warnings: outcome.detection.warnings,
        } satisfies AntigravityTaskDetails,
      };
    },
    renderCall(args, theme, context) {
      // Native Pi header shape: bold tool name, the primary parameter in
      // `accent`, secondary parameters in `toolOutput` (see `read`, `bash`).
      const params = (args ?? {}) as Record<string, unknown>;
      const clip = (value: string, max: number): string => {
        const single = value.replace(/\s+/g, " ").trim();
        return single.length > max ? `${single.slice(0, max - 1)}…` : single;
      };
      const header = theme.fg("toolTitle", theme.bold("antigravity_task"));
      const extras: string[] = [];
      if (typeof params.cwd === "string" && params.cwd.trim()) extras.push(`cwd ${params.cwd.trim()}`);
      if (typeof params.model === "string" && params.model.trim()) extras.push(`model ${params.model.trim()}`);
      if (typeof params.effort === "string" && params.effort.trim()) extras.push(`effort ${params.effort.trim()}`);
      if (typeof params.timeoutMs === "number" && params.timeoutMs > 0) {
        extras.push(`timeout ${Math.round(params.timeoutMs / 1000)}s`);
      }
      const suffix = extras.length > 0 ? theme.fg("toolOutput", ` (${extras.join(", ")})`) : "";
      const task = typeof params.task === "string" ? clip(params.task, 100) : "";
      if (!task) return new Text(`${header}${suffix}`, 0, 0);
      return new Text(`${header} ${theme.fg("accent", task)}${suffix}`, 0, 0);
    },
    renderResult(result, options, theme, context) {
      const body = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text" && Boolean(part.text))
        .map((part) => part.text)
        .join("\n");
      if (!body.trim()) return new Text("", 0, 0);
      return new Text(
        formatStyledPreview(body, {
          theme,
          color: result.isError ? "error" : "toolOutput",
          expanded: options.expanded || options.isPartial,
          keyText: context?.keyText,
        }),
        0,
        0
      );
    },
  };
}
