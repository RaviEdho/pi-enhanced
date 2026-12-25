import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";

export interface ParallelSession {
  id: string;
  token: string;
  client: string;
  refresh: string;
  expires: number;
}

const base = "https://platform.parallel.ai/getServiceKeys";
const scope = "balance:read usage:read";

async function post(path: string, fields: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(12_000);
  const register = path === "register";
  return fetch(`${base}/${path}`, {
    method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: "application/json", "Content-Type": register ? "application/json" : "application/x-www-form-urlencoded" },
    body: register ? JSON.stringify(fields) : new URLSearchParams(fields),
  });
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  const value = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OAuth response");
  return value as Record<string, unknown>;
}

function secret(value: unknown): string {
  if (typeof value !== "string" || !/^[!-~]{1,16384}$/.test(value)) throw new Error("Invalid OAuth response");
  return value;
}

function session(data: Record<string, unknown>, client: string, id: string): ParallelSession {
  if (typeof data.expires_in !== "number" || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
      (data.scope !== undefined && (typeof data.scope !== "string" || data.scope.trim().split(/\s+/).sort().join(" ") !== scope))) {
    throw new Error("Invalid account grant");
  }
  return { id, client, token: secret(data.access_token), refresh: secret(data.refresh_token), expires: Date.now() + data.expires_in * 1000 };
}

export async function authorize(signal: AbortSignal, show: (code: string) => void): Promise<ParallelSession> {
  const registration = await post("register", { client_name: "Pi Enhanced usage monitoring" }, signal);
  if (!registration.ok) throw new Error("Registration failed");
  const client = secret((await payload(registration)).client_id);
  const response = await post("device/code", { client_id: client, resource: "https://api.parallel.ai/account/service", scope }, signal);
  if (!response.ok) throw new Error("Device authorization failed");
  const device = await payload(response);
  const code = secret(device.user_code);
  const deviceCode = secret(device.device_code);
  if (device.verification_uri !== `${base}/device` || !/^[A-Za-z0-9-]{4,32}$/.test(code) || typeof device.expires_in !== "number" || !Number.isFinite(device.expires_in)) {
    throw new Error("Invalid device grant");
  }
  show(code);
  const deadline = Date.now() + Math.min(900, device.expires_in) * 1000;
  let interval = Math.max(2, typeof device.interval === "number" && Number.isFinite(device.interval) ? device.interval : 5);
  while (Date.now() + interval * 1000 < deadline) {
    await sleep(interval * 1000, undefined, { signal });
    const poll = await post("token", { client_id: client, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode }, signal);
    const data = await payload(poll);
    if (poll.ok) return session(data, client, randomUUID());
    if (data.error === "slow_down") interval += 5;
    else if (data.error !== "authorization_pending") break;
  }
  throw new Error("Authorization expired or declined");
}

export async function renew(saved: ParallelSession): Promise<ParallelSession> {
  const result = await post("token", { grant_type: "refresh_token", client_id: saved.client, refresh_token: saved.refresh });
  if (!result.ok) throw new Error("Parallel authorization expired");
  return session(await payload(result), saved.client, saved.id);
}

export async function revoke(saved: ParallelSession): Promise<void> {
  const result = await post("token/revoke", { token: saved.refresh });
  if (!result.ok) throw new Error("Revocation failed");
}
