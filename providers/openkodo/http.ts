import { REQUEST_TIMEOUT_MS } from "./constants.js";

export class OpenKodoHttpError extends Error {
  readonly status: number;
  constructor(status: number, message?: string) {
    super(message ?? `OpenKodo request failed (HTTP ${status}).`);
    this.name = "OpenKodoHttpError";
    this.status = status;
  }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Fixed API URLs only. Never echo response bodies, which can reflect secrets. */
export async function fetchOpenKodoJson(url: string, key?: string, signal?: AbortSignal): Promise<unknown> {
  const combined = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  try {
    const response = await fetch(url, {
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        Accept: "application/json",
      },
      signal: combined, redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OpenKodoHttpError(response.status);
    }
    if (!response.body) throw new Error("Empty response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > 4 * 1024 * 1024) throw new Error("Response too large");
        chunks.push(next.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { await reader.cancel().catch(() => {}); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof OpenKodoHttpError) throw error;
    if (error instanceof Error && error.message === "Response too large") throw error;
    throw new Error(combined.aborted ? "OpenKodo request timed out." : "OpenKodo request failed or returned invalid data.");
  }
}

/** Send the key as both Bearer and x-api-key, matching OpenKodo's documented auth. */
export async function probeOpenKodoKey(key: string, signal?: AbortSignal): Promise<void> {
  const combined = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  const response = await fetch("https://api.openkodo.dev/api/plugin/usage", {
    headers: { Authorization: `Bearer ${key}`, "x-api-key": key, Accept: "application/json" },
    signal: combined, redirect: "error",
  });
  await response.body?.cancel().catch(() => {});
  if (response.status === 401 || response.status === 403) {
    throw new OpenKodoHttpError(response.status, "OpenKodo API key was rejected; check the key and try again.");
  }
  if (!response.ok) {
    throw new OpenKodoHttpError(response.status, `OpenKodo validation returned HTTP ${response.status}.`);
  }
}
