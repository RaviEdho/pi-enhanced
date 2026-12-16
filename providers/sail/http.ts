import { MODELS_URL, REQUEST_TIMEOUT_MS } from "./constants.js";

export type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

export function redactSailSecret(text: string, apiKey?: string): string {
  let out = text;
  const trimmed = apiKey?.trim();
  if (trimmed) out = out.replaceAll(trimmed, "[redacted]");
  return out.replace(/\bsk_[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
}

export class SailHttpError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly errorType?: string;
  public readonly retryAfterSec?: number;
  public readonly billingUrl?: string;

  constructor(
    message: string,
    status: number,
    options?: {
      code?: string;
      errorType?: string;
      retryAfterSec?: number;
      billingUrl?: string;
    },
  ) {
    super(message);
    this.name = "SailHttpError";
    this.status = status;
    this.code = options?.code;
    this.errorType = options?.errorType;
    this.retryAfterSec = options?.retryAfterSec;
    this.billingUrl = options?.billingUrl;
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
  }
  return undefined;
}

function parseSailErrorPayload(
  rawText: string,
  status: number,
  apiKey?: string,
  retryAfterSec?: number,
): SailHttpError {
  let message = `Sail API request failed (HTTP ${status}).`;
  let code: string | undefined;
  let errorType: string | undefined;
  let billingUrl: string | undefined;

  try {
    const parsed = record(JSON.parse(rawText));
    const err = record(parsed?.error);
    if (err) {
      if (typeof err.message === "string" && err.message.trim()) {
        message = redactSailSecret(err.message.trim(), apiKey);
      }
      if (typeof err.code === "string" && err.code.trim()) {
        code = err.code.trim();
      } else if (typeof err.code === "number") {
        code = String(err.code);
      }
      if (typeof err.type === "string" && err.type.trim()) {
        errorType = err.type.trim();
      }
      if (typeof err.billing_url === "string" && err.billing_url.trim()) {
        billingUrl = err.billing_url.trim();
      }
    }
  } catch {
    if (status === 401) {
      message = "Sail API key is invalid or expired; run /login sail.";
    } else if (status === 402) {
      message = "Sail organization has insufficient credits.";
    } else if (status === 429) {
      message = "Sail rate limit exceeded; retry after the cooldown window.";
    } else if (status === 503) {
      message = "Sail model capacity is temporarily unavailable.";
    }
  }

  return new SailHttpError(message, status, { code, errorType, retryAfterSec, billingUrl });
}

export async function fetchSailJson(
  url: string,
  apiKey?: string,
  options?: {
    method?: "GET" | "POST";
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options?.headers ?? {}),
  };
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;
  if (options?.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(url, {
    method: options?.method ?? "GET",
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal,
    redirect: "error",
  });

  const text = await response.text();
  if (!response.ok) {
    throw parseSailErrorPayload(text, response.status, trimmedKey, parseRetryAfter(response.headers.get("retry-after")));
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new SailHttpError("Sail API returned invalid JSON.", response.status);
  }
}

export async function fetchSailText(url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, {
    headers: { Accept: "text/html, text/markdown, text/plain;q=0.9, */*;q=0.8" },
    signal: combined,
    redirect: "error",
  });
  if (!response.ok) {
    throw new SailHttpError(`Failed to fetch Sail docs (${response.status}).`, response.status);
  }
  return await response.text();
}

/** Validates an API key against GET /v1/models and returns the live model IDs. */
export async function probeSailKey(apiKey: string, signal?: AbortSignal): Promise<string[]> {
  const payload = record(await fetchSailJson(MODELS_URL, apiKey, { signal }));
  if (!Array.isArray(payload?.data)) {
    throw new SailHttpError("Sail /v1/models returned an invalid response.", 502);
  }
  const ids: string[] = [];
  for (const item of payload.data) {
    const id = record(item)?.id;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  }
  return [...new Set(ids)];
}
