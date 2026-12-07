import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getFilterCommand } from "../compressor/command.js";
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

interface PreToolUseOutput {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
  overwrite?: Record<string, unknown>;
}

const DEFAULT_REWRITE_DECISION = "ask";

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveCompressorCliPath(): string {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  return resolve(here, "../compressor/cli.mjs");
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

  // 1. Scout gate: steer standalone shell search commands to Scout MCP tools.
  if (process.env.PI_SCOUT_AGY_DISABLED !== "1") {
    const parsedSearch = parseSearchCommand(commandLine);
    if (parsedSearch) {
      const suggested = parsedSearch.type === "grep" ? "grep" : "find";
      return {
        decision: "deny",
        reason:
          `Shell search command blocked by pi-enhanced Scout hook. ` +
          `Use the Scout MCP \`${suggested}\` tool instead (fast in-memory index, definition-first ranking, token-budgeted output).`,
      };
    }
  }

  // 2. Compressor rewrite: wrap supported non-daemon commands through cli.mjs.
  if (
    process.platform !== "win32" &&
    process.env.PI_COMPRESSOR_DISABLED !== "1" &&
    process.env.PI_FILTER_DISABLED !== "1" &&
    args.IsDaemon !== true
  ) {
    const cliPath = resolveCompressorCliPath();
    if (commandLine.includes(cliPath) || commandLine.includes("tools/compressor/cli.mjs")) {
      return null;
    }

    const allowGeneric = process.env.PI_COMPRESSOR_AGY_GENERIC === "1";
    const filterMatch = getFilterCommand(commandLine);
    if (filterMatch || allowGeneric) {
      const wrapped = `${shellSingleQuote(process.execPath)} ${shellSingleQuote(cliPath)} -- ${shellSingleQuote(commandLine)}`;
      return {
        decision: resolveDecision(),
        overwrite: {
          CommandLine: wrapped,
        },
      };
    }
  }

  return null;
}

export async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
    return;
  }

  const payload = JSON.parse(raw) as PreToolUseInput;
  const output = evaluatePreToolUse(payload) ?? { decision: resolveDecision() };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
