import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { createLazyLoader } from "../../lazy-load.ts";
import type { TurnSummary } from "./index.ts";

const TURN_SUMMARY_ENTRY_TYPE = "pi-enhanced-turn-summary";
const timerModule = createLazyLoader(() => import("./index.ts"));

/**
 * Lightweight working timer registration: keeps the `turn-summary` entry
 * renderer and agent lifecycle hooks registered synchronously while loading
 * `ux/timer/index.ts` on the first turn or when a resumed transcript renders
 * a turn summary.
 */
export function registerWorkingTimer(pi: ExtensionAPI): void {
  let controller:
    | ReturnType<typeof import("./index.ts").createWorkingTimerController>
    | undefined;

  const ensureController = async () => {
    if (controller) return controller;
    const { createWorkingTimerController } = await timerModule.load();
    controller ??= createWorkingTimerController(pi);
    return controller;
  };

  pi.registerEntryRenderer<TurnSummary>(TURN_SUMMARY_ENTRY_TYPE, (entry, options, theme) => {
    const loaded = timerModule.peek();
    if (loaded) {
      return loaded.renderTurnSummaryEntry(entry.data, options, theme);
    }
    let inner: Component | undefined;
    let resolved = false;
    void timerModule.load().then((mod) => {
      resolved = true;
      inner = mod.renderTurnSummaryEntry(entry.data, options, theme);
    }).catch(() => {});
    return {
      render(width: number): string[] {
        if (!resolved) {
          const nowLoaded = timerModule.peek();
          if (nowLoaded) {
            resolved = true;
            inner = nowLoaded.renderTurnSummaryEntry(entry.data, options, theme);
          }
        }
        return inner ? [...inner.render(width)] : [];
      },
      invalidate(): void {
        inner?.invalidate?.();
      },
    };
  });

  pi.on("agent_start", async (_event, ctx) => {
    (await ensureController()).onAgentStart(ctx);
  });
  pi.on("turn_start", async (_event, ctx) => {
    (await ensureController()).onTurnStart(ctx);
  });
  pi.on("ui_prompt_start", async (_event, ctx) => {
    controller?.onUiPromptStart(ctx);
  });
  pi.on("ui_prompt_end", async (_event, ctx) => {
    controller?.onUiPromptEnd(ctx);
  });
  pi.on("before_provider_request", async () => {
    controller?.onBeforeProviderRequest();
  });
  pi.on("message_update", async (event, ctx) => {
    controller?.onMessageUpdate(event, ctx);
  });
  pi.on("message_end", async (event, ctx) => {
    controller?.onMessageEnd(event, ctx);
  });
  pi.on("turn_end", async () => {
    controller?.onTurnEnd();
  });
  pi.on("agent_end", async () => {
    controller?.onAgentEnd();
  });
  pi.on("agent_settled", async (_event, ctx) => {
    controller?.onAgentSettled(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    controller?.onSessionShutdown(ctx);
    controller = undefined;
  });
}
