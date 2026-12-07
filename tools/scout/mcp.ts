import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { MAX_DIRECTORY_DEPTH, disposeScoutIndex, executeFind, executeGrep, type FindParams, type GrepParams } from "./engine.js";
import { readScoutMcpGateSettings } from "./visibility.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "find",
    description:
      "Fuzzy path finder for files or directories (in-memory index, git-aware, respects .gitignore). Use patterns for OR matching or type: 'directory' to list folders without scanning files.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "One fuzzy path query; use patterns for alternatives. Supports !exclude, *.ext, and file-only git:modified.",
        },
        patterns: {
          type: "array",
          items: { type: "string" },
          description: "Fuzzy path queries matched with OR logic in one pass.",
        },
        path: {
          type: "string",
          description: "Directory or subpath to search (supports ~).",
        },
        type: {
          type: "string",
          enum: ["file", "directory"],
          description: "Return files (default) or directories.",
        },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: MAX_DIRECTORY_DEPTH,
          description: "Directory mode only: max depth below path (default: 1).",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default: 30).",
        },
        cursor: {
          type: "string",
          description: "Pagination cursor for fetching the next page of the same search.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace root directory (defaults to current working directory).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "grep",
    description:
      "Fast in-memory content search (replaces rg, ripgrep, ag, grep). Supports single pattern or multiple patterns with OR logic ('patterns: [...]'). Definition-first prioritization, smart case, typo fallback, and compressed match lines.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Search pattern (literal text or regex). For multiple terms, use 'patterns'.",
        },
        patterns: {
          type: "array",
          items: { type: "string" },
          description: "Array of patterns to search simultaneously with OR logic in one pass.",
        },
        path: {
          type: "string",
          description: "Directory or file path constraint (e.g. 'src/', '!test/').",
        },
        glob: {
          type: "string",
          description: "Filter files by glob pattern, e.g. '*.ts'.",
        },
        ignoreCase: {
          type: "boolean",
          description: "Case-insensitive search (default: smart case).",
        },
        literal: {
          type: "boolean",
          description: "Treat pattern as literal string instead of regex (default: false).",
        },
        context: {
          type: "number",
          description: "Number of context lines before and after match (default: 0).",
        },
        limit: {
          type: "number",
          description: "Maximum number of matches to return (default: 35).",
        },
        cursor: {
          type: "string",
          description: "Pagination cursor for fetching the next page.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace root directory (defaults to current working directory).",
        },
      },
      additionalProperties: false,
    },
  },
];

function sendMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null, result: unknown): void {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function isDirectory(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isGlobalAntigravityPlugin(): boolean {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  if (!pluginRoot) return false;
  try {
    return resolve(pluginRoot) === resolve(join(homedir(), ".gemini", "config", "plugins", "pi-enhanced"));
  } catch {
    return false;
  }
}

function getMcpDisabledReason(): string | undefined {
  const { scoutEnabled, antigravitySyncPlugin } = readScoutMcpGateSettings();
  if (isGlobalAntigravityPlugin() && !antigravitySyncPlugin) {
    return "Antigravity plugin sync is disabled ('antigravity.syncPlugin': false). Use shell search commands instead.";
  }
  if (!scoutEnabled) {
    return "Scout search tools are currently disabled ('scout.enabled': false). Use shell search commands instead.";
  }
  return undefined;
}

function isPluginRoot(candidate: string): boolean {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  if (!pluginRoot) return false;
  try {
    return resolve(candidate) === resolve(pluginRoot);
  } catch {
    return false;
  }
}

function resolveDefaultCwd(argv: readonly string[]): { cwd: string; explicit: boolean } {
  const cwdFlag = argv.indexOf("--cwd");
  const flagValue = cwdFlag >= 0 ? argv[cwdFlag + 1]?.trim() : undefined;
  if (isDirectory(flagValue)) {
    return { cwd: resolve(flagValue), explicit: true };
  }

  const envCwd = process.env.PI_SCOUT_CWD?.trim();
  if (isDirectory(envCwd)) {
    return { cwd: resolve(envCwd), explicit: true };
  }

  // When launched from an Antigravity plugin, process.cwd() is PLUGIN_ROOT
  // while PWD still holds the caller's workspace directory.
  const processCwd = process.cwd();
  if (isPluginRoot(processCwd)) {
    const callerPwd = process.env.PWD?.trim();
    if (isDirectory(callerPwd) && !isPluginRoot(callerPwd)) {
      return { cwd: resolve(callerPwd), explicit: false };
    }
  }

  return { cwd: processCwd, explicit: false };
}

export async function runMcpServer(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const resolved = resolveDefaultCwd(argv);
  let defaultCwd = resolved.cwd;
  const hasExplicitCwd = resolved.explicit;

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
      return;
    }

    if (req.method === "initialize") {
      const requestedVersion = typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : "2024-11-05";
      const rootUri = typeof req.params?.rootUri === "string" ? req.params.rootUri : undefined;
      if (!hasExplicitCwd && rootUri?.startsWith("file://")) {
        try {
          const decoded = decodeURIComponent(rootUri.slice(7));
          if (isDirectory(decoded) && !isPluginRoot(decoded)) {
            defaultCwd = resolve(decoded);
          }
        } catch {
          // Keep existing defaultCwd
        }
      }
      if (hasId) {
        sendResult(id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "pi-scout", version: "0.1.0" },
        });
      }
      return;
    }

    if (req.method === "ping") {
      if (hasId) sendResult(id, {});
      return;
    }

    if (req.method === "tools/list") {
      if (hasId) sendResult(id, { tools: MCP_TOOLS });
      return;
    }

    if (req.method === "tools/call") {
      if (!hasId) return;
      const disabledReason = getMcpDisabledReason();
      if (disabledReason) {
        sendResult(id, {
          content: [{ type: "text", text: disabledReason }],
          isError: true,
        });
        return;
      }
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const rawArgs = (req.params?.arguments && typeof req.params.arguments === "object"
        ? req.params.arguments
        : {}) as Record<string, unknown>;
      const cwd = typeof rawArgs.cwd === "string" && rawArgs.cwd.trim() ? rawArgs.cwd.trim() : defaultCwd;

      try {
        if (toolName === "find" || toolName === "scout_find") {
          const { cwd: _ignored, ...rest } = rawArgs;
          const res = await executeFind(rest as FindParams, cwd);
          sendResult(id, {
            content: [{ type: "text", text: res.output }],
            isError: false,
          });
          return;
        }

        if (toolName === "grep" || toolName === "scout_grep") {
          const { cwd: _ignored, ...rest } = rawArgs;
          const res = await executeGrep(rest as GrepParams, cwd);
          sendResult(id, {
            content: [{ type: "text", text: res.output }],
            isError: false,
          });
          return;
        }

        sendResult(id, {
          content: [{ type: "text", text: `Unknown Scout MCP tool: ${toolName}` }],
          isError: true,
        });
      } catch (err) {
        sendResult(id, {
          content: [{ type: "text", text: `Scout error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        });
      }
      return;
    }

    if (hasId) {
      sendError(id, -32601, `Method not found: ${req.method}`);
    }
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    void handleRequest(parsed);
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      disposeScoutIndex();
      resolve();
    });
  });
}
