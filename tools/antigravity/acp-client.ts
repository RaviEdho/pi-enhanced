/**
 * Minimal JSON-RPC 2.0 client for the `agy acp` stdio transport.
 *
 * Deliberately small: request/response correlation plus notification and
 * server-request dispatch. No retries, no reconnection — a dead agent process
 * is an error the caller surfaces.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveAgyCommand } from "./detect.ts";
import type { JsonRpcMessage } from "./types.ts";

type NotificationHandler = (params: unknown) => void;
type RequestHandler = (params: unknown) => unknown;

export interface RequestOptions {
  /** Total wall-clock limit in ms (`0` or `<= 0` disables; numeric `timeoutMs` defaults to 30s). */
  timeoutMs?: number;
  /** Inactivity limit in ms (`0` / `undefined` disables). Resets on server notifications and pauses during server requests. */
  idleTimeoutMs?: number;
}

export interface AcpSpawnOptions {
  /** Working directory for the spawned `agy acp` process. */
  cwd?: string;
  /** Extra environment variables merged onto `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Temporary directory where `agy` hooks spool tool outputs missing from ACP updates. */
  toolOutputDir?: string;
  /** Cleanup callback invoked when the ACP client closes or exits. */
  onClose?: () => void;
}

/** Max delay accepted cleanly by Node `setTimeout` (signed 32-bit int). */
const MAX_TIMER_MS = 2_147_483_647;

function normalizeTimeoutMs(ms: number | undefined): number {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_TIMER_MS) : 0;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  clearTimers: () => void;
  resetIdle?: () => void;
  pauseIdle?: () => void;
}

export class JsonRpcError extends Error {
  constructor(readonly method: string, readonly code: number | undefined, message: string) {
    super(`${method} failed: ${message}`);
    this.name = "JsonRpcError";
  }
}

/** Integration-level failure with an optional underlying cause. */
export class AcpError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "AcpError";
    if (cause !== undefined) this.cause = cause;
  }
}

export class AcpClient {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notifications = new Map<string, NotificationHandler>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private activeServerRequests = 0;
  private disposed = false;
  readonly toolOutputDir?: string;
  private onClose?: () => void;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    options?: AcpSpawnOptions
  ) {
    this.toolOutputDir = options?.toolOutputDir;
    this.onClose = options?.onClose;
    child.stdin.on("error", () => {
      // Ignore EPIPE/broken-pipe when the agent exits before a write flushes.
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", () => {
      // Diagnostics only; never surface raw stderr (it can carry identity data).
    });
    child.on("exit", () => this.onExit());
    child.on("error", () => this.onExit());
  }

  static spawn(command: string = resolveAgyCommand(), args: string[] = ["acp"], options?: AcpSpawnOptions): AcpClient {
    const child = spawn(command, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : undefined,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new AcpClient(child, options);
  }

  /** Register a notification handler, replacing any previous one. */
  onNotification(method: string, handler: NotificationHandler | undefined): void {
    if (handler) this.notifications.set(method, handler);
    else this.notifications.delete(method);
  }

  /** Register a responder for a server-initiated request. */
  onRequest(method: string, handler: RequestHandler | undefined): void {
    if (handler) this.requestHandlers.set(method, handler);
    else this.requestHandlers.delete(method);
  }

  /** Send a JSON-RPC 2.0 notification (no response expected). */
  notify(method: string, params?: unknown): void {
    if (this.disposed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMsOrOptions: number | RequestOptions = 30_000
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("ACP client is closed"));
    const id = this.nextId++;
    const wallMs = normalizeTimeoutMs(
      typeof timeoutMsOrOptions === "number" ? timeoutMsOrOptions : timeoutMsOrOptions.timeoutMs
    );
    const idleMs = normalizeTimeoutMs(
      typeof timeoutMsOrOptions === "number" ? 0 : timeoutMsOrOptions.idleTimeoutMs
    );

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let wallTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = () => {
        if (wallTimer) {
          clearTimeout(wallTimer);
          wallTimer = undefined;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };

      const settleResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(value as T);
      };

      const settleReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(error);
      };

      const pauseIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };

      const resetIdle = () => {
        pauseIdle();
        if (settled || idleMs <= 0 || this.activeServerRequests > 0) return;
        idleTimer = setTimeout(() => {
          this.pending.delete(id);
          settleReject(new Error(`${method} timed out after ${idleMs}ms of inactivity`));
        }, idleMs);
      };

      if (wallMs > 0) {
        wallTimer = setTimeout(() => {
          this.pending.delete(id);
          settleReject(new Error(`${method} timed out after ${wallMs}ms`));
        }, wallMs);
      }

      this.pending.set(id, {
        method,
        resolve: settleResolve,
        reject: settleReject,
        clearTimers,
        resetIdle: idleMs > 0 ? resetIdle : undefined,
        pauseIdle: idleMs > 0 ? pauseIdle : undefined,
      });

      resetIdle();
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error("ACP client closed"));
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // ignore
    }
    this.runCleanup();
  }

  private write(message: JsonRpcMessage): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.failAll(new Error("Failed to write to the Antigravity agent process"));
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue; // Ignore malformed lines rather than killing the session.
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: JsonRpcMessage): void {
    // Response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      if (message.error) {
        pending.reject(
          new JsonRpcError(pending.method, message.error.code, message.error.message ?? "unknown error")
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Server-initiated request (expects a response).
    if (message.method && message.id !== undefined) {
      const handler = this.requestHandlers.get(message.method);
      if (!handler) {
        this.resetIdleTimers();
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        });
        return;
      }
      this.beginServerRequest();
      Promise.resolve()
        .then(() => handler(message.params))
        .then(
          (result) => this.write({ jsonrpc: "2.0", id: message.id, result }),
          (error: unknown) =>
            this.write({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            })
        )
        .finally(() => this.endServerRequest());
      return;
    }

    // Notification.
    if (message.method) {
      this.resetIdleTimers();
      this.notifications.get(message.method)?.(message.params);
    }
  }

  private onExit(): void {
    this.disposed = true;
    this.failAll(new Error("Antigravity agent process exited"));
    this.runCleanup();
  }

  private runCleanup(): void {
    const cleanup = this.onClose;
    this.onClose = undefined;
    if (!cleanup) return;
    try {
      cleanup();
    } catch {
      // ignore cleanup errors
    }
  }

  private beginServerRequest(): void {
    this.activeServerRequests += 1;
    if (this.activeServerRequests === 1) {
      for (const pending of this.pending.values()) pending.pauseIdle?.();
    }
  }

  private endServerRequest(): void {
    this.activeServerRequests = Math.max(0, this.activeServerRequests - 1);
    if (this.activeServerRequests === 0) {
      this.resetIdleTimers();
    }
  }

  private resetIdleTimers(): void {
    if (this.activeServerRequests > 0) return;
    for (const pending of this.pending.values()) pending.resetIdle?.();
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.clearTimers();
      pending.reject(error);
    }
    this.pending.clear();
  }
}
