#!/usr/bin/env node
import { loadTsEntrypoint } from "../antigravity/node-ts.mjs";
import { queryScoutDaemon } from "./daemon-client.mjs";

function parseCommandArg(argv) {
  const dashDash = argv.indexOf("--");
  const rest = dashDash >= 0 ? argv.slice(dashDash + 1) : argv;
  if (rest.length === 0) return "";
  if (rest.length === 1) return rest[0] ?? "";
  return rest.join(" ");
}

const argv = process.argv.slice(2);
const command = parseCommandArg(argv).trim();

if (command && process.env.PI_SCOUT_AGY_DISABLED !== "1" && process.env.PI_SCOUT_NO_DAEMON !== "1") {
  const res = await queryScoutDaemon({ type: "exec", command, cwd: process.cwd() });
  if (res?.ok && typeof res.output === "string") {
    const trailing = res.output.endsWith("\n") ? res.output : `${res.output}\n`;
    await new Promise((resolve) => process.stdout.write(trailing, resolve));
    process.exit(0);
  } else {
    const { main } = await loadTsEntrypoint(import.meta.url, "./cli.ts");
    await main(argv, { skipDaemonSpawn: res?.fallback === true });
  }
} else {
  const { main } = await loadTsEntrypoint(import.meta.url, "./cli.ts");
  await main(argv);
}
