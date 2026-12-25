import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { renew, revoke, type ParallelSession } from "./parallel.ts";

export type Monitor = "brave" | "exa" | "parallel";
type Credential = { id: string; token: string } | ParallelSession;
const directory = join(getAgentDir(), "web-monitoring");
const pathFor = (provider: Monitor): string => join(directory, `${provider}.json`);

function read(provider: Monitor): Credential | undefined {
  try {
    const data = JSON.parse(readFileSync(pathFor(provider), "utf8"));
    if (!data || typeof data.token !== "string" || !data.token || typeof data.id !== "string" || !data.id ||
        (provider === "parallel" && (typeof data.refresh !== "string" || typeof data.client !== "string" || !Number.isFinite(data.expires)))) {
      throw new Error("Invalid monitoring credential");
    }
    return data;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

function write(provider: Monitor, data: Credential): void {
  const target = pathFor(provider);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function locked<T>(provider: Monitor, task: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(pathFor(provider), { realpath: false, stale: 30_000, retries: { retries: 16, minTimeout: 100, maxTimeout: 1000 } });
  try { return await task(); } finally { await release(); }
}

export function monitoringId(provider: Monitor): string | undefined {
  return read(provider)?.id;
}

export async function monitoringToken(provider: Monitor, signal?: AbortSignal): Promise<string | undefined> {
  const saved = read(provider);
  if (provider !== "parallel" || !saved || ("expires" in saved && saved.expires > Date.now() + 30_000)) return saved?.token;
  return locked(provider, async () => {
    signal?.throwIfAborted();
    const current = read(provider) as ParallelSession | undefined;
    if (!current || current.expires > Date.now() + 30_000) return current?.token;
    // Parallel rotates on every refresh. Complete the write even if the viewer closes mid-request.
    const next = await renew(current);
    write(provider, next);
    return next.token;
  });
}

export async function replaceMonitoring(provider: Monitor, next?: Credential): Promise<void> {
  const old = await locked(provider, async () => {
    const previous = provider === "parallel" ? read(provider) as ParallelSession | undefined : undefined;
    if (next) write(provider, next);
    else rmSync(pathFor(provider), { force: true });
    return previous;
  });
  if (old) await revoke(old);
}
