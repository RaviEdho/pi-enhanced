import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNonhumanPrompt, buildRuntimeMechanicsGuidelines } from "../../ux/prompt/nonhuman.ts";
import { getAgyGeminiDir } from "./profiles.ts";

export type PluginScope = "global" | "workspace";

export interface PluginPaths {
  pluginSrc: string;
  hookEntry: string;
  globalTargetDir: string;
}

export interface PluginStatus {
  installed: boolean;
  synced: boolean;
  targetDir: string;
  hookEntry: string;
}

export interface AgyPluginFeatures {
  scoutInterceptShell?: boolean;
  compressorEnabled?: boolean;
  nonhumanEnabled?: boolean;
}

interface NormalizedPluginFeatures {
  scoutInterceptShell: boolean;
  compressorEnabled: boolean;
  nonhumanEnabled: boolean;
  needsPreToolUse: boolean;
  needsHooks: boolean;
}

function normalizeFeatures(features?: AgyPluginFeatures): NormalizedPluginFeatures {
  const scoutInterceptShell = features?.scoutInterceptShell ?? true;
  const compressorEnabled = features?.compressorEnabled ?? true;
  const nonhumanEnabled = features?.nonhumanEnabled ?? true;
  const needsPreToolUse = compressorEnabled || scoutInterceptShell;
  return {
    scoutInterceptShell,
    compressorEnabled,
    nonhumanEnabled,
    needsPreToolUse,
    needsHooks: true,
  };
}

function buildPluginAgentsRule(pluginSrc: string, features: NormalizedPluginFeatures): string | null {
  const sections: string[] = [];
  if (features.scoutInterceptShell) {
    const scoutRulePath = join(pluginSrc, "rules", "AGENTS.md");
    if (existsSync(scoutRulePath)) {
      const scoutRule = readFileSync(scoutRulePath, "utf8").trim();
      if (scoutRule) sections.push(scoutRule);
    }
  }
  if (features.compressorEnabled) {
    const compressorRules = buildRuntimeMechanicsGuidelines({
      scoutInterceptShell: false,
      compressorEnabled: true,
      surface: "agy",
    });
    if (compressorRules.length > 0) sections.push(compressorRules.join("\n"));
  }
  if (features.nonhumanEnabled) {
    sections.push(
      buildNonhumanPrompt({
        scoutInterceptShell: features.scoutInterceptShell,
        compressorEnabled: features.compressorEnabled,
        surface: "agy",
        includeRuntimeMechanics: false,
      }).trim()
    );
  }
  return sections.length > 0 ? `${sections.join("\n\n")}\n` : null;
}

function resolvePaths(): PluginPaths {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  return {
    pluginSrc: resolve(here, "plugin"),
    hookEntry: resolve(here, "agy-hook.mjs"),
    globalTargetDir: join(getAgyGeminiDir(), "config", "plugins", "pi-enhanced"),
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

  const installed = existsSync(manifestPath);
  if (!installed) {
    return {
      installed: false,
      synced: false,
      targetDir,
      hookEntry: paths.hookEntry,
    };
  }

  try {
    const manifestMatches =
      readFileSync(manifestPath, "utf8") === readFileSync(join(paths.pluginSrc, "plugin.json"), "utf8");
    const hooksMatches = normalized.needsHooks
      ? existsSync(hooksPath) && readFileSync(hooksPath, "utf8") === buildHooksConfig(paths.hookEntry, normalized)
      : !existsSync(hooksPath);
    const mcpRemoved = !existsSync(mcpPath);
    const expectedRule = buildPluginAgentsRule(paths.pluginSrc, normalized);
    const ruleMatches =
      expectedRule !== null
        ? existsSync(rulePath) && readFileSync(rulePath, "utf8") === expectedRule
        : !existsSync(rulePath);
    return {
      installed: true,
      synced: hooksMatches && mcpRemoved && ruleMatches && manifestMatches,
      targetDir,
      hookEntry: paths.hookEntry,
    };
  } catch {
    return {
      installed: true,
      synced: false,
      targetDir,
      hookEntry: paths.hookEntry,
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

  // Scout MCP is retired in favor of the warm Scout daemon + hook interception.
  rmSync(join(targetDir, "mcp_config.json"), { force: true });
  const expectedRule = buildPluginAgentsRule(paths.pluginSrc, normalized);
  const rulesDir = join(targetDir, "rules");
  if (expectedRule !== null) {
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, "AGENTS.md"), expectedRule, "utf8");
  } else {
    rmSync(rulesDir, { recursive: true, force: true });
  }

  for (const executable of [
    paths.hookEntry,
    resolve(dirname(paths.hookEntry), "../scout/cli.mjs"),
    resolve(dirname(paths.hookEntry), "../scout/daemon.mjs"),
    resolve(dirname(paths.hookEntry), "../compressor/cli.mjs"),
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
 * match the desired installed state and active Scout/Compressor settings.
 * Fast no-op when already in the desired state.
 */
export function syncGlobalAgyPlugin(enabled: boolean, features?: AgyPluginFeatures): void {
  if (enabled) {
    const status = getAgyPluginStatus("global", process.cwd(), features);
    if (!status.synced) {
      installAgyPlugin({ scope: "global", features });
    }
    return;
  }
  uninstallAgyPlugin({ scope: "global" });
}
