import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git", "node_modules", "dist", "build", "target", ".next", ".turbo",
  ".cache", ".venv", "venv", "__pycache__", "coverage",
]);

export function isHiddenDirectory(name: string): boolean {
  return name.startsWith(".") && name !== ".github";
}

export interface ScoutVisibilitySettings {
  respectGitIgnore: boolean;
  includeHidden: boolean;
}

export interface ScoutMcpGateSettings {
  scoutEnabled: boolean;
  antigravitySyncPlugin: boolean;
}

interface CachedEnhancedScoutSettings extends ScoutVisibilitySettings, ScoutMcpGateSettings {}

const DEFAULTS: CachedEnhancedScoutSettings = {
  respectGitIgnore: true,
  includeHidden: false,
  scoutEnabled: true,
  antigravitySyncPlugin: false,
};
const FILE_CHECK_INTERVAL_MS = 250;

let cachedPath = "";
let cachedMtime = -1;
let lastCheckTime = -Infinity;
let cachedSettings: CachedEnhancedScoutSettings = { ...DEFAULTS };

function resolveSettingsPath(): string {
  const baseDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi/agent");
  return path.join(baseDir, "enhanced-settings.json");
}

function readCachedSettings(): CachedEnhancedScoutSettings {
  const filePath = resolveSettingsPath();
  const now = performance.now();
  if (filePath === cachedPath && now - lastCheckTime < FILE_CHECK_INTERVAL_MS) {
    return cachedSettings;
  }
  cachedPath = filePath;
  lastCheckTime = now;

  try {
    if (!existsSync(filePath)) {
      cachedMtime = -1;
      cachedSettings = { ...DEFAULTS };
      return cachedSettings;
    }
    const mtime = statSync(filePath).mtimeMs;
    if (mtime === cachedMtime) {
      return cachedSettings;
    }
    cachedMtime = mtime;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    cachedSettings = {
      respectGitIgnore: typeof raw["scout.respectGitIgnore"] === "boolean" ? raw["scout.respectGitIgnore"] : DEFAULTS.respectGitIgnore,
      includeHidden: typeof raw["scout.includeHidden"] === "boolean" ? raw["scout.includeHidden"] : DEFAULTS.includeHidden,
      scoutEnabled: typeof raw["scout.enabled"] === "boolean" ? raw["scout.enabled"] : DEFAULTS.scoutEnabled,
      antigravitySyncPlugin:
        typeof raw["antigravity.syncPlugin"] === "boolean"
          ? raw["antigravity.syncPlugin"]
          : DEFAULTS.antigravitySyncPlugin,
    };
  } catch {
    cachedSettings = { ...DEFAULTS };
  }
  return cachedSettings;
}

/**
 * Read `scout.respectGitIgnore` and `scout.includeHidden` without importing Pi UI
 * or settings-schema modules, so standalone Node.js processes can run Scout directly.
 */
export function readScoutVisibilitySettings(): ScoutVisibilitySettings {
  const { respectGitIgnore, includeHidden } = readCachedSettings();
  return { respectGitIgnore, includeHidden };
}

/**
 * Read `scout.enabled` and `antigravity.syncPlugin` for the standalone Scout MCP server.
 */
export function readScoutMcpGateSettings(): ScoutMcpGateSettings {
  const { scoutEnabled, antigravitySyncPlugin } = readCachedSettings();
  return { scoutEnabled, antigravitySyncPlugin };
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

/**
 * Check whether an Antigravity `pi-scout` MCP configuration is currently active
 * so CLI/daemon steering messages only reference Scout MCP when it is available.
 */
export function isScoutMcpConfigured(cwd?: string): boolean {
  if (process.env.PI_SCOUT_DISABLE_MCP_HINT === "1") return false;
  const globalMcp = path.join(os.homedir(), ".gemini", "config", "plugins", "pi-enhanced", "mcp_config.json");
  if (hasScoutMcpEntry(globalMcp)) return true;
  if (cwd) {
    const workspaceMcp = path.join(path.resolve(cwd), ".agents", "plugins", "pi-enhanced", "mcp_config.json");
    if (hasScoutMcpEntry(workspaceMcp)) return true;
  }
  const preferred = process.env.PI_SCOUT_MCP_SERVER?.trim();
  if (preferred) {
    const schemaPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "mcp", preferred, "find.json");
    if (existsSync(schemaPath)) return true;
  }
  const standaloneSchema = path.join(os.homedir(), ".gemini", "antigravity-cli", "mcp", "pi-scout", "find.json");
  return existsSync(standaloneSchema);
}
