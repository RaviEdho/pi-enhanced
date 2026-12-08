import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getFilterCommand } from "../compressor/command.js";
import { resolveScoutSocketPath, spawnScoutDaemon } from "../scout/daemon-client.mjs";
import { parseSearchCommand } from "../scout/search-command.js";

interface PreToolUseInput {
  hookEventName?: string;
  cwd?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface PostToolUseInput {
  hookEventName?: string;
  conversationId?: string;
  result?: unknown;
  error?: unknown;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface PreToolUseOutput {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
  overwrite?: Record<string, unknown>;
}

const DEFAULT_REWRITE_DECISION = "ask";

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function cmdDoubleQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function resolveCliPath(relativePath: string): string {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  return resolve(here, relativePath);
}

function wrapWithCli(
  cliPath: string,
  commandLine: string,
  options: {
    decision?: PreToolUseOutput["decision"];
    noShellFallback?: boolean;
    platform?: string;
  } = {}
): PreToolUseOutput {
  const platform = options.platform ?? process.platform;
  const strictFlag = options.noShellFallback ? " --no-shell-fallback" : "";
  const wrapped =
    platform === "win32"
      ? `${cmdDoubleQuote(process.execPath)} ${cmdDoubleQuote(cliPath)}${strictFlag} --b64 ${Buffer.from(commandLine, "utf8").toString("base64")}`
      : `${shellSingleQuote(process.execPath)} ${shellSingleQuote(cliPath)}${strictFlag} -- ${shellSingleQuote(commandLine)}`;

  return {
    decision: options.decision ?? resolveDecision(),
    overwrite: {
      CommandLine: wrapped,
    },
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolveStdin, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function resolveDecision(): PreToolUseOutput["decision"] {
  const raw = process.env.PI_AGY_HOOK_DECISION;
  if (raw === "allow" || raw === "ask" || raw === "force_ask") {
    return raw;
  }
  return DEFAULT_REWRITE_DECISION;
}

function resolveScoutDecision(): PreToolUseOutput["decision"] {
  const raw = process.env.PI_AGY_SCOUT_DECISION;
  if (raw === "allow" || raw === "ask" || raw === "force_ask") {
    return raw;
  }
  return resolveDecision();
}

interface HookSettings {
  syncPlugin: boolean;
  scoutEnabled: boolean;
  scoutInterceptShell: boolean;
  compressorEnabled: boolean;
}

function readHookSettings(): HookSettings {
  const defaults: HookSettings = {
    syncPlugin: false,
    scoutEnabled: true,
    scoutInterceptShell: true,
    compressorEnabled: true,
  };
  try {
    const baseDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    const settingsPath = join(baseDir, "enhanced-settings.json");
    if (!existsSync(settingsPath)) return defaults;
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    return {
      syncPlugin: typeof raw["antigravity.syncPlugin"] === "boolean" ? raw["antigravity.syncPlugin"] : defaults.syncPlugin,
      scoutEnabled: typeof raw["scout.enabled"] === "boolean" ? raw["scout.enabled"] : defaults.scoutEnabled,
      scoutInterceptShell:
        typeof raw["scout.interceptShell"] === "boolean" ? raw["scout.interceptShell"] : defaults.scoutInterceptShell,
      compressorEnabled:
        typeof raw["compressor.enabled"] === "boolean" ? raw["compressor.enabled"] : defaults.compressorEnabled,
    };
  } catch {
    return defaults;
  }
}

function isWorkspacePluginRoot(cwd?: string): boolean {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  if (!pluginRoot || !cwd) return false;
  try {
    return resolve(pluginRoot) === resolve(cwd, ".agents", "plugins", "pi-enhanced");
  } catch {
    return false;
  }
}

function hasScoutMcpConfig(mcpPath: string): boolean {
  if (!existsSync(mcpPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && typeof parsed.mcpServers === "object" && "pi-scout" in parsed.mcpServers);
  } catch {
    return false;
  }
}

function hasInstalledScoutPlugin(cwd?: string): boolean {
  const globalMcp = join(homedir(), ".gemini", "config", "plugins", "pi-enhanced", "mcp_config.json");
  if (hasScoutMcpConfig(globalMcp)) return true;
  if (cwd) {
    const workspaceMcp = join(resolve(cwd), ".agents", "plugins", "pi-enhanced", "mcp_config.json");
    if (hasScoutMcpConfig(workspaceMcp)) return true;
  }
  return false;
}

function resolveScoutMcpTarget(
  tool: "find" | "grep",
  cwd?: string
): { serverName: string; schemaPath: string } | null {
  const mcpRoot = join(homedir(), ".gemini", "antigravity-cli", "mcp");
  const preferred = process.env.PI_SCOUT_MCP_SERVER?.trim();
  const candidates = preferred
    ? [preferred]
    : hasInstalledScoutPlugin(cwd)
      ? ["pi-enhanced_pi-scout", "pi-scout"]
      : ["pi-scout", "pi-enhanced_pi-scout"];

  for (const serverName of candidates) {
    const schemaPath = join(mcpRoot, serverName, `${tool}.json`);
    if (existsSync(schemaPath)) {
      return { serverName, schemaPath };
    }
  }
  return null;
}

export function evaluatePreToolUse(payload: PreToolUseInput): PreToolUseOutput | null {
  const toolName = payload.toolCall?.name;
  if (toolName !== "run_command") {
    return null;
  }

  const args = payload.toolCall?.args;
  if (!args || typeof args !== "object") {
    return null;
  }

  const commandLine = typeof args.CommandLine === "string" ? args.CommandLine.trim() : "";
  if (!commandLine) {
    return null;
  }

  const settings = readHookSettings();
  if (!settings.syncPlugin && !isWorkspacePluginRoot(payload.cwd)) {
    return null;
  }

  // 1. Scout rewrite/gate: intercept standalone shell search commands with Scout CLI
  // (or steer to Scout MCP on platforms where POSIX shell quoting is unavailable).
  if (
    settings.scoutEnabled &&
    settings.scoutInterceptShell &&
    process.env.PI_SCOUT_AGY_DISABLED !== "1"
  ) {
    const scoutCliPath = resolveCliPath("../scout/cli.mjs");
    if (commandLine.includes(scoutCliPath) || commandLine.includes("tools/scout/cli.mjs")) {
      return null;
    }

    const parsedSearch = parseSearchCommand(commandLine);
    if (parsedSearch) {
      if (args.IsDaemon !== true) {
        const decision = resolveScoutDecision();
        return wrapWithCli(scoutCliPath, commandLine, {
          decision,
          noShellFallback: decision === "allow",
        });
      }

      const suggested = parsedSearch.type === "grep" ? "grep" : "find";
      const mcpTarget = resolveScoutMcpTarget(suggested, payload.cwd);
      if (mcpTarget) {
        return {
          decision: "deny",
          reason:
            `Shell search command blocked by pi-enhanced Scout hook. ` +
            `Use \`call_mcp_tool\` with ServerName \`${mcpTarget.serverName}\` and ToolName \`${suggested}\` instead ` +
            `(read its schema at \`${mcpTarget.schemaPath}\` first if not yet loaded, and pass \`cwd\` when searching outside the workspace root).`,
        };
      }
    }
  }

  // 2. Compressor rewrite: wrap supported non-daemon commands through cli.mjs.
  if (
    settings.compressorEnabled &&
    process.platform !== "win32" &&
    process.env.PI_COMPRESSOR_DISABLED !== "1" &&
    process.env.PI_FILTER_DISABLED !== "1" &&
    args.IsDaemon !== true
  ) {
    const cliPath = resolveCliPath("../compressor/cli.mjs");
    if (commandLine.includes(cliPath) || commandLine.includes("tools/compressor/cli.mjs")) {
      return null;
    }

    const allowGeneric = process.env.PI_COMPRESSOR_AGY_GENERIC === "1";
    const filterMatch = getFilterCommand(commandLine);
    if (filterMatch || allowGeneric) {
      return wrapWithCli(cliPath, commandLine);
    }
  }

  return null;
}

export function handlePostToolUse(payload: PostToolUseInput): boolean {
  const outputDir = process.env.PI_AGY_TOOL_OUTPUT_DIR?.trim();
  const toolCallId = payload.toolCall?.id?.trim();
  if (!outputDir || !toolCallId) {
    return false;
  }

  const result = typeof payload.result === "string" ? payload.result : "";
  const error = typeof payload.error === "string" ? payload.error : "";
  const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const targetPath = join(outputDir, `${safeId}.json`);
  const tmpPath = join(outputDir, `.${safeId}.${process.pid}.tmp`);

  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      tmpPath,
      JSON.stringify({
        id: toolCallId,
        name: payload.toolCall?.name,
        result,
        error,
      }),
      "utf8"
    );
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    return false;
  }
}

export function processHookPayload(payload: PreToolUseInput & PostToolUseInput): Record<string, unknown> {
  if (payload.hookEventName === "PostToolUse" || payload.hookEventName === "PostToolUseFailure") {
    handlePostToolUse(payload);
    return {};
  }

  const evaluated = evaluatePreToolUse(payload);
  const rewrittenCmd = typeof evaluated?.overwrite?.CommandLine === "string" ? evaluated.overwrite.CommandLine : "";
  if (
    rewrittenCmd &&
    process.env.PI_SCOUT_NO_DAEMON !== "1" &&
    (rewrittenCmd.includes(resolveCliPath("../scout/cli.mjs")) || rewrittenCmd.includes("tools/scout/cli.mjs")) &&
    (process.platform === "win32" || !existsSync(resolveScoutSocketPath()))
  ) {
    spawnScoutDaemon({ cwd: payload.cwd || process.cwd() });
  }

  return (evaluated ?? { decision: resolveDecision() }) as unknown as Record<string, unknown>;
}

export async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
    return;
  }

  const payload = JSON.parse(raw) as PreToolUseInput & PostToolUseInput;
  process.stdout.write(`${JSON.stringify(processHookPayload(payload))}\n`);
}
