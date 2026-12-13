import { spawn } from "node:child_process";
import { appendCompressorFooter, runFilterPipeline } from "./pipeline.js";
import { writeRecallTempFile } from "./recall.js";

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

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

    let delivered = appendCompressorFooter(result.text);
    if (result.lossy) {
      const recallPath = writeRecallTempFile(rawOutput);
      if (recallPath) {
        const withRecall = appendCompressorFooter(result.text, [`full output: ${recallPath}`]);
        if (
          Buffer.byteLength(withRecall, "utf8") < result.originalBytes &&
          Math.ceil(withRecall.length / 4) <= Math.ceil(rawOutput.length / 4)
        ) {
          delivered = withRecall;
        }
      }
    }

    if (
      result.filterName !== "utf16-repair" &&
      (Buffer.byteLength(delivered, "utf8") >= result.originalBytes ||
        Math.ceil(delivered.length / 4) > Math.ceil(rawOutput.length / 4))
    ) {
      writeAndExit(rawOutput, exitCode);
      return;
    }

    writeAndExit(delivered, exitCode);
  } catch {
    // Fail open: pass raw output unchanged if filtering fails.
    writeAndExit(rawOutput, exitCode);
  }
}
