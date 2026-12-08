import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { log, safeErrorName } from "./logging.mjs";
import { writePrivateJson } from "./persistence.mjs";
import { ScheduleError } from "./schedule-time.mjs";

const MAX_REQUEST_BYTES = 4096;
const SOCKET_TIMEOUT_MS = 5000;

/** Local authenticated control endpoint for operator commands such as /discord schedules. */
export async function createControlIpc({ controlPath, scheduledJobs, logger = log }) {
  const token = randomBytes(32).toString("hex");
  const expectedToken = Buffer.from(token);
  const sockets = new Set();

  const server = createServer((socket) => {
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), SOCKET_TIMEOUT_MS);
    deadline.unref();
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    socket.setEncoding("utf8");
    socket.on("error", () => {});

    let data = "";
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) return;
      data += chunk;
      if (data.length > MAX_REQUEST_BYTES) return socket.destroy();
      const newline = data.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      socket.pause();
      try {
        const request = JSON.parse(data.slice(0, newline));
        const supplied = typeof request?.token === "string" ? Buffer.from(request.token) : Buffer.alloc(0);
        if (supplied.length !== expectedToken.length || !timingSafeEqual(supplied, expectedToken)) {
          socket.end(`${JSON.stringify({ error: "Unauthorized" })}\n`);
          return;
        }
        let result;
        if (request.operation === "list_schedules") {
          result = { jobs: scheduledJobs.listAll() };
        } else if (request.operation === "cancel_schedule") {
          result = scheduledJobs.cancelById(request.id);
        } else {
          throw new ScheduleError("Unknown control operation.");
        }
        socket.end(`${JSON.stringify({ result })}\n`);
      } catch (error) {
        const message = error instanceof ScheduleError
          ? error.message
          : "Gateway schedule operation failed.";
        if (!(error instanceof ScheduleError)) {
          logger(`Discord control IPC error: ${safeErrorName(error)}`);
        }
        socket.end(`${JSON.stringify({ error: message })}\n`);
      }
    });
  });

  server.maxConnections = 8;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  if (!port) {
    server.close();
    throw new Error("Could not bind Discord control IPC port.");
  }

  writePrivateJson(controlPath, { pid: process.pid, port, token });

  function removeOwnControlFile() {
    try {
      const recorded = JSON.parse(readFileSync(controlPath, "utf8"));
      if (recorded?.pid === process.pid) unlinkSync(controlPath);
    } catch {
      // Missing or replaced by a newer daemon.
    }
  }

  return {
    port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      removeOwnControlFile();
    },
  };
}
