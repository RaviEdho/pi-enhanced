import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

/**
 * Execute a shell command with bounded stdout/stderr capture.
 */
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
