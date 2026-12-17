import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PlanModeManager } from "../../ux/plan/manager.js";
import { buildNonhumanPrompt, buildRuntimeMechanicsGuidelines } from "../../ux/prompt/nonhuman.js";
import { EnhancedSettingsStore } from "../../ux/settings/store.js";
import { clampEffort, isAgyModel, isGatewayChildProcess, loadCachedModels } from "../antigravity/catalog.js";
import { handleElicitationRequest } from "../antigravity/elicitation.js";
import { runAntigravityTask } from "../antigravity/run.js";
import { confirmToolPermission, isToolCallSettled } from "../antigravity/tool-components.js";
import type { AntigravityEffort, ToolCallRecord } from "../antigravity/types.js";
import { registerSearchInterceptor } from "../scout/interceptor.js";
import { registerCompressorToolResult } from "../compressor/index.js";
import {
  createWebFetchToolDefinition,
  createWebSearchToolDefinition,
} from "../web/tools.js";
import type {
  EscalationPayload,
  SubagentProgress,
  SubagentResult,
  SubagentRunOptions,
  SubagentTokenUsage,
} from "./types.js";

const DEFAULT_SUBAGENT_SYSTEM_PROMPT = `You are a focused, autonomous subagent running in an isolated execution sandbox.
Your role is to accomplish the delegated task directly, thoroughly, and concisely.
Work independently, inspect what you need, make necessary edits if tasked, and provide a clear, synthesized final response.

AUTONOMY & HEADLESS ENVIRONMENT:
- There is NO interactive human user in this sandbox session. Do not ask conversational questions or request confirmation in normal chat.
- Make reasonable engineering decisions and proceed autonomously to completion whenever feasible.
- If you encounter a fundamental blocker, missing permission, dangerous/destructive action (e.g. git reset --hard, database drops), or a major architectural fork that genuinely requires higher-level decision-making from the main agent, call the 'escalate' tool to cleanly hand off control with your partial findings and recommended options.

TOOL USAGE:
- Prefer 'web_search' and 'web_fetch' over 'curl' when external research is needed.
- Return a structured, concise handoff with exact file paths, line ranges, symbols, and verified results so it integrates cleanly back into the parent conversation.`;

const ALL_SUBAGENT_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "web_search",
  "web_fetch",
  "escalate",
];

const EscalateParametersSchema = Type.Object({
  reason: Type.Union(
    [
      Type.Literal("permission_needed"),
      Type.Literal("ambiguity"),
      Type.Literal("destructive_action"),
      Type.Literal("out_of_scope"),
      Type.Literal("blocker"),
    ],
    {
      description:
        "The primary reason why you cannot complete the delegated task autonomously without the main agent.",
    }
  ),
  questionOrDecision: Type.String({
    description:
      "The specific question, clarification, or critical decision required from the main agent.",
  }),
  partialFindings: Type.String({
    description:
      "Summary of what you investigated, discovered, or accomplished before escalating.",
  }),
  recommendedAction: Type.Optional(
    Type.String({
      description:
        "Your recommended option or course of action for the main agent, if any.",
    })
  ),
});

function createEscalateToolDefinition(
  onEscalate: (payload: EscalationPayload) => void
): ToolDefinition<typeof EscalateParametersSchema, any> {
  return {
    name: "escalate",
    label: "escalate",
    description:
      "Escalate the task back to the main agent when you hit an irresolvable blocker, missing permission, destructive action, or architectural fork requiring higher-level authority. Halts subagent execution cleanly.",
    parameters: EscalateParametersSchema,
    async execute(_toolCallId, params) {
      onEscalate(params as EscalationPayload);
      return {
        content: [
          {
            type: "text",
            text: "Task escalated to main agent. Halting subagent execution.",
          },
        ],
        details: params,
      };
    },
  };
}

function buildEscalationResult(
  escalation: EscalationPayload,
  turns: number,
  usage: SubagentTokenUsage,
  durationMs: number,
  model: string,
  thinkingLevel: any
): SubagentResult {
  let output = `[SUBAGENT ESCALATION: ${escalation.reason.toUpperCase()}]\n\n`;
  output += `Question / Decision Required:\n${escalation.questionOrDecision}\n\n`;
  output += `Partial Findings:\n${escalation.partialFindings}`;
  if (escalation.recommendedAction) {
    output += `\n\nRecommended Action:\n${escalation.recommendedAction}`;
  }

  return {
    output,
    turns,
    usage,
    durationMs,
    model,
    thinkingLevel,
    escalation,
  };
}

const AGY_EFFORTS = new Set<AntigravityEffort>(["low", "medium", "high", "xhigh"]);

function resolveAgyEffort(
  modelId: string,
  thinkingLevel: SubagentRunOptions["thinkingLevel"]
): AntigravityEffort | undefined {
  if (thinkingLevel === "off") return undefined;
  const cached = loadCachedModels()?.find((entry) => entry.id === modelId);
  if (cached?.efforts.length) {
    return clampEffort(thinkingLevel, cached.efforts);
  }
  return AGY_EFFORTS.has(thinkingLevel as AntigravityEffort)
    ? (thinkingLevel as AntigravityEffort)
    : undefined;
}

function formatAgyToolStep(call: ToolCallRecord): string {
  const title = call.title?.trim();
  if (!title) return call.name;
  const short = title.length > 50 ? `${title.slice(0, 47)}...` : title;
  return `${call.name}: ${short}`;
}

/**
 * Delegates a subagent task to Antigravity's own agent loop (`agy acp` with
 * headless fallback) so Antigravity keeps ownership of its tools and session.
 */
async function runAntigravitySubagent(options: SubagentRunOptions): Promise<SubagentResult> {
  if (isGatewayChildProcess()) {
    throw new Error(
      "Antigravity models cannot be used for subagents in Discord/WhatsApp gateway sessions (Google Antigravity Terms §6(c) prohibit sharing individual entitlements across users)."
    );
  }
  const settings = EnhancedSettingsStore.getInstance().getAll();
  const timeoutMs = options.timeoutMs ?? settings["subagent.timeoutMs"];
  const uiContext = options.uiContext;

  options.onUpdate?.({
    status: "Starting Antigravity…",
    turns: 0,
    tokens: 0,
    recentSteps: [],
  });

  const outcome = await runAntigravityTask({
    task: options.task,
    cwd: options.cwd,
    model: options.model.id,
    effort: resolveAgyEffort(options.model.id, options.thinkingLevel),
    mode: PlanModeManager.getInstance().isEnabled() ? "plan" : undefined,
    timeoutMs,
    signal: options.signal,
    onPermission: uiContext
      ? (request) => confirmToolPermission(request, uiContext, options.signal)
      : undefined,
    onElicitation: uiContext
      ? (request) => handleElicitationRequest(request, uiContext, options.signal)
      : undefined,
    onProgress: (progress) => {
      const recentSteps = progress.tools.slice(-5).map(formatAgyToolStep);
      const activeTool = [...progress.tools].reverse().find((call) => !isToolCallSettled(call));
      const currentTool = activeTool ? formatAgyToolStep(activeTool) : undefined;
      const status = activeTool
        ? `Executing ${activeTool.name}…`
        : progress.text.trim()
          ? "Antigravity responding…"
          : progress.thought.trim()
            ? "Antigravity thinking…"
            : "Antigravity working…";
      options.onUpdate?.({
        status,
        turns: Math.max(1, progress.tools.length),
        tokens: 0,
        currentTool,
        recentSteps,
      });
    },
  });

  if (outcome.error || !outcome.result) {
    throw new Error(outcome.error ?? "Antigravity task failed.");
  }

  const result = outcome.result;
  const u = result.usage;
  const input = u?.inputTokens ?? 0;
  const outputTokens = u?.outputTokens ?? 0;
  const reasoning = u?.thoughtTokens ?? 0;
  const cacheRead = u?.cachedReadTokens ?? 0;
  const cacheWrite = u?.cachedWriteTokens ?? 0;
  const totalTokens = u?.totalTokens ?? input + outputTokens + reasoning + cacheRead + cacheWrite;

  return {
    output: result.text.trim() || "(Antigravity returned no text)",
    turns: Math.max(1, result.tools.length),
    usage: {
      input,
      output: outputTokens,
      reasoning,
      cacheRead,
      cacheWrite,
      totalTokens,
    },
    durationMs: result.durationMs,
    model: `${options.model.provider}/${options.model.id}`,
    thinkingLevel: options.thinkingLevel,
    sessionId: result.sessionId,
    transport: result.transport,
  };
}

/**
 * Executes a task in an isolated in-process subagent session.
 * Uses the model and thinking level resolved at launch.
 */
export async function runSubagent(options: SubagentRunOptions): Promise<SubagentResult> {
  if (isAgyModel(options.model)) {
    return runAntigravitySubagent(options);
  }
  const startTime = Date.now();
  const cwd = options.cwd;
  const agentDir = getAgentDir();

  const settings = EnhancedSettingsStore.getInstance().getAll();
  const maxTurns = options.maxTurns ?? settings["subagent.maxTurns"];
  const timeoutMs = options.timeoutMs ?? settings["subagent.timeoutMs"];

  // Determine allowed tool names
  const baseToolNames = [...ALL_SUBAGENT_TOOL_NAMES];

  let selectedTools: string[];
  if (options.tools && options.tools.length > 0) {
    selectedTools = options.tools
      .map((t) => t.trim())
      .filter((t) => Boolean(t) && t !== "subagent");
    if (selectedTools.length === 0) {
      selectedTools = baseToolNames;
    }
  } else {
    selectedTools = baseToolNames;
  }

  let capturedEscalation: EscalationPayload | undefined;
  const ESCALATE_SIGNAL = "__SUBAGENT_ESCALATED__";

  // Provide enhanced custom tool definitions to the isolated session
  const customTools = [
    createWebSearchToolDefinition(),
    createWebFetchToolDefinition(),
    createEscalateToolDefinition((payload) => {
      capturedEscalation = payload;
      queueMicrotask(() => {
        internalAbortController.abort(new Error(ESCALATE_SIGNAL));
      });
    }),
  ];

  const baseSystemPrompt = options.systemPrompt || DEFAULT_SUBAGENT_SYSTEM_PROMPT;
  const scoutInterceptShell = settings["scout.interceptShell"];
  const compressorEnabled =
    settings["compressor.enabled"] &&
    process.env.PI_COMPRESSOR_DISABLED !== "1" &&
    process.env.PI_FILTER_DISABLED !== "1";
  const runtimeGuidelines = buildRuntimeMechanicsGuidelines({
    scoutInterceptShell,
    compressorEnabled,
    surface: "subagent",
  });
  const promptParts = [baseSystemPrompt];
  if (runtimeGuidelines.length > 0) {
    promptParts.push(runtimeGuidelines.map((rule) => `- ${rule}`).join("\n"));
  }
  if (settings["prompt.nonhuman"]) {
    promptParts.push(
      `<nonhuman>\n${buildNonhumanPrompt({
        scoutInterceptShell,
        compressorEnabled,
        surface: "subagent",
        includeRuntimeMechanics: false,
      })}\n</nonhuman>`
    );
  }
  const systemPrompt = promptParts.join("\n\n");

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPrompt,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        // Register Scout before Compressor so intercepted shell searches are
        // replaced and marked before output compression runs.
        registerSearchInterceptor(pi);
        registerCompressorToolResult(pi);
      },
    ],
  });
  await resourceLoader.reload();

  if (options.signal?.aborted) {
    throw new Error("Subagent execution was aborted before starting.");
  }

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    modelRuntime: options.modelRuntime,
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader,
    customTools,
    tools: selectedTools,
  });

  let turns = 0;
  const usage: SubagentTokenUsage = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  };

  let currentStatus = "Subagent started...";
  let currentTool: string | undefined;
  const recentSteps: string[] = [];

  const formatToolStep = (toolName: string, args: any): string => {
    let summary = toolName;
    if (args && typeof args === "object") {
      if (args.command) {
        const cmd = String(args.command).trim().replace(/\s+/g, " ");
        summary += `: \`${cmd.length > 50 ? `${cmd.slice(0, 47)}...` : cmd}\``;
      } else if (args.path) {
        summary += `: ${String(args.path)}`;
      } else if (args.pattern) {
        summary += `: "${String(args.pattern)}"`;
      } else if (args.patterns && Array.isArray(args.patterns)) {
        summary += `: [${args.patterns.map((p: any) => `"${p}"`).slice(0, 3).join(", ")}]`;
      } else if (args.query) {
        summary += `: "${String(args.query)}"`;
      } else if (args.url) {
        summary += `: ${String(args.url)}`;
      } else if (args.reason) {
        summary += `: [${String(args.reason)}] ${args.questionOrDecision ? `"${String(args.questionOrDecision).slice(0, 35)}..."` : ""}`;
      }
    }
    return summary;
  };

  const internalAbortController = new AbortController();
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  if (timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      internalAbortController.abort(new Error(`Subagent execution timed out after ${timeoutMs / 1000}s.`));
    }, timeoutMs);
    timeoutTimer.unref?.();
  }

  const onExternalAbort = () => {
    internalAbortController.abort(new Error("Subagent execution was aborted by caller."));
  };

  if (options.signal) {
    if (options.signal.aborted) {
      internalAbortController.abort(new Error("Subagent execution was aborted before starting."));
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "turn_start") {
      turns++;
      if (maxTurns > 0 && turns > maxTurns) {
        internalAbortController.abort(
          new Error(`Subagent reached maximum turn limit (${maxTurns} turns).`)
        );
      }
      currentStatus = `Turn ${turns}...`;
      options.onUpdate?.({
        status: currentStatus,
        turns,
        tokens: usage.totalTokens,
        currentTool,
        recentSteps: [...recentSteps],
      });
    } else if (event.type === "tool_execution_start") {
      const stepSummary = formatToolStep(event.toolName, event.args);
      currentTool = stepSummary;
      recentSteps.push(stepSummary);
      if (recentSteps.length > 5) {
        recentSteps.shift();
      }
      currentStatus = `Executing ${event.toolName}…`;
      options.onUpdate?.({
        status: currentStatus,
        turns,
        tokens: usage.totalTokens,
        currentTool,
        recentSteps: [...recentSteps],
      });
    } else if (event.type === "tool_execution_end") {
      currentTool = undefined;
      options.onUpdate?.({
        status: currentStatus,
        turns,
        tokens: usage.totalTokens,
        currentTool: undefined,
        recentSteps: [...recentSteps],
      });
    } else if (event.type === "message_end") {
      if (event.message.role === "assistant" && event.message.usage) {
        const u = event.message.usage;
        usage.input += u.input || 0;
        usage.output += u.output || 0;
        usage.reasoning += u.reasoning || 0;
        usage.cacheRead += u.cacheRead || 0;
        usage.cacheWrite += u.cacheWrite || 0;
        usage.totalTokens += u.totalTokens || ((u.input || 0) + (u.output || 0));
        options.onUpdate?.({
          status: currentStatus,
          turns,
          tokens: usage.totalTokens,
          currentTool,
          recentSteps: [...recentSteps],
        });
      }
    }
  });

  const abortPromise = new Promise<never>((_, reject) => {
    if (internalAbortController.signal.aborted) {
      reject(internalAbortController.signal.reason || new Error("Subagent execution was aborted."));
    } else {
      internalAbortController.signal.addEventListener(
        "abort",
        () => reject(internalAbortController.signal.reason || new Error("Subagent execution was aborted.")),
        { once: true }
      );
    }
  });

  let executionError: Error | undefined;

  try {
    await Promise.race([session.prompt(options.task), abortPromise]);

    if (capturedEscalation) {
      return buildEscalationResult(
        capturedEscalation,
        turns,
        usage,
        Date.now() - startTime,
        `${options.model.provider}/${options.model.id}`,
        options.thinkingLevel
      );
    }

    // Inspect assistant messages for errors that Pi does not throw as JS exceptions
    const assistantMessages = session.messages.filter((m) => m.role === "assistant");
    const lastAssistant = assistantMessages[assistantMessages.length - 1];

    if (lastAssistant && lastAssistant.stopReason === "error") {
      const errDetail = lastAssistant.errorMessage || "Unknown provider error";
      throw new Error(`Subagent model returned an error: ${errDetail}`);
    }

    if (lastAssistant && lastAssistant.stopReason === "aborted" && internalAbortController.signal.aborted) {
      throw (internalAbortController.signal.reason || new Error("Subagent execution was aborted."));
    }

    let output = session.getLastAssistantText();
    if (!output || !output.trim()) {
      // Fallback: collect any text content generated across earlier turns if final turn was blank
      const collected = assistantMessages
        .flatMap((m) => m.content)
        .filter((c): c is { type: "text"; text: string } => c.type === "text" && Boolean(c.text.trim()))
        .map((c) => c.text.trim())
        .join("\n\n");
      output = collected || "(Subagent completed without generating a response)";
    }

    const durationMs = Date.now() - startTime;

    return {
      output,
      turns,
      usage,
      durationMs,
      model: `${options.model.provider}/${options.model.id}`,
      thinkingLevel: options.thinkingLevel,
    };
  } catch (err: any) {
    if (capturedEscalation || err?.message === ESCALATE_SIGNAL) {
      if (capturedEscalation) {
        return buildEscalationResult(
          capturedEscalation,
          turns,
          usage,
          Date.now() - startTime,
          `${options.model.provider}/${options.model.id}`,
          options.thinkingLevel
        );
      }
    }

    executionError = err instanceof Error ? err : new Error(String(err));
    throw executionError;
  } finally {
    unsubscribe();
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }

    if (internalAbortController.signal.aborted || executionError) {
      try {
        await session.abort();
      } catch {
        // ignore
      }
    }
    try {
      session.dispose();
    } catch {
      // ignore
    }
  }
}
