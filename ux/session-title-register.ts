import type { ExtensionAPI, ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../lazy-load.ts";
import { EnhancedSettingsStore } from "./settings/store.ts";

const sessionTitleModule = createLazyLoader(() => import("./session-title.ts"));

/**
 * Lightweight registration wrapper for automatic session titling.
 * Loads `session-title.ts` only when a user message completes or the Discord
 * gateway invokes `/discord-thread-title`.
 */
export function registerAutomaticSessionTitle(pi: ExtensionAPI): void {
  let controller:
    | ReturnType<typeof import("./session-title.ts").createSessionTitleController>
    | undefined;
  let activeSessionId: string | undefined;

  const getController = async () => {
    if (controller) return controller;
    const { createSessionTitleController } = await sessionTitleModule.load();
    controller ??= createSessionTitleController(pi, () => activeSessionId);
    return controller;
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    activeSessionId = ctx.sessionManager.getSessionId();
  });

  pi.on("session_shutdown", () => {
    activeSessionId = undefined;
  });

  if (process.env.PI_ENHANCED_DISCORD_GATEWAY_CHILD === "1") {
    pi.registerCommand("discord-thread-title", {
      description: "Initialize a new Discord thread's automatic title",
      handler: async (args, ctx) => {
        const ctrl = await getController();
        await ctrl.handleDiscordThreadTitle(args, ctx);
      },
    });
  }

  pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) => {
    if (
      event.message.role !== "user" ||
      !EnhancedSettingsStore.getInstance().get("session.autoTitle")
    ) {
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId || sessionId !== activeSessionId || pi.getSessionName()?.trim()) {
      return;
    }
    void getController().then((ctrl) => ctrl.handleUserMessageEnd(event, ctx)).catch(() => {});
  });
}
