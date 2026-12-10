import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { formatScoutCliOutput } from "./daemon.js";
import { spawnScoutDaemon } from "./daemon-client.mjs";
import { disposeScoutIndex, executeParsedSearch } from "./engine.js";
import { resolveTargetPath } from "./external.js";
import { FrecencyTracker } from "./frecency.js";
import { parseSearchCommand, type ParsedSearchCommand } from "./search-command.js";

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function parseCliArgs(argv: readonly string[]): { command: string; noShellFallback: boolean } {
  let noShellFallback = false;
  const filtered: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-shell-fallback") {
      noShellFallback = true;
      continue;
    }
    if (arg === "--b64" && i + 1 < argv.length) {
      try {
        return {
          command: Buffer.from(argv[i + 1], "base64").toString("utf8"),
          noShellFallback,
        };
      } catch {
        return { command: "", noShellFallback };
      }
    }
    if (arg === "--") {
      const rest = argv.slice(i + 1);
      return {
        command: rest.length === 1 ? (rest[0] ?? "") : rest.join(" "),
        noShellFallback,
      };
    }
    filtered.push(arg);
  }
  return {
    command: filtered.length === 1 ? (filtered[0] ?? "") : filtered.join(" "),
    noShellFallback,
  };
}

export function executeShellCommand(
  command: string,
  cwd = process.cwd(),
  stdinMode: "inherit" | "ignore" = "inherit"
): Promise<{ rawOutput: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? (process.env.COMSPEC || "cmd.exe") : "/bin/sh";
    const args = isWin ? ["/d", "/s", "/c", command] : ["-c", command];

    const child = spawn(shell, args, {
      cwd,
      env: process.env,
      stdio: [stdinMode, "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let truncated = false;
    const appendChunk = (chunk: Buffer) => {
      if (truncated) return;
      const remaining = MAX_CAPTURE_BYTES - capturedBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        capturedBytes += chunk.length;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          capturedBytes += remaining;
        }
        truncated = true;
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      let rawOutput = Buffer.concat(chunks).toString("utf8");
      if (truncated) {
        rawOutput += "\n[output truncated at 16 MB capture limit]";
      }
      const exitCode = code ?? (signal ? 1 : 0);
      resolve({ rawOutput, exitCode });
    });
  });
}

function writeAndExit(text: string, exitCode: number): void {
  if (!text) {
    process.exit(exitCode);
    return;
  }
  const trailing = text.endsWith("\n") ? text : `${text}\n`;
  process.stdout.write(trailing, () => {
    process.exit(exitCode);
  });
}

export async function runScoutCliCommand(
  command: string,
  parsed: ParsedSearchCommand,
  cwd = process.cwd()
): Promise<string> {
  try {
    if (parsed.cwd && !existsSync(resolveTargetPath(parsed.cwd, cwd))) {
      throw new Error(`Directory does not exist: ${parsed.cwd}`);
    }
    const res = await executeParsedSearch(parsed, cwd);
    return formatScoutCliOutput(command, parsed.type, res.output, false, parsed.countTotalOnly);
  } finally {
    FrecencyTracker.saveIfInitialized();
    disposeScoutIndex();
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  options: { skipDaemonSpawn?: boolean } = {}
): Promise<void> {
  const { command: rawCommand, noShellFallback } = parseCliArgs(argv);
  const command = rawCommand.trim();
  if (!command) {
    process.stderr.write("Usage: scout-exec [--no-shell-fallback] (-- <command> | --b64 <base64>)\n");
    process.exit(2);
    return;
  }

  const parsed = process.env.PI_SCOUT_AGY_DISABLED === "1" ? null : parseSearchCommand(command);
  if (parsed) {
    if (!options.skipDaemonSpawn && process.env.PI_SCOUT_NO_DAEMON !== "1") {
      spawnScoutDaemon({ cwd: process.cwd() });
    }
    try {
      const output = await runScoutCliCommand(command, parsed, process.cwd());
      writeAndExit(output, 0);
      return;
    } catch {
      if (noShellFallback) {
        process.stderr.write("Scout strict mode: refusing unparsed shell fallback.\n");
        process.exit(1);
        return;
      }
      // Fail open: fall back to executing the original shell search command.
    }
  } else if (noShellFallback) {
    process.stderr.write("Scout strict mode: refusing unparsed shell fallback.\n");
    process.exit(1);
    return;
  }

  const { rawOutput, exitCode } = await executeShellCommand(command);
  writeAndExit(rawOutput, exitCode);
}
