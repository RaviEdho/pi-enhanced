import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createLazyLoader } from "../../lazy-load.ts";
import type { SubagentResult } from "./types.ts";

const subagentExecute = createLazyLoader(() => import("./execute.ts"));

const SubagentParametersSchema = Type.Object({
  task: Type.String({
    description: "Detailed instructions or prompt for the subagent to perform in its isolated context.",
  }),
  description: Type.Optional(
    Type.String({
      description: "Short human-readable summary of the subagent's task (e.g. 'Inspect auth middleware').",
    })
  ),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Optional list of tools the subagent is allowed to use. Available tools include 'read', 'bash', 'edit', 'write', 'web_search', 'web_fetch'. Defaults to all available tools.",
    })
  ),
  maxTurns: Type.Optional(
    Type.Number({
      description:
        "Maximum model turns before stopping. If omitted, uses the configured default from /settings-enhanced. Set 0 for no turn limit.",
    })
  ),
  timeoutMs: Type.Optional(
    Type.Number({
      description:
        "Timeout in milliseconds before stopping. If omitted, uses the configured default from /settings-enhanced. Set 0 for no timeout.",
    })
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Whether to run in the background. Defaults to true (runs non-blocking in the background, returning immediately with a jobId). Set to false to run synchronously and block until finished.",
      default: true,
    })
  ),
});

export function createSubagentToolDefinition(): ToolDefinition<typeof SubagentParametersSchema, any> {
  return {
    name: "subagent",
    label: "subagent",
    description:
      "Delegate a task to an isolated subagent with its own clean context window. Uses the configured subagent model (the parent session model by default) and thinking level (inherits the parent's effort by default). When configured with a google-antigravity/* model, delegates to Antigravity's own agent loop via 'agy'. Runs in the background by default (non-blocking, returns jobId) or synchronously (blocking with background: false; Antigravity 'request-review'/'strict' policy always runs in foreground).",
    promptSnippet: "Delegate an independent task to an isolated subagent (background by default, or background: false to block)",
    promptGuidelines: [
      "Use 'subagent' for broad exploration or independent parallelizable tasks that would bloat the main context—not for trivial single-file lookups.",
      "Background subagents auto-deliver results as a follow-up message; continue other work and do not poll 'subagent_status' in a loop.",
    ],
    parameters: SubagentParametersSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const { executeSubagentTool } = await subagentExecute.load();
      return await executeSubagentTool(params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      let text = theme.fg("toolTitle", theme.bold("subagent "));
      if (args?.background === false) {
        text += theme.fg("warning", "[sync] ");
      } else {
        text += theme.fg("dim", "[bg] ");
      }
      const label = args?.description || (args?.task ? args.task.slice(0, 60).replace(/\n/g, " ") : "");
      if (label) {
        text += theme.fg("muted", `"${label}"`);
      }
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    renderResult(result, { expanded, isPartial }, theme, _context) {
      if (isPartial) {
        const prog = result.details as any;
        const status = prog?.status || "Executing…";
        return new Text(theme.fg("accent", `⠋ ${status}`), 0, 0);
      }

      if (result.isError) {
        const errText = result.content[0]?.type === "text" ? result.content[0].text : "Subagent failed";
        return new Text(theme.fg("error", `✗ ${errText}`), 0, 0);
      }

      const details = result.details as SubagentResult | { jobId: string; status: string } | undefined;
      if (details && "jobId" in details && details.status === "running") {
        return new Text(
          `${theme.fg("accent", "⚡")}${theme.fg("dim", `[${details.jobId}]`)} ${theme.fg("muted", "spawned (background)")}`,
          0,
          0
        );
      }

      const subResult = details as SubagentResult | undefined;
      const durationSec = subResult ? (subResult.durationMs / 1000).toFixed(1) : "0.0";
      const turns = subResult?.turns ?? 1;
      const tokens = subResult?.usage?.totalTokens ?? 0;
      const isEscalated = !!subResult?.escalation;
      const icon = isEscalated ? "▲" : "✓";
      const statusColor = isEscalated ? "warning" : "muted";
      const tag = theme.fg("dim", "[sync]");
      const statusText = theme.fg("muted", isEscalated ? "escalated" : "completed");
      const metricsText = theme.fg(
        "dim",
        `(${durationSec}s, ${turns} turn${turns === 1 ? "" : "s"}, ${tokens.toLocaleString()} tokens)`
      );

      let summary = `${theme.fg(statusColor, icon)} ${tag} ${statusText} ${metricsText}`;
      if (isEscalated && subResult?.escalation) {
        summary += ` ${theme.fg("warning", `[${subResult.escalation.reason}]`)}`;
      }

      if (expanded) {
        const outputText = result.content[0]?.type === "text" ? result.content[0].text : "";
        summary += `\n${theme.fg("dim", "─".repeat(40))}\n${outputText}`;
      }

      return new Text(summary, 0, 0);
    },
  };
}

export function recordToolExecution(toolName: string): void {
  subagentExecute.peek()?.recordToolExecution(toolName);
}

export function resetConsecutiveStatusPolls(): void {
  subagentExecute.peek()?.resetConsecutiveStatusPolls();
}

export function getBackoffWaitMs(consecutiveCount: number): number {
  if (consecutiveCount <= 1) return 3000;
  if (consecutiveCount === 2) return 7000;
  if (consecutiveCount === 3) return 12000;
  if (consecutiveCount === 4) return 18000;
  return 25000;
}

const SubagentStatusParametersSchema = Type.Object({
  jobId: Type.String({
    description: "The unique ID of the background subagent job (e.g. 'sub_a1b2c3').",
  }),
});

export function createSubagentStatusToolDefinition(): ToolDefinition<typeof SubagentStatusParametersSchema, any> {
  return {
    name: "subagent_status",
    label: "subagent_status",
    description: "Check the progress or output of a running or completed background subagent by its jobId.",
    promptSnippet: "Check progress or output of a background subagent by jobId",
    parameters: SubagentStatusParametersSchema,
    async execute(_toolCallId, params, signal, onUpdate) {
      const { executeSubagentStatusTool } = await subagentExecute.load();
      return await executeSubagentStatusTool(params, signal, onUpdate);
    },
    renderCall(args, theme, context) {
      const text = theme.fg("toolTitle", theme.bold("subagent_status ")) + theme.fg("muted", args?.jobId || "");
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    renderResult(result, { isPartial }, theme) {
      const first = result.content[0];
      const firstText = first && first.type === "text" ? first.text : "";
      if (result.isError) {
        return new Text(theme.fg("error", firstText || "Job not found"), 0, 0);
      }
      const details = result.details as any;
      if (!details) {
        return new Text(firstText, 0, 0);
      }

      const duration =
        typeof details.durationSec === "number"
          ? `${details.durationSec.toFixed(1)}s`
          : details.durationSec !== undefined
            ? `${details.durationSec}s`
            : undefined;
      const turns =
        details.turns !== undefined
          ? `${details.turns} turn${details.turns === 1 ? "" : "s"}`
          : undefined;
      const metrics = [duration, turns].filter(Boolean).join(", ");
      const metricsStr = metrics ? ` (${metrics})` : "";

      if (isPartial) {
        const frame = details.spinnerFrame || "⠋";
        const cooldown =
          details.remainingSec !== undefined && details.remainingSec > 0
            ? ` [cooldown: ${details.remainingSec}s]`
            : "";
        const toolRaw = details.currentTool;
        const toolText = toolRaw ? (toolRaw.length > 40 ? `${toolRaw.slice(0, 37)}…` : toolRaw) : "";
        const tool = toolText ? ` • ${toolText}` : "";

        return new Text(
          `${theme.fg("accent", frame)} ${theme.fg("dim", `[${details.jobId}]`)} ${theme.fg("muted", "running")}${theme.fg("warning", cooldown)}${metricsStr}${theme.fg("dim", tool)}`,
          0,
          0
        );
      }

      const icon =
        details.status === "running"
          ? "⚡"
          : details.status === "escalated"
            ? "▲"
            : details.status === "completed"
              ? "✓"
              : "✗";
      const statusColor =
        details.status === "running"
          ? "accent"
          : details.status === "escalated"
            ? "warning"
            : details.status === "completed"
              ? "muted"
              : "error";
      const iconSpace = icon === "⚡" ? "" : " ";
      const line = `${theme.fg(statusColor, icon)}${iconSpace}${theme.fg("dim", `[${details.jobId}]`)} ${theme.fg("muted", details.status)}${metricsStr}`;
      return new Text(line, 0, 0);
    },
  };
}

const SubagentCancelParametersSchema = Type.Object({
  jobId: Type.String({
    description: "The unique ID of the background subagent job to cancel.",
  }),
});

export function createSubagentCancelToolDefinition(): ToolDefinition<typeof SubagentCancelParametersSchema, any> {
  return {
    name: "subagent_cancel",
    label: "subagent_cancel",
    description: "Cancel a running background subagent job.",
    promptSnippet: "Cancel a running background subagent job",
    parameters: SubagentCancelParametersSchema,
    async execute(_toolCallId, params) {
      const { executeSubagentCancelTool } = await subagentExecute.load();
      return await executeSubagentCancelTool(params);
    },
    renderCall(args, theme, context) {
      const text = theme.fg("toolTitle", theme.bold("subagent_cancel ")) + theme.fg("muted", args?.jobId || "");
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    renderResult(result, _options, theme) {
      const first = result.content[0];
      const firstText = first && first.type === "text" ? first.text : "";
      if (result.isError) {
        return new Text(theme.fg("error", firstText || "Cancel failed"), 0, 0);
      }
      const details = result.details as any;
      const jobId = details?.jobId ? `[${details.jobId}]` : "";
      return new Text(
        `${theme.fg("error", "✗")} ${theme.fg("dim", jobId)} ${theme.fg("muted", "cancelled")}`,
        0,
        0
      );
    },
  };
}

const SubagentListParametersSchema = Type.Object({
  status: Type.Optional(
    Type.Union(
      [
        Type.Literal("all"),
        Type.Literal("running"),
        Type.Literal("completed"),
        Type.Literal("escalated"),
        Type.Literal("failed"),
        Type.Literal("cancelled"),
      ],
      {
        description:
          "Filter jobs by status ('running', 'completed', 'escalated', 'failed', 'cancelled', or 'all'). Defaults to 'all'.",
      }
    )
  ),
});

export function createSubagentListToolDefinition(): ToolDefinition<typeof SubagentListParametersSchema, any> {
  return {
    name: "subagent_list",
    label: "subagent_list",
    description:
      "List all active and recent background subagent jobs with their status, turn count, duration, and current activity.",
    promptSnippet: "List active and recent background subagent jobs",
    parameters: SubagentListParametersSchema,
    async execute(_toolCallId, params) {
      const { executeSubagentListTool } = await subagentExecute.load();
      return await executeSubagentListTool(params);
    },
    renderCall(args, theme, context) {
      const filter = args?.status ? ` [${args.status}]` : "";
      const text = theme.fg("toolTitle", theme.bold("subagent_list")) + theme.fg("dim", filter);
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    renderResult(result, _options, theme) {
      const details = result.details as any;
      const count = details?.totalCount ?? 0;
      return new Text(theme.fg("muted", `${count} subagent job${count === 1 ? "" : "s"}`), 0, 0);
    },
  };
}
