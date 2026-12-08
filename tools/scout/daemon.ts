import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { queryScoutDaemon, resolveScoutSocketPath, type ScoutDaemonRequest, type ScoutDaemonResponse } from "./daemon-client.mjs";
import { disposeScoutIndex, executeParsedSearch, loadFileIndexer } from "./engine.js";
import { resolveTargetPath } from "./external.js";
import { FrecencyTracker } from "./frecency.js";
import { parseSearchCommand } from "./search-command.js";
import { isScoutMcpConfigured } from "./visibility.js";

const DEFAULT_IDLE_MS = 15 * 60 * 1000;

function isDirectory(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function parseInitialCwd(argv: readonly string[]): string | undefined {
  const idx = argv.indexOf("--cwd");
  const candidate = idx >= 0 ? argv[idx + 1]?.trim() : undefined;
  return isDirectory(candidate) ? candidate : undefined;
}

function resolveIdleTimeoutMs(): number {
  const raw = process.env.PI_SCOUT_DAEMON_IDLE_MS?.trim();
  if (!raw) return DEFAULT_IDLE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 100) return DEFAULT_IDLE_MS;
  return Math.floor(parsed);
}

function formatCursorNoticeForShell(output: string, command: string, warm: boolean): string {
  if (!warm) {
    return output
      .replace(/\s*\.\s*use cursor="[^"]+" for next page/g, "")
      .replace(/\n*\[use cursor="[^"]+" for next page\]\s*$/g, "")
      .trimEnd();
  }
  const baseCommand = command.replace(/^(?:SCOUT_CURSOR=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "");
  return output.replace(/use cursor="([^"]+)" for next page/g, (_m, cursor: string) => {
    return `next page: SCOUT_CURSOR=${cursor} ${baseCommand}`;
  });
}

export function formatScoutCliOutput(
  command: string,
  searchType: "find" | "grep",
  rawOutput: string,
  warm = false,
  countTotalOnly = false,
  mcpAvailable = true
): string {
  if (countTotalOnly) {
    return rawOutput.trim();
  }
  const body = formatCursorNoticeForShell(rawOutput, command, warm);
  const details: string[] = [];
  if (warm) details.push("warm");
  if (mcpAvailable) {
    details.push(`tip: use Scout MCP \`${searchType}\` for ${warm ? "pagination" : "warm in-memory index & pagination"}`);
  }
  const suffix = details.length > 0 ? ` (${details.join("; ")})` : "";
  const header = `[pi-scout] Intercepted \`${command}\`${suffix}`;
  return `${header}\n${body}`;
}

function removeSocketFile(socketPath: string): void {
  if (process.platform === "win32") return;
  try {
    if (existsSync(socketPath)) unlinkSync(socketPath);
  } catch {
    // Ignore cleanup races.
  }
}

async function handleDaemonRequest(req: ScoutDaemonRequest): Promise<{
  response: ScoutDaemonResponse;
  shouldShutdown?: boolean;
}> {
  if (req.type === "ping") {
    return { response: { ok: true, pid: process.pid } };
  }

  if (req.type === "warm") {
    if (isDirectory(req.cwd)) {
      void loadFileIndexer()
        .then(({ FileIndexer }) => FileIndexer.getInstance(req.cwd).scan())
        .catch(() => {});
    }
    return { response: { ok: true } };
  }

  if (req.type === "shutdown") {
    return { response: { ok: true }, shouldShutdown: true };
  }

  if (req.type === "exec") {
    if (process.env.PI_SCOUT_AGY_DISABLED === "1" || !req.command?.trim()) {
      return { response: { ok: false, fallback: true } };
    }
    const parsed = parseSearchCommand(req.command);
    if (!parsed) {
      return { response: { ok: false, fallback: true } };
    }
    const cwd = isDirectory(req.cwd) ? req.cwd : process.cwd();
    if (parsed.cwd && !existsSync(resolveTargetPath(parsed.cwd, cwd))) {
      return { response: { ok: false, fallback: true } };
    }
    try {
      const res = await executeParsedSearch(parsed, cwd);
      const mcpAvailable = isScoutMcpConfigured(cwd);
      return {
        response: {
          ok: true,
          output: formatScoutCliOutput(req.command, parsed.type, res.output, true, parsed.countTotalOnly, mcpAvailable),
        },
      };
    } catch {
      return { response: { ok: false, fallback: true } };
    }
  }

  return { response: { ok: false, fallback: true } };
}

export async function runScoutDaemon(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const socketPath = resolveScoutSocketPath();
  const initialCwd = parseInitialCwd(argv);
  const idleMs = resolveIdleTimeoutMs();

  // If another daemon already owns the socket, exit quietly.
  const existing = await queryScoutDaemon({ type: "ping" }, { socketPath, timeoutMs: 250 });
  if (existing?.ok) {
    return;
  }

  if (process.platform !== "win32") {
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    removeSocketFile(socketPath);
  }

  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let server: net.Server | undefined;

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    try {
      FrecencyTracker.saveIfInitialized();
      disposeScoutIndex();
    } catch {
      // Ignore shutdown cleanup errors.
    }
    removeSocketFile(socketPath);
    if (server) {
      server.close(() => process.exit(exitCode));
      setTimeout(() => process.exit(exitCode), 200).unref();
    } else {
      process.exit(exitCode);
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown(0), idleMs);
  };

  server = net.createServer((socket) => {
    resetIdleTimer();
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) {
          void (async () => {
            try {
              const req = JSON.parse(line) as ScoutDaemonRequest;
              const { response, shouldShutdown } = await handleDaemonRequest(req);
              resetIdleTimer();
              socket.write(`${JSON.stringify(response)}\n`, () => {
                if (shouldShutdown) shutdown(0);
              });
            } catch {
              socket.write(`${JSON.stringify({ ok: false, fallback: true })}\n`);
            }
          })();
        }
        newlineIdx = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => {});
  });

  const listenWithRetry = async () => {
    const attemptListen = () =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server?.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server?.off("error", onError);
          resolve();
        };
        server!.once("error", onError);
        server!.once("listening", onListening);
        server!.listen(socketPath);
      });

    try {
      await attemptListen();
    } catch (err: any) {
      if (err?.code === "EADDRINUSE") {
        const alive = await queryScoutDaemon({ type: "ping" }, { socketPath, timeoutMs: 250 });
        if (alive?.ok) {
          process.exit(0);
          return;
        }
        removeSocketFile(socketPath);
        await attemptListen();
      } else {
        throw err;
      }
    }
  };

  await listenWithRetry();

  if (process.platform !== "win32") {
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Ignore chmod failure on platforms/filesystems that reject it.
    }
  }

  resetIdleTimer();
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));

  if (initialCwd) {
    void loadFileIndexer()
      .then(({ FileIndexer }) => FileIndexer.getInstance(initialCwd).scan())
      .catch(() => {});
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  await runScoutDaemon(argv);
}
