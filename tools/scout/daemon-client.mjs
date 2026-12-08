import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveScoutSocketPath() {
  const override = process.env.PI_SCOUT_SOCKET_PATH?.trim();
  if (override) return override;

  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const here = path.dirname(realpathSync(fileURLToPath(import.meta.url)));
  const installRoot = path.resolve(here, "../..");
  const hash = createHash("sha256").update(`${agentDir}\0${installRoot}`).digest("hex").slice(0, 12);

  if (process.platform === "win32") {
    const user = (process.env.USERNAME || "user").replace(/[^a-zA-Z0-9._-]/g, "_");
    return `\\\\.\\pipe\\pi-scout-${user}-${hash}`;
  }

  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  const baseDir = xdg && existsSync(xdg) ? xdg : os.tmpdir();
  return path.join(baseDir, `pi-scout-${uid}-${hash}.sock`);
}

export function resolveScoutDaemonEntry() {
  const here = path.dirname(realpathSync(fileURLToPath(import.meta.url)));
  return path.join(here, "daemon.mjs");
}

export function spawnScoutDaemon(options = {}) {
  const cwd = typeof options.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : process.cwd();
  const daemonEntry = options.daemonEntry || resolveScoutDaemonEntry();
  try {
    const child = spawn(process.execPath, [daemonEntry, "--cwd", cwd], {
      cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Non-fatal: caller falls back to direct in-process execution.
  }
}

export function queryScoutDaemon(request, options = {}) {
  const socketPath = options.socketPath || resolveScoutSocketPath();
  const timeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : 15000;

  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };

    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        try {
          finish(JSON.parse(line));
        } catch {
          finish(null);
        }
      }
    });

    socket.on("error", (err) => {
      if (err && err.code === "ECONNREFUSED" && process.platform !== "win32") {
        try {
          unlinkSync(socketPath);
        } catch {
          // Ignore stale unlink races.
        }
      }
      finish(null);
    });

    socket.on("close", () => {
      finish(null);
    });
  });
}
