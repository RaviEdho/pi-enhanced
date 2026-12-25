import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installLogoutHook } from "./accounts/logout.ts";
import { removeRetiredData } from "./accounts/retired.ts";
import { registerProviders } from "./providers/register.ts";
import { registerTools } from "./tools/register.ts";
import { registerUX } from "./ux/register.ts";
import { registerDiscordGateway } from "./gateway/register.ts";
import { registerWhatsAppGateway } from "./gateway/whatsapp/register.ts";

export default async function (pi: ExtensionAPI) {
  // Purge retired provider credentials before any account store is initialized.
  await removeRetiredData();

  // Register custom inference providers & dynamic model catalogs.
  await registerProviders(pi);

  // Register workflow & UX enhancements (working timer, continue shortcut, quota monitor & footer)
  registerUX(pi);

  // Hook into Pi's ModelRuntime.logout to present native account selector on multi-account logout.
  // Installed before registerTools so tool-level logout hooks (e.g. Antigravity) wrap outside it
  // and unwrap in LIFO order on session_shutdown.
  let restoreLogoutHook: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    restoreLogoutHook = installLogoutHook(ctx);
  });

  // Register agent capabilities & tools (scout search, web search/fetch, commit sub-agent, output compressor)
  registerTools(pi);
  await registerDiscordGateway(pi);
  registerWhatsAppGateway(pi);

  pi.on("session_shutdown", () => {
    restoreLogoutHook?.();
    restoreLogoutHook = undefined;
  });
}
