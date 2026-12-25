import { ModelRuntime, getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function warnCleanup(label: string, path: string): void {
  // Never log credential values or parser errors containing file contents.
  console.warn(`[pi-enhanced] Could not remove retired ${label} data from ${path}; will retry on next load.`);
}

function readRaw(path: string): string {
  // Match Pi's auth storage, which accepts a leading UTF-8 BOM.
  return readFileSync(path, "utf-8").replace(/^\uFEFF/, "");
}

function updateJson(
  label: string,
  path: string,
  providerIds: readonly string[],
  update: (data: Record<string, unknown>) => void
): void {
  if (!existsSync(path)) return;
  try {
    const raw = readRaw(path);
    if (!providerIds.some((id) => raw.includes(id))) return;
    const data = JSON.parse(raw);
    if (!isRecord(data)) return;
    const before = JSON.stringify(data);
    update(data);
    if (JSON.stringify(data) !== before) {
      const temporaryPath = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporaryPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
        renameSync(temporaryPath, path);
      } finally {
        rmSync(temporaryPath, { force: true });
      }
    }
  } catch {
    // A malformed or unreadable file must never erase other providers' data.
    warnCleanup(label, path);
  }
}

interface RetiredProviderSpec {
  providerId: string;
  label: string;
  cachePaths: string[];
}

const RETIRED_HYPER_SPEC: RetiredProviderSpec = {
  providerId: "hyper",
  label: "Hyper",
  cachePaths: ["hyper-models-cache.json"],
};

const RETIRED_INFERHUB_SPEC: RetiredProviderSpec = {
  providerId: "inferhub",
  label: "InferHub",
  cachePaths: ["inferhub"],
};

async function removeRetiredProvidersData(
  specs: readonly RetiredProviderSpec[],
  accountDir = join(homedir(), ".pi/agent"),
  agentDir = getAgentDir()
): Promise<void> {
  if (specs.length === 0) return;
  const labels = specs.map((spec) => spec.label).join("/");
  const specIds = specs.map((spec) => spec.providerId);
  const providerIds = new Set(specIds);
  const prefixes = specs.map((spec) => `${spec.providerId}:`);

  // AccountStore historically used the default home directory even when Pi's
  // own credential directory was overridden. Clean both without creating files.
  for (const path of new Set([join(accountDir, "auth.json"), join(agentDir, "auth.json")])) {
    if (!existsSync(path)) continue;
    try {
      const raw = readRaw(path);
      if (!specIds.some((id) => raw.includes(id))) continue;
      const auth = JSON.parse(raw);
      if (!isRecord(auth)) continue;
      const presentIds = specIds.filter((id) => Object.hasOwn(auth, id));
      if (presentIds.length === 0) continue;
      // Use Pi's credential API for locked deletion and shared auth-cache invalidation.
      const runtime = await ModelRuntime.create({ authPath: path, modelsPath: null, refreshOnCreate: false });
      for (const providerId of presentIds) {
        await runtime.logout(providerId);
      }
    } catch {
      warnCleanup(labels, path);
    }
  }

  updateJson(labels, join(accountDir, "accounts.json"), specIds, (data) => {
    if (Array.isArray(data.accounts)) {
      data.accounts = data.accounts.filter((account) => !isRecord(account) || !providerIds.has(String(account.provider)));
    }
    if (isRecord(data.activeAccounts)) {
      for (const providerId of providerIds) delete data.activeAccounts[providerId];
    }
    if (isRecord(data.sessionBindings)) {
      for (const binding of Object.values(data.sessionBindings)) {
        if (!isRecord(binding)) continue;
        for (const providerId of providerIds) delete binding[providerId];
      }
    }
  });

  updateJson(labels, join(accountDir, "quota-cache.json"), specIds, (data) => {
    for (const [id, entry] of Object.entries(data)) {
      if (prefixes.some((prefix) => id.startsWith(prefix)) ||
        (isRecord(entry) && isRecord(entry.report) && providerIds.has(String(entry.report.providerId)))) {
        delete data[id];
      }
    }
  });

  for (const spec of specs) {
    for (const relativePath of spec.cachePaths) {
      const cachePath = join(accountDir, relativePath);
      try {
        rmSync(cachePath, { recursive: true, force: true });
      } catch {
        warnCleanup(spec.label, cachePath);
      }
    }
  }
}

export async function removeRetiredData(
  accountDir = join(homedir(), ".pi/agent"),
  agentDir = getAgentDir()
): Promise<void> {
  await removeRetiredProvidersData([RETIRED_HYPER_SPEC, RETIRED_INFERHUB_SPEC], accountDir, agentDir);
}

/**
 * Idempotent startup migration for the retired Charm Hyper integration.
 * Run before provider registration so account stores never import old credentials.
 * Historical conversations and shell/environment configuration are left alone.
 */
export async function removeRetiredHyperData(
  accountDir = join(homedir(), ".pi/agent"),
  agentDir = getAgentDir()
): Promise<void> {
  await removeRetiredProvidersData([RETIRED_HYPER_SPEC], accountDir, agentDir);
}

/**
 * Idempotent startup migration for the retired InferHub integration.
 * Run before provider registration so account stores never import old credentials.
 * Historical conversations and shell/environment configuration are left alone.
 */
export async function removeRetiredInferHubData(
  accountDir = join(homedir(), ".pi/agent"),
  agentDir = getAgentDir()
): Promise<void> {
  await removeRetiredProvidersData([RETIRED_INFERHUB_SPEC], accountDir, agentDir);
}
