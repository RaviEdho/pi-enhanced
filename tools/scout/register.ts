import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLazyLoader } from "../../lazy-load.ts";
import { EnhancedSettingsStore } from "../../ux/settings/store.ts";
import { registerSearchInterceptor } from "./interceptor.ts";

const scoutEngine = createLazyLoader(() => import("./engine.ts"));

/** Register Scout maintenance slash commands (`/scout-rescan`, `/scout-health`). */
export function registerScoutCommands(pi: ExtensionAPI): void {
  pi.registerCommand("scout-rescan", {
    description: "Force rescan the repository index and refresh git status",
    handler: async (_args, ctx) => {
      const { loadFileIndexer } = await scoutEngine.load();
      const { FileIndexer } = await loadFileIndexer();
      const indexer = FileIndexer.getInstance(ctx.cwd);
      await indexer.scan(true);
      const message = `Rescanned ${indexer.getIndexedFileCount()} files (${indexer.getGitModifiedCount()} git modified/staged/untracked).`;
      if (ctx.hasUI && ctx.mode === "tui") ctx.ui.notify(message, "info");
      else console.log(message);
    },
  });
  pi.registerCommand("scout-health", {
    description: "Display health, file count, and memory metrics for Scout index",
    handler: async (_args, ctx) => {
      const { loadFileIndexer } = await scoutEngine.load();
      const { FileIndexer } = await loadFileIndexer();
      const indexer = FileIndexer.getInstance(ctx.cwd);
      const interceptorActive = EnhancedSettingsStore.getInstance().get("scout.interceptShell");
      const message = [
        `Scout Search Engine Health (${interceptorActive ? "Active" : "Disabled"}):`,
        `  Shell Intercept: ${interceptorActive ? "Active" : "Disabled"}`,
        `  Files Indexed:   ${indexer.getIndexedFileCount()}`,
        `  Git Tracked:     ${indexer.getGitModifiedCount()}`,
        `  Process Heap:    ${Math.round(process.memoryUsage().heapUsed / 1024)} KB`,
        "  Indexed Exts:    ts, js, json, md, rs, py, go, c, cpp, h, toml, yaml...",
      ].join("\n");
      if (ctx.hasUI && ctx.mode === "tui") ctx.ui.notify(message, "info");
      else console.log(message);
    },
  });
}

/** Register Scout shell search interceptor and maintenance commands. */
export function registerScout(pi: ExtensionAPI): void {
  registerSearchInterceptor(pi, { disposeOnShutdown: true });
  registerScoutCommands(pi);
}
