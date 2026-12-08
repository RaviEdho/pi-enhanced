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
  mcpInstalled: boolean;
  synced: boolean;
  targetDir: string;
  hookEntry: string;
  mcpEntry: string;
}

export interface AgyPluginFeatures {
  scoutEnabled?: boolean;
  scoutInterceptShell?: boolean;
  compressorEnabled?: boolean;
}

interface NormalizedPluginFeatures {
  scoutEnabled: boolean;
  scoutInterceptShell: boolean;
  compressorEnabled: boolean;
  needsPreToolUse: boolean;
  needsHooks: boolean;
}

function normalizeFeatures(features?: AgyPluginFeatures): NormalizedPluginFeatures {
  const scoutEnabled = features?.scoutEnabled ?? true;
  const scoutInterceptShell = features?.scoutInterceptShell ?? true;
  const compressorEnabled = features?.compressorEnabled ?? true;
  const needsPreToolUse = compressorEnabled || (scoutEnabled && scoutInterceptShell);
  return {
    scoutEnabled,
    scoutInterceptShell,
    compressorEnabled,
    needsPreToolUse,
    needsHooks: true,
  };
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

function buildHooksConfig(hookEntry: string, features?: NormalizedPluginFeatures): string {
  const hookCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookEntry)}`;
  const config: Record<string, unknown> = {};
  if (!features || features.needsPreToolUse) {
    config["pi-enhanced-run-command"] = {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: hookCommand,
              timeout: 10,
            },
          ],
        },
      ],
    };
  }
  config["pi-enhanced-search-web"] = {
    PostToolUse: [
      {
        matcher: "search_web",
        hooks: [
          {
            type: "command",
            command: hookCommand,
            timeout: 10,
          },
        ],
      },
    ],
    PostToolUseFailure: [
      {
        matcher: "search_web",
        hooks: [
          {
            type: "command",
            command: hookCommand,
            timeout: 10,
          },
        ],
      },
    ],
  };
  return `${JSON.stringify(config, null, 2)}\n`;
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

function hasScoutMcpEntry(mcpPath: string): boolean {
  if (!existsSync(mcpPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && typeof parsed.mcpServers === "object" && "pi-scout" in parsed.mcpServers);
  } catch {
    return false;
  }
}

export function getAgyPluginStatus(
  scope: PluginScope = "global",
  workspaceDir = process.cwd(),
  features?: AgyPluginFeatures
): PluginStatus {
  const paths = resolvePaths();
  const targetDir = resolvePluginTargetDir(scope, workspaceDir);
  const manifestPath = join(targetDir, "plugin.json");
  const hooksPath = join(targetDir, "hooks.json");
  const mcpPath = join(targetDir, "mcp_config.json");
  const rulePath = join(targetDir, "rules", "AGENTS.md");
  const normalized = normalizeFeatures(features);
  const mcpInstalled = hasScoutMcpEntry(mcpPath);

  const installed = existsSync(manifestPath);
  if (!installed) {
    return {
      installed: false,
      mcpInstalled,
      synced: false,
      targetDir,
      hookEntry: paths.hookEntry,
      mcpEntry: paths.mcpEntry,
    };
  }

  try {
    const manifestMatches =
      readFileSync(manifestPath, "utf8") === readFileSync(join(paths.pluginSrc, "plugin.json"), "utf8");
    const hooksMatches = normalized.needsHooks
      ? existsSync(hooksPath) && readFileSync(hooksPath, "utf8") === buildHooksConfig(paths.hookEntry, normalized)
      : !existsSync(hooksPath);
    const mcpMatches = normalized.scoutEnabled
      ? existsSync(mcpPath) && readFileSync(mcpPath, "utf8") === buildMcpConfig(paths.mcpEntry)
      : !existsSync(mcpPath);
    const ruleMatches = normalized.scoutEnabled
      ? existsSync(rulePath) &&
        readFileSync(rulePath, "utf8") === readFileSync(join(paths.pluginSrc, "rules", "AGENTS.md"), "utf8")
      : !existsSync(rulePath);
    return {
      installed: true,
      mcpInstalled,
      synced: hooksMatches && mcpMatches && ruleMatches && manifestMatches,
      targetDir,
      hookEntry: paths.hookEntry,
      mcpEntry: paths.mcpEntry,
    };
  } catch {
    return {
      installed: true,
      mcpInstalled,
      synced: false,
      targetDir,
      hookEntry: paths.hookEntry,
      mcpEntry: paths.mcpEntry,
    };
  }
}

export function installAgyPlugin(options: {
  scope: PluginScope;
  workspaceDir?: string;
  features?: AgyPluginFeatures;
}): string {
  const paths = resolvePaths();
  const targetDir = resolvePluginTargetDir(options.scope, options.workspaceDir);
  if (!existsSync(paths.pluginSrc)) {
    throw new Error(`Plugin template directory missing: ${paths.pluginSrc}`);
  }
  const normalized = normalizeFeatures(options.features);

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(paths.pluginSrc, targetDir, { recursive: true });

  const hooksPath = join(targetDir, "hooks.json");
  if (normalized.needsHooks) {
    writeFileSync(hooksPath, buildHooksConfig(paths.hookEntry, normalized), "utf8");
  } else {
    rmSync(hooksPath, { force: true });
  }

  const mcpPath = join(targetDir, "mcp_config.json");
  if (normalized.scoutEnabled) {
    writeFileSync(mcpPath, buildMcpConfig(paths.mcpEntry), "utf8");
  } else {
    rmSync(mcpPath, { force: true });
    rmSync(join(targetDir, "rules"), { recursive: true, force: true });
  }

  for (const executable of [
    paths.hookEntry,
    paths.mcpEntry,
    resolve(dirname(paths.mcpEntry), "cli.mjs"),
    resolve(dirname(paths.mcpEntry), "../compressor/cli.mjs"),
  ]) {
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
 * match `antigravity.syncPlugin` and the active Scout/Compressor settings.
 * Fast no-op when already in the desired state.
 */
export function syncGlobalAgyPlugin(enabled: boolean, features?: AgyPluginFeatures): void {
  const status = getAgyPluginStatus("global", process.cwd(), features);
  if (enabled) {
    if (!status.synced) {
      installAgyPlugin({ scope: "global", features });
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
