#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadTsEntrypoint } from "./node-ts.mjs";

const CANDIDATE_COMMAND_RE =
  /(?:^|[\s/\\;|&("'`])(?:rg|ripgrep|grep|egrep|fgrep|ag|ack|ack-grep|git|find|fd|fdfind|tree|ls|select-string|sls|get-childitem|gci|cargo|go|vitest|jest|pytest|npm|pnpm|yarn|bun|deno|rake|rspec|tsc|eslint|biome|ruff|oxlint|rubocop|golangci-lint|markdownlint|yamllint|hadolint|sqlfluff|pip|pip3|poetry|uv|brew|terraform|tofu|pre-commit|df|curl|wget|docker|podman|npx|bunx|python(?:3(?:\.\d+)?)?)(?:$|\b|\.exe)/i;

function resolveDecision() {
  const raw = process.env.PI_AGY_HOOK_DECISION;
  return raw === "allow" || raw === "ask" || raw === "force_ask" ? raw : "ask";
}

function readStdin() {
  return new Promise((resolveStdin, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolveStdin(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function handlePostToolUseFast(payload) {
  const outputDir = process.env.PI_AGY_TOOL_OUTPUT_DIR?.trim();
  const toolCallId = payload.toolCall?.id?.trim();
  if (!outputDir || !toolCallId) return;
  const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const targetPath = join(outputDir, `${safeId}.json`);
  const tmpPath = join(outputDir, `.${safeId}.${process.pid}.tmp`);
  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      tmpPath,
      JSON.stringify({
        id: toolCallId,
        name: payload.toolCall?.name,
        result: typeof payload.result === "string" ? payload.result : "",
        error: typeof payload.error === "string" ? payload.error : "",
      }),
      "utf8"
    );
    renameSync(tmpPath, targetPath);
  } catch {
    // Non-fatal
  }
}

function isWorkspacePluginRoot(cwd) {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim();
  if (!pluginRoot || !cwd) return false;
  try {
    return resolve(pluginRoot) === resolve(cwd, ".agents", "plugins", "pi-enhanced");
  } catch {
    return false;
  }
}

function isHookPluginActive(cwd) {
  if (isWorkspacePluginRoot(cwd)) return true;
  try {
    const baseDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    const settingsPath = join(baseDir, "enhanced-settings.json");
    if (!existsSync(settingsPath)) return false;
    const raw = JSON.parse(readFileSync(settingsPath, "utf8"));
    return raw?.["antigravity.syncPlugin"] === true;
  } catch {
    return false;
  }
}

const raw = (await readStdin()).trim();
if (!raw) {
  process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
  process.exit(0);
}

const payload = JSON.parse(raw);

if (payload.hookEventName === "PostToolUse" || payload.hookEventName === "PostToolUseFailure") {
  handlePostToolUseFast(payload);
  process.stdout.write("{}\n");
  process.exit(0);
}

if (payload.toolCall?.name !== "run_command") {
  process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
  process.exit(0);
}

const commandLine = typeof payload.toolCall?.args?.CommandLine === "string"
  ? payload.toolCall.args.CommandLine.trim()
  : "";

if (!commandLine || !isHookPluginActive(payload.cwd)) {
  process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
  process.exit(0);
}

if (process.env.PI_COMPRESSOR_AGY_GENERIC !== "1" && !CANDIDATE_COMMAND_RE.test(commandLine)) {
  process.stdout.write(`${JSON.stringify({ decision: resolveDecision() })}\n`);
  process.exit(0);
}

const { processHookPayload } = await loadTsEntrypoint(import.meta.url, "./agy-hook.ts");
process.stdout.write(`${JSON.stringify(processHookPayload(payload))}\n`);
