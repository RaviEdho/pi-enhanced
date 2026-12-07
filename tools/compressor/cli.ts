import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFilterPipeline } from "./pipeline.js";

function parseCommandArg(argv: readonly string[]): string {
  const dashDash = argv.indexOf("--");
  const rest = dashDash >= 0 ? argv.slice(dashDash + 1) : argv;
  if (rest.length === 0) return "";
  if (rest.length === 1) return rest[0] ?? "";
  return rest.join(" ");
}

function saveRecallFile(rawOutput: string): string | undefined {
  try {
    const dir = join(tmpdir(), "pi-compressor-recall");
    mkdirSync(dir, { recursive: true });
    const id = randomBytes(4).toString("hex");
    const filePath = join(dir, `recall-${id}.log`);
    writeFileSync(filePath, rawOutput, "utf8");
    return filePath;
  } catch {
    return undefined;
  }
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

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const command = parseCommandArg(argv).trim();
  if (!command) {
    process.stderr.write("Usage: compress-exec -- <command>\n");
    process.exit(2);
    return;
  }

  const { rawOutput, exitCode } = await executeShellCommand(command);
  if (!rawOutput) {
    process.exit(exitCode);
    return;
  }

  if (
    process.env.PI_COMPRESSOR_DISABLED === "1" ||
    process.env.PI_FILTER_DISABLED === "1"
  ) {
    writeAndExit(rawOutput, exitCode);
    return;
  }

  try {
    const result = runFilterPipeline(command, rawOutput, exitCode !== 0);
    if (!result || result.text === rawOutput) {
      writeAndExit(rawOutput, exitCode);
      return;
    }

    let delivered = result.text;
    if (result.lossy) {
      const recallPath = saveRecallFile(rawOutput);
      if (recallPath) {
        const hint = `\n[full output: ${recallPath}]`;
        if (Buffer.byteLength(delivered + hint, "utf8") < result.originalBytes) {
          delivered += hint;
        }
      }
    }

    if (Buffer.byteLength(delivered, "utf8") >= result.originalBytes) {
      writeAndExit(rawOutput, exitCode);
      return;
    }

    writeAndExit(delivered, exitCode);
  } catch {
    // Fail open: pass raw output unchanged if filtering fails.
    writeAndExit(rawOutput, exitCode);
  }
}
