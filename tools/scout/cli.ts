import { spawn } from "node:child_process";
import { disposeScoutIndex, executeFind, executeGrep } from "./engine.js";
import { FrecencyTracker } from "./frecency.js";
import { parseSearchCommand, type ParsedSearchCommand } from "./search-command.js";

function parseCommandArg(argv: readonly string[]): string {
  const dashDash = argv.indexOf("--");
  const rest = dashDash >= 0 ? argv.slice(dashDash + 1) : argv;
  if (rest.length === 0) return "";
  if (rest.length === 1) return rest[0] ?? "";
  return rest.join(" ");
}

function executeShellCommand(command: string): Promise<{ rawOutput: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? (process.env.COMSPEC || "cmd.exe") : "/bin/sh";
    const args = isWin ? ["/d", "/s", "/c", command] : ["-c", command];

    const child = spawn(shell, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["inherit", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const rawOutput = Buffer.concat(chunks).toString("utf8");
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

function stripEphemeralCursorNotice(output: string): string {
  return output
    .replace(/\s*\.\s*use cursor="[^"]+" for next page/g, "")
    .replace(/\n*\[use cursor="[^"]+" for next page\]\s*$/g, "")
    .trimEnd();
}

export async function runScoutCliCommand(
  command: string,
  parsed: ParsedSearchCommand,
  cwd = process.cwd()
): Promise<string> {
  try {
    const res =
      parsed.type === "grep"
        ? await executeGrep(
            {
              pattern: parsed.pattern,
              path: parsed.path,
              glob: parsed.glob,
              ignoreCase: parsed.ignoreCase,
              literal: parsed.literal,
              context: parsed.context,
              limit: parsed.limit,
            },
            cwd
          )
        : await executeFind(
            {
              pattern: parsed.pattern,
              path: parsed.path,
              limit: parsed.limit,
            },
            cwd
          );

    const body = stripEphemeralCursorNotice(res.output);
    const header = `[pi-scout] Intercepted \`${command}\` (tip: use Scout MCP \`${parsed.type}\` for warm in-memory index & pagination)`;
    return `${header}\n${body}`;
  } finally {
    FrecencyTracker.saveIfInitialized();
    disposeScoutIndex();
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const command = parseCommandArg(argv).trim();
  if (!command) {
    process.stderr.write("Usage: scout-exec -- <command>\n");
    process.exit(2);
    return;
  }

  const parsed = process.env.PI_SCOUT_AGY_DISABLED === "1" ? null : parseSearchCommand(command);
  if (parsed) {
    try {
      const output = await runScoutCliCommand(command, parsed, process.cwd());
      writeAndExit(output, 0);
      return;
    } catch {
      // Fail open: fall back to executing the original shell search command.
    }
  }

  const { rawOutput, exitCode } = await executeShellCommand(command);
  writeAndExit(rawOutput, exitCode);
}
