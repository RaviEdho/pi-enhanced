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

const DEFAULTS: ScoutVisibilitySettings = {
  respectGitIgnore: true,
  includeHidden: false,
};
const FILE_CHECK_INTERVAL_MS = 250;

let cachedPath = "";
let cachedMtime = -1;
let lastCheckTime = -Infinity;
let cachedSettings: ScoutVisibilitySettings = { ...DEFAULTS };

function resolveSettingsPath(): string {
  const baseDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi/agent");
  return path.join(baseDir, "enhanced-settings.json");
}

function readCachedSettings(): ScoutVisibilitySettings {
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
  return readCachedSettings();
}
