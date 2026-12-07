import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type PluginScope = "global" | "workspace";

export interface PluginPaths {
  pluginSrc: string;
  hookEntry: string;
  mcpEntry: string;
  globalTargetDir: string;
}

export interface PluginStatus {
  installed: boolean;
  synced: boolean;
  targetDir: string;
  hookEntry: string;
  mcpEntry: string;
}

function resolvePaths(): PluginPaths {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  return {
    pluginSrc: resolve(here, "plugin"),
    hookEntry: resolve(here, "agy-hook.mjs"),
    mcpEntry: resolve(here, "../scout/mcp.mjs"),
    globalTargetDir: join(homedir(), ".gemini", "config", "plugins", "pi-enhanced"),
  };
}

export function resolvePluginTargetDir(scope: PluginScope, workspaceDir = process.cwd()): string {
  const paths = resolvePaths();
  return scope === "global"
    ? paths.globalTargetDir
    : join(resolve(workspaceDir), ".agents", "plugins", "pi-enhanced");
}

function buildHooksConfig(hookEntry: string): string {
  return `${JSON.stringify(
    {
      "pi-enhanced-run-command": {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [
              {
                type: "command",
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookEntry)}`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    },
    null,
    2
  )}\n`;
}

function buildMcpConfig(mcpEntry: string): string {
  return `${JSON.stringify(
    {
      mcpServers: {
        "pi-scout": {
          command: process.execPath,
          args: [mcpEntry],
        },
      },
    },
    null,
    2
  )}\n`;
}

export function getAgyPluginStatus(scope: PluginScope = "global", workspaceDir = process.cwd()): PluginStatus {
  const paths = resolvePaths();
  const targetDir = resolvePluginTargetDir(scope, workspaceDir);
  const manifestPath = join(targetDir, "plugin.json");
  const hooksPath = join(targetDir, "hooks.json");
  const mcpPath = join(targetDir, "mcp_config.json");
  const rulePath = join(targetDir, "rules", "AGENTS.md");

  const installed = existsSync(manifestPath) && existsSync(hooksPath) && existsSync(mcpPath);
  if (!installed) {
    return { installed: false, synced: false, targetDir, hookEntry: paths.hookEntry, mcpEntry: paths.mcpEntry };
  }

  try {
    const hooksMatches = readFileSync(hooksPath, "utf8") === buildHooksConfig(paths.hookEntry);
    const mcpMatches = readFileSync(mcpPath, "utf8") === buildMcpConfig(paths.mcpEntry);
    const ruleMatches =
      existsSync(rulePath) &&
      readFileSync(rulePath, "utf8") === readFileSync(join(paths.pluginSrc, "rules", "AGENTS.md"), "utf8");
    const manifestMatches =
      readFileSync(manifestPath, "utf8") === readFileSync(join(paths.pluginSrc, "plugin.json"), "utf8");
    return {
      installed: true,
      synced: hooksMatches && mcpMatches && ruleMatches && manifestMatches,
      targetDir,
      hookEntry: paths.hookEntry,
      mcpEntry: paths.mcpEntry,
    };
  } catch {
    return { installed: true, synced: false, targetDir, hookEntry: paths.hookEntry, mcpEntry: paths.mcpEntry };
  }
}

export function installAgyPlugin(options: { scope: PluginScope; workspaceDir?: string }): string {
  const paths = resolvePaths();
  const targetDir = resolvePluginTargetDir(options.scope, options.workspaceDir);
  if (!existsSync(paths.pluginSrc)) {
    throw new Error(`Plugin template directory missing: ${paths.pluginSrc}`);
  }

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(paths.pluginSrc, targetDir, { recursive: true });

  writeFileSync(join(targetDir, "hooks.json"), buildHooksConfig(paths.hookEntry), "utf8");
  writeFileSync(join(targetDir, "mcp_config.json"), buildMcpConfig(paths.mcpEntry), "utf8");

  for (const executable of [paths.hookEntry, paths.mcpEntry, resolve(dirname(paths.mcpEntry), "../compressor/cli.mjs")]) {
    if (existsSync(executable)) {
      chmodSync(executable, 0o755);
    }
  }
  return targetDir;
}

export function uninstallAgyPlugin(options: { scope: PluginScope; workspaceDir?: string }): { removed: boolean; targetDir: string } {
  const targetDir = resolvePluginTargetDir(options.scope, options.workspaceDir);
  if (!existsSync(targetDir)) {
    return { removed: false, targetDir };
  }
  rmSync(targetDir, { recursive: true, force: true });
  return { removed: true, targetDir };
}

/**
 * Sync the global `agy` plugin at `~/.gemini/config/plugins/pi-enhanced` to
 * match `antigravity.syncPlugin`. Fast no-op when already in the desired state.
 */
export function syncGlobalAgyPlugin(enabled: boolean): void {
  const status = getAgyPluginStatus("global");
  if (enabled) {
    if (!status.synced) {
      installAgyPlugin({ scope: "global" });
    }
    return;
  }
  if (status.installed) {
    uninstallAgyPlugin({ scope: "global" });
  }
}

export function getScoutMcpEntryPath(): string | undefined {
  const { mcpEntry } = resolvePaths();
  return existsSync(mcpEntry) ? mcpEntry : undefined;
}
