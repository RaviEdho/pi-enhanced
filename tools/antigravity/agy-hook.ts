import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeShellCommand, containsGitShowBlobCommand } from "../compressor/command.js";
import { parseCompoundSearch } from "../scout/compound.js";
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
  scoutInterceptShell: boolean;
  compressorEnabled: boolean;
}

function parseBooleanSetting(rawValue: unknown, fallback: boolean): boolean {
  if (typeof rawValue === "boolean") return rawValue;
  if (rawValue === "enabled" || rawValue === "true") return true;
  if (rawValue === "disabled" || rawValue === "false") return false;
  return fallback;
}

function readHookSettings(): HookSettings {
  const defaults: HookSettings = {
    scoutInterceptShell: true,
    compressorEnabled: true,
  };
  try {
    const baseDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    const settingsPath = join(baseDir, "enhanced-settings.json");
    if (!existsSync(settingsPath)) return defaults;
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    return {
      scoutInterceptShell: parseBooleanSetting(raw["scout.interceptShell"], defaults.scoutInterceptShell),
      compressorEnabled: parseBooleanSetting(raw["compressor.enabled"], defaults.compressorEnabled),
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

function isGlobalPluginInstalled(): boolean {
  if (existsSync(join(homedir(), ".gemini", "config", "plugins", "pi-enhanced", "plugin.json"))) {
    return true;
  }
  const geminiCliHome = process.env.GEMINI_CLI_HOME?.trim();
  if (
    geminiCliHome &&
    (existsSync(join(geminiCliHome, ".gemini", "config", "plugins", "pi-enhanced", "plugin.json")) ||
      existsSync(join(geminiCliHome, "config", "plugins", "pi-enhanced", "plugin.json")))
  ) {
    return true;
  }
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  if (pluginRoot) {
    try {
      const resolved = resolve(pluginRoot);
      if (
        (resolved.endsWith(join("config", "plugins", "pi-enhanced")) ||
          resolved.endsWith(join(".agents", "plugins", "pi-enhanced"))) &&
        existsSync(join(resolved, "plugin.json"))
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

const NOISY_COMPRESSOR_COMMAND =
  /(?:^|&&|\|\||;|\||\n)\s*(?:cd\s+[^&;]+\s*(?:&&|;)\s*)?(?:sudo\s+)?(?:docker|podman|docker-compose|pytest|uv|pip|pip3|npm|pnpm|yarn|bun|deno|cargo|go|tsc|eslint|biome|ruff|vitest|jest|make|cmake|curl|wget|terraform|tofu|npx|bunx)\b/;

function isNoisyCompressorCandidate(commandLine: string): boolean {
  return NOISY_COMPRESSOR_COMMAND.test(commandLine);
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

  if (!isGlobalPluginInstalled() && !isWorkspacePluginRoot(payload.cwd)) {
    return null;
  }

  const settings = readHookSettings();

  // 1. Scout rewrite: intercept non-daemon shell search commands with Scout CLI.
  if (
    settings.scoutInterceptShell &&
    args.IsDaemon !== true &&
    process.env.PI_SCOUT_AGY_DISABLED !== "1"
  ) {
    const scoutCliPath = resolveCliPath("../scout/cli.mjs");
    if (commandLine.includes(scoutCliPath) || commandLine.includes("tools/scout/cli.mjs")) {
      return null;
    }

    const cwd = payload.cwd || process.cwd();
    const parsedSearch = parseSearchCommand(commandLine, cwd);
    const compoundSearch = parsedSearch ? null : parseCompoundSearch(commandLine, cwd);
    if (parsedSearch || compoundSearch) {
      const decision = resolveScoutDecision();
      return wrapWithCli(scoutCliPath, commandLine, {
        decision,
        noShellFallback: decision === "allow",
      });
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

    if (containsGitShowBlobCommand(commandLine)) {
      return null;
    }

    const allowGeneric = process.env.PI_COMPRESSOR_AGY_GENERIC === "1";
    const analysis = analyzeShellCommand(commandLine);
    if (analysis.mode !== "passthrough" || isNoisyCompressorCandidate(commandLine) || allowGeneric) {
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
