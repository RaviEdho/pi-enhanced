#!/usr/bin/env node
import { resolve } from "node:path";
import { loadTsEntrypoint } from "./node-ts.mjs";

function parseArgs(argv) {
  let scope = "";
  let workspaceDir = process.cwd();
  let uninstall = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--global") {
      scope = "global";
    } else if (arg === "--workspace") {
      scope = "workspace";
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        workspaceDir = resolve(argv[++i]);
      }
    } else if (arg === "--uninstall") {
      uninstall = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
  }

  return { help: false, scope, workspaceDir, uninstall };
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help || !parsed.scope) {
  console.log(
    "Usage:\n" +
      "  node tools/antigravity/install-plugin.mjs --global [--uninstall]\n" +
      "  node tools/antigravity/install-plugin.mjs --workspace [dir] [--uninstall]"
  );
  process.exit(parsed.help ? 0 : 2);
}

const { installAgyPlugin, uninstallAgyPlugin } = await loadTsEntrypoint(import.meta.url, "./plugin-sync.ts");

if (parsed.uninstall) {
  const { removed, targetDir } = uninstallAgyPlugin({
    scope: parsed.scope,
    workspaceDir: parsed.workspaceDir,
  });
  console.log(removed ? `Removed pi-enhanced Antigravity plugin from ${targetDir}` : `No plugin found at ${targetDir}`);
  process.exit(0);
}

const targetDir = installAgyPlugin({
  scope: parsed.scope,
  workspaceDir: parsed.workspaceDir,
});
console.log(`Installed pi-enhanced Antigravity plugin to ${targetDir}`);
