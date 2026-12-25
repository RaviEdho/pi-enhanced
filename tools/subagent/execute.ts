import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { ensureSubagentJobsInitialized, isSubagentActive } from "./register.ts";
import { jobManager } from "./jobs.ts";
import { MAX_SUBAGENT_OUTPUT_CHARS } from "./types.ts";

const subagentRuntime = createLazyLoader(async () => {
  const [{ resolveAgySubagentExecution, resolveSubagentModelOptions }, { runSubagent }] = await Promise.all([
    import("./model.ts"),
    import("./run.ts"),
  ]);
  return { resolveAgySubagentExecution, resolveSubagentModelOptions, runSubagent };
});

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

let consecutiveStatusPollCount = 0;
let lastPolledJobId: string | undefined;

export function recordToolExecution(toolName: string): void {
  if (toolName !== "subagent_status") {
    consecutiveStatusPollCount = 0;
    lastPolledJobId = undefined;
  }
}

export function resetConsecutiveStatusPolls(): void {
  consecutiveStatusPollCount = 0;
  lastPolledJobId = undefined;
}

export function getBackoffWaitMs(consecutiveCount: number): number {
  if (consecutiveCount <= 1) return 3000;
  if (consecutiveCount === 2) return 7000;
  if (consecutiveCount === 3) return 12000;
  if (consecutiveCount === 4) return 18000;
  return 25000;
}

export async function executeSubagentTool(
  params: {
    task: string;
    description?: string;
    tools?: string[];
    maxTurns?: number;
    timeoutMs?: number;
    background?: boolean;
  },
  signal: AbortSignal | undefined,
  onUpdate: ((update: any) => void) | undefined,
  ctx: ExtensionContext
) {
  if (!isSubagentActive()) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Subagent tools are currently disabled for this session ('subagent.enabled': false).",
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  ensureSubagentJobsInitialized(jobManager, ctx.ui);
  const { resolveSubagentModelOptions, resolveAgySubagentExecution, runSubagent } = await subagentRuntime.load();
  const selection = await resolveSubagentModelOptions(ctx, signal);
  if ("error" in selection) {
    return {
      content: [{ type: "text" as const, text: `Subagent error: ${selection.error}` }],
      details: undefined,
      isError: true,
    };
  }
  const options = {
    task: params.task,
    description: params.description,
    tools: params.tools,
    maxTurns: params.maxTurns,
    timeoutMs: params.timeoutMs,
    cwd: ctx.cwd,
    ...selection.options,
  };

  jobManager.setUIContext(ctx.ui);

  const { forceForeground } = resolveAgySubagentExecution(selection.options.model);
  const configuredMode = EnhancedSettingsStore.getInstance().get("subagent.defaultMode");
  const isBackground = forceForeground
    ? false
    : params.background !== undefined
      ? params.background
      : configuredMode === "background";

  if (isBackground) {
    const startResult = jobManager.startJob({
      ...options,
      deliverAsFollowUp: true,
    });

    if (!startResult.ok) {
      return {
        content: [{ type: "text" as const, text: `Failed to spawn background subagent: ${startResult.error}` }],
        details: undefined,
        isError: true,
      };
    }

    const job = startResult.job;
    return {
      content: [
        {
          type: "text" as const,
          text: `Background subagent spawned successfully.\nJob ID: ${job.id}\nTask: "${job.description}"\n\nYou can continue working immediately on other tasks. Once the subagent finishes, its results will be delivered automatically as a follow-up message into this session. Avoid polling 'subagent_status' rapidly in a tight loop—consecutive polls incur escalating wait cooldowns.`,
        },
      ],
      details: { jobId: job.id, status: "running" },
    };
  }

  try {
    const result = await runSubagent({
      ...options,
      uiContext: { hasUI: ctx.hasUI, mode: ctx.mode, ui: ctx.ui },
      signal,
      onUpdate: (prog) => {
        onUpdate?.({
          content: [{ type: "text" as const, text: `[subagent] ${prog.status}` }],
          details: prog,
        });
      },
    });

    let output = result.output;
    if (output.length > MAX_SUBAGENT_OUTPUT_CHARS) {
      output =
        output.slice(0, MAX_SUBAGENT_OUTPUT_CHARS) +
        `\n\n... [Output truncated (${result.output.length} characters total)] ...`;
    }

    return {
      content: [{ type: "text" as const, text: output }],
      details: result,
    };
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text" as const, text: `Subagent error: ${message}` }],
      details: undefined,
      isError: true,
    };
  }
}

export async function executeSubagentStatusTool(
  params: { jobId: string },
  signal: AbortSignal | undefined,
  onUpdate: ((update: any) => void) | undefined
) {
  if (!isSubagentActive()) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Subagent tools are currently disabled for this session ('subagent.enabled': false).",
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  ensureSubagentJobsInitialized(jobManager);
  let job = jobManager.getJob(params.jobId);
  if (!job) {
    resetConsecutiveStatusPolls();
    const allJobs = jobManager.listJobs().map((j) => `${j.id} (${j.status})`).join(", ") || "none";
    return {
      content: [
        {
          type: "text" as const,
          text: `No background subagent found with ID "${params.jobId}". Active/recent jobs: ${allJobs}`,
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  if (job.status === "running") {
    if (lastPolledJobId === params.jobId) {
      consecutiveStatusPollCount++;
    } else {
      consecutiveStatusPollCount = 1;
      lastPolledJobId = params.jobId;
    }

    const waitMs = getBackoffWaitMs(consecutiveStatusPollCount);
    const totalSec = Math.ceil(waitMs / 1000);
    const cooldownStartTime = Date.now();
    let frameIndex = 0;
    let activeJob = job;

    const emitTick = () => {
      const currentJob = activeJob;
      const elapsedCooldownMs = Date.now() - cooldownStartTime;
      const remainingSec = Math.max(1, totalSec - Math.floor(elapsedCooldownMs / 1000));
      const elapsedSec = parseFloat(((Date.now() - currentJob.startTime) / 1000).toFixed(1));
      const spinnerFrame = SPINNER_FRAMES[frameIndex];
      frameIndex = (frameIndex + 1) % SPINNER_FRAMES.length;

      onUpdate?.({
        content: [
          {
            type: "text" as const,
            text: `[subagent ${currentJob.id}] ${currentJob.lastStatus}${currentJob.currentTool ? ` (${currentJob.currentTool})` : ""}`,
          },
        ],
        details: {
          jobId: currentJob.id,
          status: currentJob.status,
          turns: currentJob.turns,
          durationSec: elapsedSec,
          currentTool: currentJob.currentTool,
          remainingSec,
          spinnerFrame,
          consecutivePolls: consecutiveStatusPollCount,
        },
      });
    };

    emitTick();
    const tickTimer = setInterval(() => {
      emitTick();
    }, 100);
    tickTimer.unref?.();

    try {
      const waitedJob = await jobManager.waitForJobOrTimeout(
        params.jobId,
        waitMs,
        signal,
        (progJob) => {
          activeJob = progJob;
        }
      );
      if (waitedJob) {
        job = waitedJob;
      }
    } catch (err: any) {
      if (signal?.aborted) {
        throw signal.reason || new Error("Subagent status poll was aborted by user.");
      }
      throw err;
    } finally {
      clearInterval(tickTimer);
    }
  }

  const isTerminal =
    job.status === "completed" ||
    job.status === "failed" ||
    job.status === "escalated" ||
    job.status === "cancelled";

  if (isTerminal) {
    resetConsecutiveStatusPolls();
  }

  if (job.status === "completed" || job.status === "failed" || job.status === "escalated") {
    jobManager.markJobPolledByAgent(params.jobId);
  }

  const elapsedSec = (((job.endTime ?? Date.now()) - job.startTime) / 1000).toFixed(1);

  let text = `Subagent ${job.id} Status: ${job.status.toUpperCase()}\n`;
  text += `Task: "${job.description}"\n`;
  text += `Duration: ${elapsedSec}s | Turns: ${job.turns} | Model: ${job.modelName}\n`;

  if (job.status === "escalated" && job.escalation) {
    text += `\n--- ESCALATION DETAILS ---\n`;
    text += `Reason: ${job.escalation.reason}\n`;
    text += `Question / Decision Required: ${job.escalation.questionOrDecision}\n`;
    let findings = job.escalation.partialFindings;
    if (findings.length > MAX_SUBAGENT_OUTPUT_CHARS) {
      findings =
        findings.slice(0, MAX_SUBAGENT_OUTPUT_CHARS) +
        `\n\n... [Findings truncated (${job.escalation.partialFindings.length} characters total). Full findings visible via /jobs] ...`;
    }
    text += `Partial Findings: ${findings}\n`;
    if (job.escalation.recommendedAction) {
      text += `Recommended Action: ${job.escalation.recommendedAction}\n`;
    }
  } else if (job.status === "completed" && job.result) {
    let output = job.result.output;
    if (output.length > MAX_SUBAGENT_OUTPUT_CHARS) {
      output =
        output.slice(0, MAX_SUBAGENT_OUTPUT_CHARS) +
        `\n\n... [Output truncated (${job.result.output.length} characters total). Full output visible via /jobs] ...`;
    }
    text += `\n--- Output ---\n${output}`;
  } else if (job.status === "failed") {
    let err = job.error || "Unknown error";
    if (err.length > MAX_SUBAGENT_OUTPUT_CHARS) {
      err =
        err.slice(0, MAX_SUBAGENT_OUTPUT_CHARS) +
        `\n\n... [Error truncated (${job.error!.length} characters total)] ...`;
    }
    text += `\nError: ${err}`;
  } else if (job.status === "running") {
    text += `Current status: ${job.lastStatus}`;
    if (job.currentTool) {
      text += `\nCurrently executing: ${job.currentTool}`;
    }
    if (job.recentSteps && job.recentSteps.length > 0) {
      text += `\nRecent actions:\n${job.recentSteps.map((s) => `  - ${s}`).join("\n")}`;
    }

    const nextWaitSec = (getBackoffWaitMs(consecutiveStatusPollCount + 1) / 1000).toFixed(0);
    text += `\n\n[Cooldown Policy: Subagent is actively running. Consecutive status checks incur increasing wait cooldowns (next wait: ~${nextWaitSec}s). Any cooldown is waived immediately as soon as the subagent finishes. You can perform other tasks in the meantime or allow the background result to be delivered automatically.]`;
  }

  return {
    content: [{ type: "text" as const, text }],
    details: {
      jobId: job.id,
      status: job.status,
      turns: job.turns,
      durationSec: parseFloat(elapsedSec),
      currentTool: job.currentTool,
      recentSteps: job.recentSteps,
      consecutivePolls: consecutiveStatusPollCount,
    },
  };
}

export async function executeSubagentCancelTool(params: { jobId: string }) {
  if (!isSubagentActive()) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Subagent tools are currently disabled for this session ('subagent.enabled': false).",
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  ensureSubagentJobsInitialized(jobManager);
  const cancelled = jobManager.cancelJob(params.jobId);
  if (!cancelled) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Could not cancel subagent "${params.jobId}": job not found or is already finished.`,
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  return {
    content: [{ type: "text" as const, text: `Background subagent "${params.jobId}" was cancelled.` }],
    details: { jobId: params.jobId, status: "cancelled" },
  };
}

export async function executeSubagentListTool(params: { status?: string }) {
  if (!isSubagentActive()) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Subagent tools are currently disabled for this session ('subagent.enabled': false).",
        },
      ],
      details: undefined,
      isError: true,
    };
  }

  ensureSubagentJobsInitialized(jobManager);
  const allJobs = jobManager.listJobs();
  const filter = params.status && params.status !== "all" ? params.status : undefined;
  const jobs = filter ? allJobs.filter((j) => j.status === filter) : allJobs;

  if (jobs.length === 0) {
    const msg = filter
      ? `No background subagents found with status "${filter}". Total jobs in session: ${allJobs.length}.`
      : "No background subagents have been launched in this session.";
    return {
      content: [{ type: "text" as const, text: msg }],
      details: { total: 0, jobs: [] },
    };
  }

  const rows = jobs.map((j) => {
    const elapsedSec = (((j.endTime ?? Date.now()) - j.startTime) / 1000).toFixed(1);
    let info = `[${j.id}] ${j.status.toUpperCase()} (${elapsedSec}s, ${j.turns} turns) - "${j.description}"`;
    if (j.status === "running") {
      info += `\n    Activity: ${j.lastStatus}`;
      if (j.currentTool) {
        info += ` (executing: ${j.currentTool})`;
      }
    } else if (j.status === "escalated" && j.escalation) {
      info += `\n    Escalation [${j.escalation.reason}]: ${j.escalation.questionOrDecision.slice(0, 75)}...`;
    } else if (j.status === "failed" && j.error) {
      const errPreview = j.error.length > 80 ? `${j.error.slice(0, 77)}...` : j.error;
      info += `\n    Error: ${errPreview}`;
    }
    return info;
  });

  const header = `Background Subagents (${jobs.length}${filter ? ` with status '${filter}'` : ""}):\n`;
  return {
    content: [{ type: "text" as const, text: header + rows.join("\n\n") }],
    details: {
      total: jobs.length,
      jobs: jobs.map((j) => ({
        id: j.id,
        status: j.status,
        turns: j.turns,
        description: j.description,
        startTime: j.startTime,
        endTime: j.endTime,
      })),
    },
  };
}
