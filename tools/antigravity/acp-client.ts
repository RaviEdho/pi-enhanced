/**
 * Minimal JSON-RPC 2.0 client for the `agy acp` stdio transport.
 *
 * Deliberately small: request/response correlation plus notification and
 * server-request dispatch. No retries, no reconnection — a dead agent process
 * is an error the caller surfaces.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonRpcMessage } from "./types.js";

type NotificationHandler = (params: unknown) => void;
type RequestHandler = (params: unknown) => unknown;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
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
  private disposed = false;

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", () => {
      // Diagnostics only; never surface raw stderr (it can carry identity data).
    });
    child.on("exit", () => this.onExit());
    child.on("error", () => this.onExit());
  }

  static spawn(command = "agy", args: string[] = ["acp"]): AcpClient {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    return new AcpClient(child);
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

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("ACP client is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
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
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        });
        return;
      }
      Promise.resolve()
        .then(() => handler(message.params))
        .then((result) => this.write({ jsonrpc: "2.0", id: message.id, result }))
        .catch((error: unknown) =>
          this.write({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          })
        );
      return;
    }

    // Notification.
    if (message.method) {
      this.notifications.get(message.method)?.(message.params);
    }
  }

  private onExit(): void {
    this.disposed = true;
    this.failAll(new Error("Antigravity agent process exited"));
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error);
    this.pending.clear();
  }
}
