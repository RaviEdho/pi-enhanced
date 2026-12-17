#!/usr/bin/env node
import { loadTsEntrypoint } from "../antigravity/node-ts.mjs";
import { queryScoutDaemon } from "./daemon-client.mjs";

function parseCommandArg(argv) {
  const filtered = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-shell-fallback") continue;
    if (arg === "--b64" && i + 1 < argv.length) {
      try {
        return Buffer.from(argv[i + 1], "base64").toString("utf8");
      } catch {
        return "";
      }
    }
    if (arg === "--") {
      const rest = argv.slice(i + 1);
      if (rest.length === 0) return "";
      if (rest.length === 1) return rest[0] ?? "";
      return rest.join(" ");
    }
    filtered.push(arg);
  }
  if (filtered.length === 0) return "";
  if (filtered.length === 1) return filtered[0] ?? "";
  return filtered.join(" ");
}

const argv = process.argv.slice(2);
const command = parseCommandArg(argv).trim();

if (command && process.env.PI_SCOUT_AGY_DISABLED !== "1" && process.env.PI_SCOUT_NO_DAEMON !== "1") {
  const res = await queryScoutDaemon({ type: "exec", command, cwd: process.cwd() });
  if (res?.ok && typeof res.output === "string") {
    if (res.output) {
      const trailing = res.output.endsWith("\n") ? res.output : `${res.output}\n`;
      await new Promise((resolve) => process.stdout.write(trailing, resolve));
    }
    process.exit(typeof res.exitCode === "number" ? res.exitCode : 0);
  } else {
    const { main } = await loadTsEntrypoint(import.meta.url, "./cli.ts");
    await main(argv, { skipDaemonSpawn: res?.fallback === true });
  }
} else {
  const { main } = await loadTsEntrypoint(import.meta.url, "./cli.ts");
  await main(argv);
}
