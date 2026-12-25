import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

let loadGate: Promise<void> = Promise.resolve();

/**
 * Serialize dynamic imports across subsystems so concurrent first-use loads
 * never race inside jiti's non-reentrant TypeScript evaluator.
 */
export function serializeLazyLoad<T>(load: () => Promise<T>): Promise<T> {
  const run = loadGate.then(load, load);
  loadGate = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Create a cached, retry-safe, Jiti-serialized lazy module loader.
 */
export function createLazyLoader<T>(load: () => Promise<T>): {
  load: () => Promise<T>;
  peek: () => T | undefined;
} {
  let cached: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    load() {
      if (cached !== undefined) return Promise.resolve(cached);
      return pending ??= serializeLazyLoad(load).then(
        (mod) => {
          cached = mod;
          return mod;
        },
        (error) => {
          pending = undefined;
          throw error;
        },
      );
    },
    peek() {
      return cached;
    },
  };
}

const VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--api-key",
  "--system-prompt",
  "--append-system-prompt",
  "--mode",
  "--session",
  "--session-id",
  "--fork",
  "--session-dir",
  "--agent-dir",
  "--name",
  "-n",
  "--models",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--thinking",
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
  "--use-theme",
  "--export",
  "--tui-mode",
]);

const EAGER_REQUIRED_FLAGS = new Set([
  "-p",
  "--print",
  "--mode",
  "--list-models",
  "--export",
  "--help",
  "-h",
  "--version",
  "-v",
  "-c",
  "--continue",
  "-r",
  "--resume",
  "--session",
  "--session-id",
  "--fork",
  "--provider",
  "--model",
  "--models",
  "--api-key",
]);

/**
 * Returns true only for fresh interactive TUI boots with no subcommands,
 * positional prompts, session-resumption flags, or explicit model/provider CLI
 * flags. In all other modes (headless, RPC, `pi auth`, `-c`/`-r`, `--model`,
 * gateway children), everything registers synchronously at boot.
 */
export function canDeferInteractiveBoot(argv: readonly string[] = process.argv.slice(2)): boolean {
  if (!process.stdout.isTTY) return false;
  if (
    process.env.PI_ENHANCED_DISCORD_GATEWAY_CHILD === "1" ||
    process.env.PI_ENHANCED_WHATSAPP_GATEWAY_CHILD === "1"
  ) {
    return false;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      // Any remaining argument after `--` is a positional message/file.
      return i === argv.length - 1;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (EAGER_REQUIRED_FLAGS.has(flag)) return false;
    if (arg.startsWith("-")) {
      if (eqIdx < 0 && VALUE_FLAGS.has(flag)) i += 1;
      continue;
    }
    // Positional subcommand (`auth`, `list`, `config`, ...) or initial prompt.
    return false;
  }
  return true;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readDefaultProvider(agentDir = getAgentDir()): string | undefined {
  const settings = readJsonRecord(join(agentDir, "settings.json"));
  return typeof settings?.defaultProvider === "string" ? settings.defaultProvider : undefined;
}

const PROVIDER_ENV_VARS: ReadonlyArray<readonly [string, string]> = [
  ["commandcode", "COMMANDCODE_API_KEY"],
  ["kenari", "KENARI_API_KEY"],
  ["tokenharbor", "TOKENHARBOR_API_KEY"],
  ["openkodo", "OPENKODO_API_KEY"],
  ["sail", "SAIL_API_KEY"],
  ["opencode-go", "OPENCODE_API_KEY"],
  ["ollama-cloud", "OLLAMA_API_KEY"],
];

/**
 * Lightweight startup check returning provider IDs that have stored credentials,
 * active accounts, env vars, or are selected as `defaultProvider`.
 */
export function detectConfiguredProviders(
  agentDir = getAgentDir(),
  accountDir = join(homedir(), ".pi/agent"),
): Set<string> {
  const configured = new Set<string>();
  const defaultProvider = readDefaultProvider(agentDir);
  if (defaultProvider) configured.add(defaultProvider);

  for (const [providerId, envVar] of PROVIDER_ENV_VARS) {
    if (process.env[envVar]?.trim()) configured.add(providerId);
  }

  for (const authPath of new Set([join(agentDir, "auth.json"), join(accountDir, "auth.json")])) {
    const auth = readJsonRecord(authPath);
    if (!auth) continue;
    for (const [key, value] of Object.entries(auth)) {
      if (value !== null && value !== undefined) configured.add(key);
    }
  }

  const accounts = readJsonRecord(join(accountDir, "accounts.json"));
  if (accounts) {
    if (Array.isArray(accounts.accounts)) {
      for (const entry of accounts.accounts) {
        if (typeof entry === "object" && entry !== null && typeof (entry as { provider?: unknown }).provider === "string") {
          configured.add((entry as { provider: string }).provider);
        }
      }
    }
    if (typeof accounts.activeAccounts === "object" && accounts.activeAccounts !== null) {
      for (const providerId of Object.keys(accounts.activeAccounts as Record<string, unknown>)) {
        configured.add(providerId);
      }
    }
  }

  return configured;
}
