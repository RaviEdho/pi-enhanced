import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { ensureSubagentJobsInitialized, isSubagentActive } from "./register.ts";
import { jobManager } from "./jobs.ts";
import { runSubagent } from "./run.ts";
import type { SubagentResult } from "./types.ts";

const subagentModel = createLazyLoader(() => import("./model.ts"));
const taskLoaderModule = createLazyLoader(() => import("../../ux/task-loader.ts"));

/**
 * Handles the `/subagent [--sync|--fg] <task>` slash command.
 * Defaults to background execution unless `--sync`, `--fg`, or `--foreground` is specified.
 */
export async function handleSubagentCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  if (!isSubagentActive()) {
    const msg = "Subagents are currently disabled for this session ('subagent.enabled' is disabled). Enable 'subagent.enabled' in /settings-enhanced first.";
    if (ctx.hasUI) ctx.ui.notify(msg, "warning");
    else process.stderr.write(`${msg}\n`);
    return;
  }

  const isForeground = /(?<!\S)(--sync|-s|--fg|-f|--foreground)(?!\S)/i.test(args);
  const task = args
    .replace(/(?<!\S)(--sync|-s|--fg|-f|--foreground|--bg|-b|--background)(?!\S)/gi, "")
    .trim();

  if (!task) {
    if (ctx.hasUI) {
      ctx.ui.notify("Usage: /subagent [--sync] <task>", "warning");
    } else {
      process.stderr.write("Usage: /subagent [--sync] <task>\n");
    }
    return;
  }

  const { resolveSubagentModelOptions, resolveAgySubagentExecution } = await subagentModel.load();
  const selection = await resolveSubagentModelOptions(ctx, ctx.signal);
  if ("error" in selection) {
    if (ctx.hasUI) ctx.ui.notify(selection.error, "error");
    else process.stderr.write(`${selection.error}\n`);
    return;
  }
  const options = { task, cwd: ctx.cwd, ...selection.options };

  ensureSubagentJobsInitialized(jobManager, ctx.ui);
  jobManager.setUIContext(ctx.ui);

  const { forceForeground } = resolveAgySubagentExecution(selection.options.model);
  const defaultMode = EnhancedSettingsStore.getInstance().get("subagent.defaultMode");
  const isBackground = isForeground || forceForeground ? false : defaultMode === "background";
  if (isBackground) {
    const startResult = jobManager.startJob({
      ...options,
      deliverAsFollowUp: true,
    });

    if (!startResult.ok) {
      ctx.ui.notify(startResult.error, "error");
      return;
    }

    const job = startResult.job;
    ctx.ui.notify(`Spawned background subagent [${job.id}]. Results will be delivered on completion.`, "info");
    return;
  }

  const abortController = new AbortController();
  let result: SubagentResult | null = null;
  let runError: any = null;

  if (ctx.hasUI && typeof ctx.ui.custom === "function") {
    const { TaskLoader } = await taskLoaderModule.load();
    const shortDesc = task.length > 40 ? `${task.slice(0, 37)}…` : task;
    result = await ctx.ui.custom<SubagentResult | null>((tui, theme, _kb, done) => {
      const loader = new TaskLoader(tui, theme, "Subagent", `Subagent: ${shortDesc} (Initializing…)`);

      loader.onAbort = () => {
        abortController.abort();
        done(null);
      };

      runSubagent({
        ...options,
        uiContext: { hasUI: ctx.hasUI, mode: ctx.mode, ui: ctx.ui },
        signal: abortController.signal,
        onUpdate: (prog) => {
          const toolInfo = prog.currentTool ? ` (${prog.currentTool})` : "";
          loader.setMessage(`Subagent: ${shortDesc} • ${prog.status}${toolInfo}`);
        },
      })
        .then((res) => done(res))
        .catch((err) => {
          if (!abortController.signal.aborted) {
            runError = err;
          }
          done(null);
        });

      return loader;
    });
  } else {
    if (!ctx.hasUI) {
      process.stdout.write(`Starting subagent: "${task}"...\n`);
    }
    try {
      result = await runSubagent({
        ...options,
        uiContext: { hasUI: ctx.hasUI, mode: ctx.mode, ui: ctx.ui },
        signal: abortController.signal,
        onUpdate: (prog) => {
          if (!ctx.hasUI) {
            process.stdout.write(`[subagent] ${prog.status}\n`);
          }
        },
      });
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        runError = err;
      }
    }
  }

  if (abortController.signal.aborted) {
    if (ctx.hasUI) ctx.ui.notify("Subagent execution cancelled.", "info");
    else process.stderr.write("Subagent execution cancelled.\n");
    return;
  }

  if (runError) {
    const msg = runError instanceof Error ? runError.message : String(runError);
    if (ctx.hasUI) ctx.ui.notify(`Subagent failed: ${msg}`, "error");
    else process.stderr.write(`Subagent failed: ${msg}\n`);
    return;
  }

  if (!result) return;

  if (result.escalation) {
    if (ctx.hasUI) {
      const summaryMsg = `Subagent ESCALATED [${result.escalation.reason}] in ${(result.durationMs / 1000).toFixed(1)}s (${result.turns} turns).`;
      ctx.ui.notify(summaryMsg, "warning");
      await ctx.ui.editor(`Subagent Escalation [${result.escalation.reason}]`, result.output);
    } else {
      process.stdout.write(`\n=== Subagent Escalation [${result.escalation.reason}] ===\n${result.output}\n`);
    }
    return;
  }

  if (ctx.hasUI) {
    const summaryMsg = `Subagent finished in ${(result.durationMs / 1000).toFixed(1)}s (${result.turns} turn${result.turns > 1 ? "s" : ""}, ${result.usage.totalTokens} tokens).`;
    ctx.ui.notify(summaryMsg, "info");
    await ctx.ui.editor("Subagent Result", result.output);
  } else {
    process.stdout.write(`\n=== Subagent Result ===\n${result.output}\n`);
  }
}

/**
 * Handles `/jobs` slash command to list and manage background subagent jobs.
 */
export async function handleJobsCommand(ctx: ExtensionCommandContext): Promise<void> {
  ensureSubagentJobsInitialized(jobManager, ctx.ui);
  const jobs = jobManager.listJobs();
  if (jobs.length === 0) {
    const msg = isSubagentActive()
      ? "No background subagents have been run in this session."
      : "No background subagents have been run in this session. Subagents are currently disabled ('subagent.enabled'); enable it in /settings-enhanced to run new ones.";
    if (ctx.hasUI) ctx.ui.notify(msg, "info");
    else process.stdout.write(`${msg}\n`);
    return;
  }

  const items = jobs.map((j) => {
    const elapsed = (((j.endTime ?? Date.now()) - j.startTime) / 1000).toFixed(1);
    let desc = j.description;
    if (j.status === "escalated" && j.escalation) {
      desc = `[${j.escalation.reason}] ${desc}`;
    }
    return `[${j.id}] ${j.status.toUpperCase()} (${elapsed}s, ${j.turns} turns) - ${desc}`;
  });

  if (ctx.hasUI) {
    const selected = await ctx.ui.select("Background Subagent Jobs", [
      ...items,
      "Cancel all running subagents",
    ]);

    if (!selected) return;

    if (selected === "Cancel all running subagents") {
      jobManager.cancelAllJobs();
      ctx.ui.notify("All running background subagents have been cancelled.", "info");
      return;
    }

    const match = selected.match(/\[(sub_[a-z0-9]+)\]/);
    if (match) {
      const job = jobManager.getJob(match[1]);
      if (job && job.result) {
        const title = job.status === "escalated" ? `Subagent [${job.id}] Escalation` : `Subagent [${job.id}] Output`;
        await ctx.ui.editor(title, job.result.output);
      } else if (job && job.status === "running") {
        const action = await ctx.ui.select(`Subagent [${job.id}] is running`, [
          "Cancel this subagent",
        ]);
        if (action?.startsWith("Cancel")) {
          jobManager.cancelJob(job.id);
          ctx.ui.notify(`Subagent [${job.id}] cancelled.`, "info");
        }
      }
    }
  } else {
    process.stdout.write(items.join("\n") + "\n");
  }
}
