/**
 * Antigravity subsystem registration.
 *
 * Provides two modes:
 *  - the `antigravity_task` tool: one-shot delegation from a normal Pi session
 *  - pipe mode: selecting an Antigravity model makes Pi a thin UI over the
 *    Antigravity agent loop (see pipe.ts)
 *
 * Registered unconditionally (unlike settings-gated tools) so existing prompt
 * caches are never invalidated by a later toggle. Both modes are inert — and
 * say so — when the `agy` CLI is missing or not signed in.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PlanModeManager } from "../../ux/plan/manager.js";
import { registerModelCatalog, loadCachedModels, refreshModels, AGY_PROVIDER_ID } from "./catalog.js";
import { detectAgy } from "./detect.js";
import { registerPipeRenderer } from "./entry-renderer.js";
import {
  attachSession,
  detachSession,
  isPipeArmed,
  pendingSessionFork,
  pendingSessionResume,
  registerPipeMode,
} from "./pipe.js";
import {
  activeBinding,
  ensurePiSessionPersisted,
  formatAgySession,
  isForkedSession,
  listAgySessions,
  looksLikeSessionId,
  type AgySessionSummary,
} from "./session-bindings.js";
import { createAntigravityTaskToolDefinition } from "./tools.js";
import type { AgyModelEntry } from "./catalog.js";

export const ANTIGRAVITY_TOOL_NAME = "antigravity_task";

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else console.log(message);
}

/**
 * Attach pipe mode to an existing Antigravity session.
 *
 * Without an argument this opens a picker over the sessions `agy` remembers for
 * this workspace. With one, it accepts a full Antigravity session id (or a
 * unique prefix of one), which is also what a binding recorded in another Pi
 * session looks like.
 */
async function handleResume(pi: ExtensionAPI, args: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const requested = args?.trim();

  if (!isPipeArmed()) {
    notify(ctx, "Antigravity: select an Antigravity model in /model first, then /antigravity resume.", "warning");
    return;
  }

  if (requested) {
    if (looksLikeSessionId(requested)) {
      attachSession(pi, ctx, requested);
      notify(ctx, `Antigravity: the next turn continues session ${requested}.`, "info");
      return;
    }
    const candidates = (await listAgySessions(ctx.cwd)).filter((session) =>
      session.sessionId.toLowerCase().startsWith(requested.toLowerCase())
    );
    if (candidates.length === 1) {
      attachSession(pi, ctx, candidates[0]!.sessionId, candidates[0]!.title);
      notify(ctx, `Antigravity: the next turn continues session ${candidates[0]!.sessionId}.`, "info");
      return;
    }
    notify(
      ctx,
      candidates.length === 0
        ? `Antigravity: no session matches "${requested}".`
        : `Antigravity: "${requested}" matches ${candidates.length} sessions. Pass a longer id.`,
      "warning"
    );
    return;
  }

  const sessions = await listAgySessions(ctx.cwd);
  if (sessions.length === 0) {
    notify(ctx, "Antigravity: no sessions reported for this workspace, so there is nothing to resume.", "warning");
    return;
  }

  if (!ctx.hasUI) {
    // No selector outside the TUI: print the ids so they can be passed back in.
    const boundId = pendingSessionResume();
    const lines = sessions.map((session) =>
      formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: boundId })
    );
    const ids = sessions.map((session) => `  ${session.sessionId}`);
    notify(
      ctx,
      `Antigravity sessions:\n${lines.map((line, index) => `${line}\n${ids[index]}`).join("\n")}\n\n` +
        "Attach one with /antigravity resume <session-id>.",
      "info"
    );
    return;
  }

  const bound = pendingSessionResume();
  const labels = sessions.map((session) => formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: bound }));
  const selected = await ctx.ui.select("Resume an Antigravity session", labels);
  if (selected === undefined) return;

  const index = labels.indexOf(selected);
  const session: AgySessionSummary | undefined = sessions[index];
  if (!session) return;

  const target = session.sessionId;
  if (target === bound) {
    notify(ctx, `Antigravity: already bound to session ${target}.`, "info");
    return;
  }
  attachSession(pi, ctx, target, session.title);
  notify(ctx, `Antigravity: the next turn continues session ${target}.`, "info");
}

async function handleFork(ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) {
    notify(
      ctx,
      "Antigravity: /antigravity fork requires interactive mode; use `pi --fork <session-id>` on the CLI.",
      "warning"
    );
    return;
  }
  const leafId = ctx.sessionManager.getLeafId();
  const hasBinding = Boolean(activeBinding(ctx) || pendingSessionResume() || pendingSessionFork());
  if (!leafId || !hasBinding) {
    notify(
      ctx,
      "Antigravity: no Antigravity session to fork yet. Send a turn first or use /antigravity resume.",
      "warning"
    );
    return;
  }
  ensurePiSessionPersisted(ctx);
  try {
    await ctx.fork(leafId, {
      position: "at",
      withSession: async (nextCtx) => {
        notify(
          nextCtx,
          "Antigravity: forked Pi session; the next turn branches Antigravity via session/fork.",
          "info"
        );
      },
    });
  } catch (error) {
    notify(
      ctx,
      `Antigravity: could not fork session (${error instanceof Error ? error.message : String(error)}).`,
      "error"
    );
  }
}

function formatDetectionReport(
  detection: Awaited<ReturnType<typeof detectAgy>>,
  models: AgyModelEntry[]
): string[] {
  const lines: string[] = [];
  lines.push(`CLI: ${detection.command}${detection.version ? ` (${detection.version})` : ""}`);
  lines.push(`ACP: ${detection.supportsAcp ? "available" : "unavailable (headless fallback)"}`);
  if (detection.policy) {
    lines.push(
      `Policy: toolPermission=${detection.policy.toolPermission ?? "(default)"}, ` +
        `agentMode=${detection.policy.agentMode ?? "(default)"}, ` +
        `allowNonWorkspaceAccess=${detection.policy.allowNonWorkspaceAccess ?? false}`
    );
  } else {
    lines.push("Policy: ~/.gemini/antigravity-cli/settings.json not found (agy defaults apply)");
  }
  lines.push(`Models: ${models.length > 0 ? `${models.length} selectable via /model` : "none discovered"}`);
  lines.push(`Pipe mode: ${isPipeArmed() ? "armed (Antigravity models selected)" : "off"}`);
  lines.push(
    `Execution mode: ${PlanModeManager.getInstance().isEnabled() ? "plan (ACP modeId: plan)" : "implement"}`
  );
  if (detection.problems.length > 0) {
    lines.push("");
    lines.push("Problems:");
    for (const problem of detection.problems) lines.push(`  ${problem}`);
  }
  if (detection.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of detection.warnings) lines.push(`  ${warning}`);
  }
  return lines;
}

export function registerAntigravity(pi: ExtensionAPI): void {
  pi.registerTool(createAntigravityTaskToolDefinition());
  registerPipeRenderer(pi);
  registerPipeMode(pi);

  let registered: AgyModelEntry[] = [];

  // Register cached models immediately so /model is populated at startup.
  // Discovery refreshes in the background and never blocks.
  try {
    registered = registerModelCatalog(pi, loadCachedModels() ?? [], registered);
  } catch {
    // A catalog failure must not break extension loading.
  }

  pi.registerCommand("antigravity", {
    description:
      "Antigravity status; `refresh` re-discovers models; `resume [session-id]` continues an earlier Antigravity session; `fork` branches into a new Pi + Antigravity session; `detach` starts a new one; `sessions` lists them",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const [action = "", ...rest] = args.trim() ? args.trim().split(/\s+/) : [];

      if (action === "refresh") {
        const models = await refreshModels(ctx.cwd);
        registered = registerModelCatalog(pi, models, registered);
        const message =
          models.length > 0
            ? `Antigravity: ${models.length} models refreshed. Pick one in /model to route chat through Antigravity.`
            : "Antigravity: no models discovered. Is the `agy` CLI installed and signed in?";
        if (ctx.hasUI) ctx.ui.notify(message, models.length > 0 ? "info" : "warning");
        else console.log(message);
        return;
      }

      if (action === "resume") {
        await handleResume(pi, rest[0], ctx);
        return;
      }

      if (action === "fork") {
        await handleFork(ctx);
        return;
      }

      if (action === "detach") {
        if (!isPipeArmed()) {
          notify(ctx, "Antigravity: pipe mode is off. Select an Antigravity model in /model first.", "warning");
          return;
        }
        const wasResume = pendingSessionResume();
        const wasFork = pendingSessionFork();
        detachSession(pi);
        notify(
          ctx,
          wasResume
            ? `Antigravity: detached from session ${wasResume}. The next turn starts a new session.`
            : wasFork
              ? `Antigravity: cancelled pending fork of ${wasFork}. The next turn starts a new session.`
              : "Antigravity: there was no session to detach. The next turn starts a new session.",
          "info"
        );
        return;
      }

      if (action === "sessions") {
        const sessions = await listAgySessions(ctx.cwd);
        const bound = pendingSessionResume();
        const lines = sessions.map((session) => formatAgySession(session, { currentCwd: ctx.cwd, boundSessionId: bound }));
        notify(
          ctx,
          sessions.length > 0
            ? `Antigravity sessions (${sessions.length}):\n${lines.join("\n")}`
            : "Antigravity: no sessions reported for this workspace.",
          sessions.length > 0 ? "info" : "warning"
        );
        return;
      }

      const detection = await detectAgy();
      const report = formatDetectionReport(detection, loadCachedModels() ?? []);
      const binding = activeBinding(ctx);
      const nextResume = pendingSessionResume();
      const nextFork = pendingSessionFork();
      report.push(
        `Session: ${
          nextResume
            ? `${nextResume}${binding?.model ? ` (${binding.model})` : ""}`
            : nextFork
              ? `none — next turn forks ${nextFork}${binding?.model ? ` (${binding.model})` : ""}`
              : "none — the next turn starts one"
        }`
      );
      if (isForkedSession(ctx)) {
        report.push(
          nextFork
            ? "Fork: inherits parent Antigravity context via `session/fork` on the next turn (`/antigravity detach` to start blank, `/antigravity resume` to attach another)."
            : nextResume
              ? "Fork: using its own Antigravity session."
              : "Fork: starts its own Antigravity session; `/antigravity resume` attaches an existing one."
        );
      }
      if (detection.ok) {
        report.push("");
        report.push(
          `Select an ${AGY_PROVIDER_ID}/* model in /model to chat through Antigravity, ` +
            "or call the 'antigravity_task' tool to delegate a one-off task."
        );
      } else {
        report.push("");
        report.push("Install the Antigravity CLI and run `agy` once to sign in.");
      }
      notify(ctx, report.join("\n"), detection.ok ? "info" : "warning");
    },
  });
}
