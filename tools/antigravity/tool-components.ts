/**
 * Live tool-call components for Antigravity pipe-mode turns.
 *
 * Native Pi mutates one `ToolExecutionComponent` from "in progress" to its
 * result. Custom entries cannot be rewritten, but the *component* a renderer
 * returns can: it is re-rendered for as long as it lives in the transcript. So
 * this keeps one exported `ToolExecutionComponent` per `toolCallId` and calls
 * `updateResult()` when ACP reports the settled result — the same mutation the
 * native flow performs.
 *
 * The component needs a `TUI` only for `requestRender()`. One is captured from
 * `setWidget`'s factory (the only documented way to obtain it); until then a
 * render-only stub is used so nothing throws.
 */

import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext, KeybindingsManager, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  ToolExecutionComponent,
  formatReadLineRange,
  generateDiffString,
  getLanguageFromPath,
  highlightCode,
  keyHint,
  keyText,
  rawKeyHint,
  renderDiff,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  Spacer,
  Text,
  getCapabilities,
  hyperlink,
  matchesKey,
  stripTerminalSequences,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { DialogFrame, renderDialogActions } from "../../ux/dialog.ts";
import { formatAskUserResultText } from "../feedback/tools.ts";
import { activeTui, repaint } from "./live-ui.ts";
import { formatStepsLines, parseSteps } from "./steps-widget.ts";
import type { PermissionRequest, ToolCallRecord } from "./types.ts";

type Theme = ExtensionContext["ui"]["theme"];

const GLOBAL_THEME_SYMBOL = Symbol.for("@earendil-works/pi-coding-agent:theme");

interface Entry {
  call: ToolCallRecord;
  entryId?: string;
  component?: ToolExecutionComponent;
}

const registry = new Map<string, Entry>();

function keyOf(call: ToolCallRecord, turnId?: string): string {
  const base = call.id ?? `${call.name}:${call.title}`;
  return turnId ? `${turnId}:${base}` : base;
}

export function isToolCallSettled(call: ToolCallRecord): boolean {
  const status = call.status?.toLowerCase() ?? "";
  return status.includes("complet") || status === "failed" || status === "cancelled";
}

/**
 * True when `call` is a live `update_steps` progress update handled by the
 * pinned checklist widget rather than emitted as a transcript tool box.
 */
export function isLiveChecklistCall(call: ToolCallRecord): boolean {
  return call.name === "update_steps" && !call.error && call.status !== "failed";
}

function isToolCallError(call: ToolCallRecord): boolean {
  return (
    Boolean(call.error) ||
    (call.exitCode !== undefined && call.exitCode !== 0) ||
    call.status === "failed"
  );
}

function resultOf(call: ToolCallRecord) {
  const content: Array<{ type: string; text?: string }> = [];
  if (call.output?.trim()) content.push({ type: "text", text: call.output });
  if (call.error?.trim()) content.push({ type: "text", text: call.error });
  return {
    content,
    details: { call },
    isError: isToolCallError(call),
    durationMs: call.durationMs,
  };
}

const PREVIEW_LINES = 10;
const TAIL_PREVIEW_LINES = 5;

/** Header parameter keys, per Antigravity tool family (mixed-case on the wire). */
const COMMAND_KEYS = ["CommandLine", "command", "cmd"];const QUERY_KEYS = ["Query", "query", "Pattern", "pattern"];
const URL_KEYS = ["Url", "url", "URL", "uri", "Uri"];
const PATH_KEYS = [
  "Path",
  "path",
  "file_path",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "directory_path",
  "Directory",
  "directory",
  "dir",
  "file",
  "File",
];
/** Bulky or noisy arguments that never belong on a one-line header. */
const HEADER_SKIP_KEYS = new Set([
  "content",
  "codecontent",
  "oldtext",
  "newtext",
  "diff",
  "explanation",
  "blocking",
  "waitmsbeforeasync",
  "targetdirectories",
  "prompt",
  "systemprompt",
  "description",
  "script",
  "brief",
  "message",
  "input",
  "tasks",
  // `agy`'s own intent annotations: injected by a tool decorator and stripped
  // before the tool runs, so they describe the call rather than parametrise it.
  "toolsummary",
  "toolaction",
]);

/**
 * New-file body arguments. Pi's `write` renderer previews the content under its
 * call header, so `write_file` mirrors that instead of printing `(Content=…)`.
 */
const CONTENT_KEYS = ["Content", "content"];

/** `edit_file`'s replacement pairs, in either single or `Edits[]` form. */
const EDIT_TARGET_KEYS = ["Target", "target", "OldText", "oldText"];
const EDIT_REPLACEMENT_KEYS = ["Replacement", "replacement", "NewText", "newText"];

/** Collapse whitespace and clip long argument values to one header line. */
function clip(text: string, max = 100): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, Math.max(0, max - 1))}…` : single;
}

function shortenHome(value: string): string {
  const home = homedir();
  if (home && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))) {
    return `~${value.slice(home.length)}`;
  }
  return value;
}

/** Accent + hyperlink path, matching Pi's own `renderToolPath`. */
function styledPath(rawPath: string, theme: Theme, cwd: string): string {
  const styled = theme.fg("accent", shortenHome(rawPath));
  try {
    if (!getCapabilities().hyperlinks) return styled;
    const absolute = isAbsolute(rawPath) ? rawPath : resolvePath(cwd, rawPath);
    return hyperlink(styled, pathToFileURL(absolute).href);
  } catch {
    return styled;
  }
}

/** Case-insensitive argument lookup; Antigravity mixes `Query`/`query`. */
function pickArg(args: Record<string, unknown>, keys: readonly string[]): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return { key, value: value.trim() };
  }
  const lowered = new Map(Object.entries(args).map(([key, value]) => [key.toLowerCase(), key]));
  for (const key of keys) {
    const actual = lowered.get(key.toLowerCase());
    const value = actual !== undefined ? args[actual] : undefined;
    if (actual !== undefined && typeof value === "string" && value.trim()) {
      return { key: actual, value: value.trim() };
    }
  }
  return undefined;
}

/**
 * The same lookup, but for a body argument whose value must stay unsplit: unlike
 * {@link pickArg} this trims only the surrounding whitespace, so a multi-line
 * file body reaches the preview with its own lines and indentation intact.
 */
function pickRawArg(
  args: Record<string, unknown>,
  keys: readonly string[]
): { key: string; value: string } | undefined {
  const lookup = (key: string) => {
    const value = args[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  };
  for (const key of keys) {
    const value = lookup(key);
    if (value !== undefined) return { key, value };
  }
  const lowered = new Map(Object.keys(args).map((key) => [key.toLowerCase(), key]));
  for (const key of keys) {
    const actual = lowered.get(key.toLowerCase());
    const value = actual !== undefined ? lookup(actual) : undefined;
    if (actual !== undefined && value !== undefined) return { key: actual, value };
  }
  return undefined;
}

/** `:12-30` / `:12` in warning colour, like the native read tool's line range. */
function styledLineRange(
  call: ToolCallRecord,
  theme: Theme
): { text: string; keys: string[] } {
  const args = call.args ?? {};
  const numberOf = (...keys: string[]): { key: string; value: number } | undefined => {
    for (const key of keys) {
      const value = args[key];
      const parsed = typeof value === "string" ? Number(value) : value;
      if (typeof parsed === "number" && Number.isFinite(parsed)) return { key, value: parsed };
    }
    return undefined;
  };

  const start = numberOf("StartLine", "startLine", "start_line");
  const end = numberOf("EndLine", "endLine", "end_line");
  if (start) {
    const keys = [start.key, ...(end ? [end.key] : [])];
    const range = end && end.value >= start.value ? `:${start.value}-${end.value}` : `:${start.value}`;
    return { text: theme.fg("warning", range), keys };
  }

  const offset = numberOf("offset", "Offset");
  const limit = numberOf("limit", "Limit");
  if (!offset && !limit) return { text: "", keys: [] };
  const range = formatReadLineRange(offset?.value ?? null, limit?.value ?? null);
  return {
    text: range ? theme.fg("warning", range) : "",
    keys: [offset?.key, limit?.key].filter((key): key is string => Boolean(key)),
  };
}

/** `edit_file` replacement keys, consumed by the diff preview instead. */
function isEditReplacementKey(key: string): boolean {
  const lowered = key.toLowerCase();
  return (
    lowered === "edits" ||
    EDIT_TARGET_KEYS.some((candidate) => lowered === candidate.toLowerCase()) ||
    EDIT_REPLACEMENT_KEYS.some((candidate) => lowered === candidate.toLowerCase())
  );
}

/**
 * The replacement pairs an `edit_file` call carries: either a single
 * `Target`/`Replacement` pair or the `Edits: [{Target, Replacement}, …]` array.
 * ACP delivers these JSON-encoded, so quoted strings are decoded here.
 */
function editReplacements(args: Record<string, unknown>): Array<{ oldText: string; newText: string }> {
  const decode = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    if (!/^[[{"]/.test(trimmed)) return value;
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  };
  const pairs: Array<{ oldText: string; newText: string }> = [];
  const push = (oldText: unknown, newText: unknown) => {
    if (typeof oldText === "string" && typeof newText === "string") {
      pairs.push({ oldText, newText });
    }
  };
  const edits = decode(args.Edits ?? args.edits);
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (!edit || typeof edit !== "object") continue;
      const entry = edit as Record<string, unknown>;
      push(
        entry.Target ?? entry.target ?? entry.OldText ?? entry.oldText,
        entry.Replacement ?? entry.replacement ?? entry.NewText ?? entry.newText
      );
    }
    return pairs;
  }
  push(pickRawArg(args, EDIT_TARGET_KEYS)?.value, pickRawArg(args, EDIT_REPLACEMENT_KEYS)?.value);
  return pairs;
}

/**
 * Pi's `edit` renders a real hunk diff computed against the file on disk, and does
 * not cap it. Antigravity only sends the `Target`/`Replacement` pairs, so the
 * surrounding context lines have to come from the file itself: locate each
 * target, then diff that region with Pi's own `generateDiffString` at the same
 * 4-line context, so line numbers, the global number width, and the ` ...` skip
 * marker read exactly like Pi's `edit`.
 *
 * Returns the uncoloured diff text so the result can be cached across theme
 * changes; `undefined` means there is nothing to preview.
 */
async function computeEditDiffText(
  path: string,
  pairs: Array<{ oldText: string; newText: string }>,
  cwd: string
): Promise<string | undefined> {
  const absolute = isAbsolute(path) ? path : resolvePath(cwd, path);
  let content: string | undefined;
  try {
    content = await readFile(absolute, "utf-8");
  } catch {
    content = undefined;
  }
  if (content === undefined) {
    // The file may be unreadable from here; a plain target/replacement diff still
    // shows what is changing, just without file line numbers.
    const fallback = pairs
      .map(({ oldText, newText }) => generateDiffString(oldText, newText).diff)
      .filter(Boolean)
      .join("\n");
    return fallback || undefined;
  }
  const lines = content.split("\n");
  // Pi pads every line number to the width of the file's last line, across all
  // hunks, so columns stay aligned.
  const width = String(lines.length).length;
  const hunks: string[] = [];
  for (const { oldText, newText } of pairs) {
    const target = oldText.replace(/\s+$/, "");
    const targetLines = target.split("\n").length;
    const at = lines.findIndex((_, start) => {
      const slice = lines.slice(start, start + targetLines).join("\n").replace(/\s+$/, "");
      return slice === target;
    });
    if (at === -1) {
      const fallback = generateDiffString(oldText, newText).diff;
      if (fallback) hunks.push(fallback);
      continue;
    }
    const start = Math.max(0, at - EDIT_CONTEXT_LINES);
    const end = Math.min(lines.length, at + targetLines + EDIT_CONTEXT_LINES);
    const head = lines.slice(start, at).join("\n");
    const tail = lines.slice(at + targetLines, end).join("\n");
    const region = lines.slice(start, end).join("\n");
    const replaced = [head, newText.replace(/\s+$/, ""), tail].filter(Boolean).join("\n");
    const { diff: diffText } = generateDiffString(region, replaced, EDIT_CONTEXT_LINES);
    if (!diffText) continue;
    hunks.push(
      diffText
        .split("\n")
        .map((line) => {
          // `generateDiffString` numbers from 1 within the region; shift to the
          // file's real 1-based line numbers and its width.
          const match = /^([-+ ])(\s*)(\d+)(.*)$/.exec(line);
          if (!match) return line;
          return `${match[1]}${String(Number(match[3]) + start).padStart(width, " ")}${match[4]}`;
        })
        .join("\n")
    );
  }
  if (hunks.length === 0) return undefined;
  // Pi separates non-adjacent hunks with a bare ` ...` marker in the same column.
  const skipMarker = ` ${"".padStart(width, " ")} ...`;
  const joined: string[] = [];
  for (const hunk of hunks) {
    if (joined.length > 0 && joined.at(-1) !== skipMarker) joined.push(skipMarker);
    joined.push(hunk);
  }
  return joined.join("\n");
}

/**
 * Cached edit previews, keyed by the call's args. ACP reports the settled
 * `tool_call_update` after the file has changed, so the hunk diff must be
 * computed while the call is still pending and reused afterwards — the same
 * `argsKey` cache Pi's own `edit` renderer keeps on its call component.
 */
const editPreviewCache = new Map<string, { key: string; text?: string; pending?: Promise<string | undefined> }>();

function editPreviewKey(path: string, pairs: Array<{ oldText: string; newText: string }>): string {
  return JSON.stringify({ path, pairs });
}

/**
 * Cached diff text for an edit call, starting the read on first use. Returns
 * `undefined` until the first computation lands; `invalidate` repaints then.
 */
function cachedEditDiff(
  path: string,
  pairs: Array<{ oldText: string; newText: string }>,
  cwd: string,
  invalidate?: () => void
): string | undefined {
  const key = editPreviewKey(path, pairs);
  const entry = editPreviewCache.get(key);
  if (entry) return entry.text;
  const record: { key: string; text?: string; pending?: Promise<string | undefined> } = { key };
  editPreviewCache.set(key, record);
  record.pending = computeEditDiffText(path, pairs, cwd)
    .then((text) => {
      record.text = text;
      invalidate?.();
      return text;
    })
    .catch(() => {
      invalidate?.();
      return undefined;
    });
  return undefined;
}

/** Context lines around a changed hunk, matching Pi's `generateEditDiff`. */
const EDIT_CONTEXT_LINES = 4;


function formatCompactDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return `${seconds}s`;
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m${rem}s`;
}

function pickNumberArg(args: Record<string, unknown>, keys: readonly string[]): { key: string; value: number } | undefined {
  for (const key of keys) {
    const value = args[key];
    const parsed = typeof value === "string" ? Number(value) : value;
    if (typeof parsed === "number" && Number.isFinite(parsed)) return { key, value: parsed };
  }
  return undefined;
}

/**
 * Call header in Pi's native tool style: bold `toolTitle` name, the primary
 * argument in `accent` (shell commands like `run_command` are preserved in full
 * without 100-character clipping, matching Pi's native `bash` renderer),
 * extra arguments in `toolOutput`, and a read line range in `warning`.
 *
 * Mirrors the built-in renderers (`read`, `grep`, `find`), which colour the
 * parameter separately from the tool name instead of dimming the whole detail
 * to `muted`. `agy`'s `toolSummary`/`toolAction` intent annotations are
 * dropped from the header: they describe the call for `agy`'s own UI rather
 * than parametrise it, and `jsonschema:"-"` keeps them out of the tool schema.
 *
 * With `body: true`, a call that carries a whole new file body (`write_file`'s
 * `Content`) also gets Pi's `write` content preview underneath, blank line and
 * all — `... (N more lines, M total, <key> to expand)` — and an `edit_file` call
 * gets Pi's `edit` hunk preview, numbered against the file on disk.
 */
export function formatCallHeader(
  call: ToolCallRecord,
  theme: Theme,
  cwd: string,
  options: {
    expanded?: boolean;
    body?: boolean;
    keyText?: (id: "app.tools.expand") => string;
    /** Repaint the row once an edit preview's file read lands. */
    invalidate?: () => void;
  } = {}
): string {
  const name = clip(call.name || "tool", 40);
  const header = theme.fg("toolTitle", theme.bold(name));
  const args = call.args ?? {};
  const kind = (call.kind ?? "").toLowerCase();

  const command = pickArg(args, COMMAND_KEYS);
  const query = pickArg(args, QUERY_KEYS);
  const urlArg = pickArg(args, URL_KEYS);
  const pathArg = pickArg(args, PATH_KEYS);

  const consumedKeys: string[] = [];
  let inPathText = "";
  let primary: string | undefined;
  let primaryStyled: string | undefined;
  let isPathPrimary = false;
  let isCommandPrimary = false;

  if (kind === "execute" || call.name === "run_command") {
    if (command?.key) consumedKeys.push(command.key);
    primary = command?.value ?? call.title;
    isCommandPrimary = true;
  } else if (call.name === "ask_question" && Array.isArray(args.questions) && args.questions.length > 0) {
    const first = args.questions[0] as { question?: unknown } | undefined;
    const firstText = typeof first?.question === "string" ? first.question.trim() : "";
    primary = firstText || call.title;
    if (args.questions.length > 1) {
      inPathText = theme.fg("toolOutput", ` (+${args.questions.length - 1} more)`);
    }
  } else if (call.name === "update_steps") {
    const steps = parseSteps(args.steps ?? args);
    if (steps) {
      const done = steps.filter((step) => step.status === "done").length;
      const active = steps.find((step) => step.status === "in_progress");
      primary = active ? `${done}/${steps.length} · ${active.title}` : `${done}/${steps.length} steps`;
    } else {
      primary = call.title;
    }
  } else if (call.name === "manage_task") {
    const action = pickArg(args, ["Action", "action"]);
    const taskId = pickArg(args, ["TaskId", "taskId", "task_id"]);
    if (action?.key) consumedKeys.push(action.key);
    if (taskId?.key) consumedKeys.push(taskId.key);
    primary = [action?.value, taskId?.value].filter(Boolean).join(" ") || call.title;
  } else if (call.name === "schedule") {
    const cron = pickArg(args, ["CronExpression", "cronExpression"]);
    const duration = pickNumberArg(args, ["DurationSeconds", "durationSeconds"]);
    const promptArg = pickArg(args, ["Prompt", "prompt"]);
    if (cron?.key) consumedKeys.push(cron.key);
    if (duration?.key) consumedKeys.push(duration.key);
    if (promptArg?.key) consumedKeys.push(promptArg.key);
    primary = cron?.value ?? (duration ? `in ${formatCompactDuration(duration.value)}` : call.title);
    if (promptArg) {
      inPathText = theme.fg("toolOutput", ` · ${clip(promptArg.value, 60)}`);
    }
  } else if (call.name === "invoke_subagent") {
    const role = pickArg(args, ["Role", "role"]);
    const typeName = pickArg(args, ["TypeName", "typeName"]);
    if (role?.key) consumedKeys.push(role.key);
    if (typeName?.key) consumedKeys.push(typeName.key);
    primary = role?.value ?? typeName?.value ?? call.title;
    if (role && typeName && role.value.toLowerCase() !== typeName.value.toLowerCase()) {
      inPathText = theme.fg("toolOutput", ` (${clip(typeName.value, 30)})`);
    }
  } else if (call.name === "define_subagent") {
    const subName = pickArg(args, ["Name", "name"]);
    if (subName?.key) consumedKeys.push(subName.key);
    primary = subName?.value ?? call.title;
  } else if (call.name === "manage_subagents") {
    const action = pickArg(args, ["Action", "action"]);
    if (action?.key) consumedKeys.push(action.key);
    consumedKeys.push("ConversationIds", "conversationIds");
    const rawIds = args.ConversationIds ?? args.conversationIds;
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
      : [];
    primary = action?.value
      ? ids.length === 1
        ? `${action.value} ${ids[0]}`
        : ids.length > 1
          ? `${action.value} (${ids.length})`
          : action.value
      : call.title;
  } else if (call.name === "send_message") {
    const recipient = pickArg(args, ["Recipient", "recipient"]);
    const messageArg = pickArg(args, ["Message", "message"]);
    if (recipient?.key) consumedKeys.push(recipient.key);
    if (messageArg?.key) consumedKeys.push(messageArg.key);
    primary = recipient ? `→ ${recipient.value}` : call.title;
    if (messageArg) {
      inPathText = theme.fg("toolOutput", ` · ${clip(messageArg.value, 60)}`);
    }
  } else if (call.name === "run_workflow") {
    const description = pickArg(args, ["Description", "description"]);
    const scriptPath = pickArg(args, ["ScriptPath", "scriptPath"]);
    if (description?.key) consumedKeys.push(description.key);
    if (scriptPath?.key) consumedKeys.push(scriptPath.key);
    if (description) {
      primary = description.value;
      if (scriptPath) {
        inPathText = theme.fg("toolOutput", ` (${shortenHome(scriptPath.value)})`);
      }
    } else if (scriptPath) {
      primary = scriptPath.value;
      isPathPrimary = true;
    } else {
      primary = call.title;
    }
  } else if (call.name === "swarm") {
    const action = pickArg(args, ["action", "Action"]);
    const workerName = pickArg(args, ["name", "Name"]);
    const swarmTitle = pickArg(args, ["title", "Title"]);
    if (action?.key) consumedKeys.push(action.key);
    if (workerName?.key) consumedKeys.push(workerName.key);
    if (swarmTitle?.key) consumedKeys.push(swarmTitle.key);
    const target = workerName?.value ?? (action?.value === "title" ? swarmTitle?.value : undefined);
    primary = [action?.value, target].filter(Boolean).join(" ") || call.title;
  } else if (query) {
    consumedKeys.push(query.key);
    primary = query.value;
    // Native `grep`/`find` put the scope after the pattern: `<pattern> in <path>`.
    if (pathArg) {
      consumedKeys.push(pathArg.key);
      inPathText = theme.fg("toolOutput", ` in ${shortenHome(pathArg.value)}`);
    }
  } else if (urlArg) {
    consumedKeys.push(urlArg.key);
    primary = urlArg.value;
  } else if (pathArg) {
    consumedKeys.push(pathArg.key);
    primary = pathArg.value;
    isPathPrimary = true;
  } else if (command) {
    consumedKeys.push(command.key);
    primary = command.value;
    isCommandPrimary = true;
  } else {
    primary = call.diff?.path ?? call.title;
    isPathPrimary = Boolean(call.diff?.path);
  }

  if (primary) {
    if (isCommandPrimary) {
      const shown = sanitizeToolText(primary.trimStart());
      if (shown) {
        primaryStyled = styleLines(theme, "accent", shown);
      }
    } else {
      const shown = clip(primary, 100);
      // Paths keep the native `read`/`ls` accent+hyperlink styling; every other
      // primary argument uses `accent`.
      primaryStyled = isPathPrimary ? styledPath(shown, theme, cwd) : theme.fg("accent", shown);
    }
  }

  // Extra scalar arguments, native style: ` (limit 20)` in toolOutput.
  const range = isPathPrimary ? styledLineRange(call, theme) : { text: "", keys: [] };
  const consumed = new Set<string>([...range.keys, ...consumedKeys]);
  const extras: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (consumed.has(key)) continue;
    if (HEADER_SKIP_KEYS.has(key.toLowerCase())) continue;
    // Rendered as the diff preview under the call line, not as `key=value`.
    if (isEditReplacementKey(key)) continue;
    if (
      call.name === "invoke_subagent" &&
      (key.toLowerCase() === "model" || key.toLowerCase() === "workspace") &&
      typeof value === "string" &&
      value.trim().toLowerCase() === "inherit"
    ) {
      continue;
    }
    if (key === "Cwd" || key === "cwd") {
      if (typeof value === "string" && value.trim() && value !== cwd) {
        extras.push(`${key} ${shortenHome(value)}`);
      }
      continue;
    }
    if (typeof value === "boolean") {
      if (value) extras.push(`${key}=true`);
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      extras.push(`${key}=${value}`);
      continue;
    }
    if (typeof value === "string" && value.trim() && value.length <= 40) {
      extras.push(`${key}=${clip(value, 40)}`);
    }
  }
  const extraText = extras.length > 0 ? theme.fg("toolOutput", ` (${extras.join(", ")})`) : "";

  const line = primaryStyled
    ? `${header} ${primaryStyled}${range.text}${inPathText}${extraText}`
    : `${header}${extraText}`;
  if (!options.body) return line;
  // Pi's `write` renderer prints the new body under the call line, separated by
  // a blank line, so a large write reads the same in both harnesses.
  const body = pickRawArg(args, CONTENT_KEYS);
  if (body) {
    const preview = formatNewText(body.value, pathArg?.value ?? call.diff?.path, options.expanded ?? false, theme, options.keyText);
    return preview ? `${line}\n\n${preview}` : line;
  }
  // Pi's `edit` renderer likewise shows the changed hunks under the call line.
  // The diff is read once (while the call is still pending) and cached, so the
  // settled update still renders the pre-edit hunks.
  const editPath = pathArg?.value ?? call.diff?.path;
  const pairs = editReplacements(args);
  if (!editPath || pairs.length === 0) return line;
  const diffText = cachedEditDiff(editPath, pairs, cwd, options.invalidate);
  if (!diffText) return line;
  const preview = formatDiffText(diffText, editPath, theme);
  return preview ? `${line}\n\n${preview}` : line;
}

/**
 * True when the call header already previewed the change, so the result must not
 * repeat it: `write_file`'s `Content` body, or an `edit_file` replacement pair.
 * Pi's own `write`/`edit` results likewise stay empty on success.
 */
function changeShownInHeader(call: ToolCallRecord): boolean {
  const args = call.args ?? {};
  return pickRawArg(args, CONTENT_KEYS) !== undefined || editReplacements(args).length > 0;
}

export function sanitizeToolText(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "")
    .replace(/\t/g, "   ")
    .replace(/\s+$/, "");
}

export function styleLines(theme: Theme, color: ThemeColor, text: string): string {
  return text
    .split("\n")
    .map((line) => theme.fg(color, line))
    .join("\n");
}

function hasGlobalTheme(): boolean {
  return Boolean((globalThis as Record<symbol, unknown>)[GLOBAL_THEME_SYMBOL]);
}

function formatExpandHint(theme: Theme, keyTextFn?: (id: "app.tools.expand") => string): string {
  try {
    const key = keyTextFn?.("app.tools.expand") || keyText("app.tools.expand");
    if (key) return `${theme.fg("dim", key)}${theme.fg("muted", " to expand")}`;
  } catch {
    // Fall back when keybindings are unavailable.
  }
  return theme.fg("muted", "to expand");
}

export function formatMoreLinesHint(
  theme: Theme,
  remaining: number,
  label: "more lines" | "earlier lines" | string,
  keyTextFn?: (id: "app.tools.expand") => string
): string {
  return (
    theme.fg("muted", `... (${remaining} ${label}, `) +
    formatExpandHint(theme, keyTextFn) +
    theme.fg("muted", ")")
  );
}

/**
 * Format collapsed/expanded output using base Pi's tool colors (`toolOutput`,
 * `error`, `muted` + `dim` expand hint) and Pi's native hint wording:
 * - Shell-like tools keep the trailing 5 lines with
 *   `... (N earlier lines, <key> to expand)` above them, exactly like Pi's
 *   `bash` renderer; the final output/exit lines stay visible.
 * - Other tools keep the leading 10 lines and append
 *   `... (N more lines, <key> to expand)`, exactly like Pi's `grep`/
 *   `find`/`ls` renderers (`read_file` stays header-only while collapsed,
 *   matching Pi's `read` renderer).
 *   With `total`, the hint also names the full line count
 *   (`... (N more lines, M total, <key> to expand)`), exactly like Pi's
 *   `write` renderer's content preview.
 */
export function formatStyledPreview(
  body: string,
  options: {
    theme: Theme;
    color: ThemeColor;
    expanded: boolean;
    headTail?: boolean;
    maxLines?: number;
    tailLines?: number;
    total?: boolean;
    keyText?: (id: "app.tools.expand") => string;
  }
): string {
  const {
    theme,
    color,
    expanded,
    headTail = false,
    maxLines = PREVIEW_LINES,
    tailLines = TAIL_PREVIEW_LINES,
    total = false,
  } = options;
  const clean = sanitizeToolText(body);
  if (!clean) return "";
  const lines = clean.split("\n");
  const styled = (subset: string[]) => subset.map((line) => theme.fg(color, line));
  const moreLinesHint = (remaining: number) =>
    total
      ? formatMoreLinesHint(theme, remaining, `more lines, ${lines.length} total`, options.keyText)
      : formatMoreLinesHint(theme, remaining, "more lines", options.keyText);
  if (expanded) return styled(lines).join("\n");
  if (headTail) {
    if (lines.length <= tailLines) return styled(lines).join("\n");
    const hidden = lines.length - tailLines;
    return [
      formatMoreLinesHint(theme, hidden, "earlier lines", options.keyText),
      ...styled(lines.slice(-tailLines)),
    ].join("\n");
  }
  if (lines.length <= maxLines) return styled(lines).join("\n");
  const shown = lines.slice(0, maxLines);
  return [...styled(shown), moreLinesHint(lines.length - shown.length)].join("\n");
}

function formatDiffText(diffText: string, filePath: string | undefined, theme: Theme): string {
  if (hasGlobalTheme()) {
    try {
      return renderDiff(diffText, { filePath });
    } catch {
      // Fall back to direct theme token coloring below.
    }
  }
  return diffText
    .split("\n")
    .map((line) => {
      if (line.startsWith("+")) return theme.fg("toolDiffAdded", line);
      if (line.startsWith("-")) return theme.fg("toolDiffRemoved", line);
      return theme.fg("toolDiffContext", line);
    })
    .join("\n");
}

function formatNewText(
  newText: string,
  filePath: string | undefined,
  expanded: boolean,
  theme: Theme,
  keyTextFn?: (id: "app.tools.expand") => string
): string {
  const clean = sanitizeToolText(newText);
  if (!clean) return "";
  const lang = filePath ? getLanguageFromPath(filePath) : undefined;
  let lines: string[] | undefined;
  if (lang && hasGlobalTheme()) {
    try {
      lines = highlightCode(clean, lang);
    } catch {
      lines = undefined;
    }
  }
  if (!lines) {
    return formatStyledPreview(clean, {
      theme,
      color: "toolOutput",
      expanded,
      total: true,
      keyText: keyTextFn,
    });
  }
  if (expanded || lines.length <= PREVIEW_LINES) {
    return lines.join("\n");
  }
  const shown = lines.slice(0, PREVIEW_LINES);
  const remaining = lines.length - shown.length;
  return [
    ...shown,
    // New-file content mirrors Pi's `write` header: `... (N more lines, M total, …)`.
    formatMoreLinesHint(theme, remaining, `more lines, ${lines.length} total`, keyTextFn),
  ].join("\n");
}

function formatCallDiff(
  diff: NonNullable<ToolCallRecord["diff"]>,
  expanded: boolean,
  theme: Theme,
  keyTextFn?: (id: "app.tools.expand") => string
): string {
  if (typeof diff.oldText === "string" && typeof diff.newText === "string") {
    const { diff: diffText } = generateDiffString(diff.oldText, diff.newText);
    if (!diffText) return "";
    return formatDiffText(diffText, diff.path, theme);
  }
  if (typeof diff.newText === "string") {
    return formatNewText(diff.newText, diff.path, expanded, theme, keyTextFn);
  }
  return "";
}

const READ_HEADER_LINE = /^(?:Showing lines \d+-\d+ of \d+|Partial read \([^)]+\).*)$/i;
const NUMBERED_CODE_LINE = /^(\d+):(?: (.*))?$/;

function isHeadTailTool(call: ToolCallRecord): boolean {
  if (call.kind === "execute" || call.name === "run_command") return true;
  if (call.name === "manage_task") {
    const action = pickArg(call.args ?? {}, ["Action", "action"])?.value.toLowerCase();
    return action === "status" || action === "send_input";
  }
  return false;
}

/**
 * Render `read_file` output in Pi's native `read` style (shown when expanded
 * or on error; hidden while collapsed): optional muted line-range preamble
 * followed by syntax-highlighted code lines with dimmed line numbers, falling
 * back to plain `toolOutput` for unknown languages or non-code output.
 */
function formatReadFilePreview(
  rawOutput: string,
  call: ToolCallRecord,
  expanded: boolean,
  theme: Theme,
  keyTextFn?: (id: "app.tools.expand") => string
): string {
  const clean = sanitizeToolText(rawOutput);
  if (!clean) return "";
  const lines = clean.split("\n");
  let headerLine: string | undefined;
  if (lines.length > 0 && READ_HEADER_LINE.test(lines[0]!)) {
    headerLine = lines.shift();
  }

  const parsed: Array<{ num: string; code: string }> = [];
  let allNumbered = lines.length > 0;
  for (const line of lines) {
    const match = NUMBERED_CODE_LINE.exec(line);
    if (!match?.[1]) {
      allNumbered = false;
      break;
    }
    parsed.push({ num: match[1], code: match[2] ?? "" });
  }

  const filePath = pickArg(call.args ?? {}, PATH_KEYS)?.value;
  const lang = filePath ? getLanguageFromPath(filePath) : undefined;
  let renderedBodyLines: string[] | undefined;

  if (allNumbered && lang && hasGlobalTheme()) {
    try {
      const highlighted = highlightCode(parsed.map((item) => item.code).join("\n"), lang);
      if (highlighted.length === parsed.length) {
        renderedBodyLines = parsed.map(
          (item, idx) => `${theme.fg("dim", `${item.num}: `)}${highlighted[idx]}`
        );
      }
    } catch {
      renderedBodyLines = undefined;
    }
  }

  if (!renderedBodyLines) {
    renderedBodyLines = allNumbered
      ? parsed.map((item) => `${theme.fg("dim", `${item.num}: `)}${theme.fg("toolOutput", item.code)}`)
      : lines.map((line) => theme.fg("toolOutput", line));
  }

  const out: string[] = [];
  if (headerLine) out.push(theme.fg("muted", headerLine));

  if (expanded || renderedBodyLines.length <= PREVIEW_LINES) {
    out.push(...renderedBodyLines);
    return out.join("\n");
  }

  const shown = renderedBodyLines.slice(0, PREVIEW_LINES);
  out.push(...shown);
  out.push(formatMoreLinesHint(theme, renderedBodyLines.length - shown.length, "more lines", keyTextFn));
  return out.join("\n");
}

/**
 * Format a `ToolCallRecord`'s output, diff, error, and truncation notice using
 * base Pi's tool color tokens (`toolOutput`, `error`, `warning`, `muted`, `dim`,
 * and `toolDiff*`).
 */
export function formatToolRecordResult(
  call: ToolCallRecord,
  expanded: boolean,
  theme: Theme,
  options: { keyText?: (id: "app.tools.expand") => string; maxOutputChars?: number } = {}
): string {
  const errorText = call.error ? sanitizeToolText(call.error) : "";
  if (call.askUser) {
    const isError = Boolean(call.error) || call.status === "failed";
    return formatAskUserResultText(
      {
        isError,
        content: errorText ? [{ type: "text", text: errorText }] : [],
        details: call.askUser,
      },
      theme
    );
  }

  const sections: string[] = [];
  if (call.name === "update_steps") {
    const steps = parseSteps(call.args?.steps ?? call.args);
    if (steps) {
      sections.push(
        formatStepsLines(steps, {
          maxStepRows: expanded ? steps.length : undefined,
          theme,
        }).join("\n")
      );
    }
  }
  let rawOutput = call.output ? sanitizeToolText(call.output) : "";
  let outputClipped = false;
  if (options.maxOutputChars !== undefined && rawOutput.length > options.maxOutputChars) {
    rawOutput = rawOutput.slice(0, options.maxOutputChars).trimEnd();
    outputClipped = true;
  }

  const headTail = isHeadTailTool(call);
  const isReadTool = call.name.toLowerCase() === "read_file" || call.kind?.toLowerCase() === "read";
  const isError = isToolCallError(call);

  // Native Pi's `read` renderer hides file contents (and truncation notices)
  // while collapsed unless the call failed, leaving only the header line.
  if (isReadTool && !expanded && !isError) {
    return "";
  }

  if (call.diff?.oldText !== undefined && call.diff?.newText !== undefined) {
    const diffView = formatCallDiff(call.diff, expanded, theme, options.keyText);
    if (diffView) {
      sections.push(diffView);
    } else if (rawOutput) {
      sections.push(
        formatStyledPreview(rawOutput, {
          theme,
          color: "toolOutput",
          expanded,
          headTail,
          keyText: options.keyText,
        })
      );
    }
  } else if (rawOutput) {
    const styled = isReadTool
      ? formatReadFilePreview(rawOutput, call, expanded, theme, options.keyText)
      : formatStyledPreview(rawOutput, {
          theme,
          color: "toolOutput",
          expanded,
          headTail,
          keyText: options.keyText,
        });
    sections.push(outputClipped ? `${styled}${theme.fg("muted", "…")}` : styled);
  } else if (call.diff?.newText !== undefined && !changeShownInHeader(call)) {
    // The change is already previewed under the call header (`write_file`'s
    // `Content`, `edit_file`'s replacement pairs), so repeating it would double
    // the block.
    const diffView = formatCallDiff(call.diff, expanded, theme, options.keyText);
    if (diffView) sections.push(diffView);
  }

  if (errorText) {
    sections.push(
      formatStyledPreview(errorText, {
        theme,
        color: "error",
        expanded,
        keyText: options.keyText,
      })
    );
  }

  if (call.fullOutputPath) {
    sections.push(theme.fg("warning", `[Full output: ${call.fullOutputPath}]`));
  } else if (call.truncated) {
    sections.push(theme.fg("warning", "[Truncated]"));
  }

  return sections.filter(Boolean).join("\n");
}

/**
 * Renderers for an Antigravity tool call. Closed over the specific registry
 * `Entry` so multiple turns or rebuilt entries never collide by `toolCallId`.
 * Pi's `ToolExecutionComponent` supplies the status-tinted shell and expand
 * behaviour.
 */
function createEntryRenderers(entry: Entry): ToolRenderers {
  return {
    renderCall: (args: unknown, theme: Theme, context) => {
      const recordArgs = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      const record: ToolCallRecord = entry.call ?? {
        name: "tool",
        title: "",
        kind: undefined,
        args: recordArgs,
      };
      return new Text(
        formatCallHeader(record, theme, context.cwd ?? process.cwd(), {
          expanded: context.expanded,
          body: true,
          keyText: context.keyText,
          invalidate: context.invalidate,
        }),
        0,
        0
      );
    },
    renderResult: (result, options, theme, context) => {
      const details = result.details as { call?: ToolCallRecord } | undefined;
      const call = details?.call ?? entry.call;
      if (call) {
        const rendered = formatToolRecordResult(call, options.expanded, theme, {
          keyText: context?.keyText,
        });
        return new Text(rendered, 0, 0);
      }
      const raw = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text" && Boolean(part.text))
        .map((part) => part.text)
        .join("\n");
      if (!raw.trim()) return new Text("", 0, 0);
      return new Text(
        formatStyledPreview(raw, {
          theme,
          color: context?.isError ? "error" : "toolOutput",
          expanded: options.expanded,
          keyText: context?.keyText,
        }),
        0,
        0
      );
    },
  };
}

/** Build the component for a tool call, marked as started. */
function build(entry: Entry): ToolExecutionComponent {
  const { call } = entry;
  const component = new ToolExecutionComponent(
    call.name,
    call.id ?? "",
    call.args ?? {},
    undefined,
    createEntryRenderers(entry),
    activeTui(),
    process.cwd()
  );
  component.markExecutionStarted();
  component.setArgsComplete();
  // Pi's tool component opens with its own Spacer(1). Custom entries already get
  // one from the host, so that would double the gap between tool blocks.
  const [first] = component.children;
  if (first instanceof Spacer) component.removeChild(first);
  return component;
}

/** Whether `call` already has a rendered `antigravity-tool` component in the transcript. */
export function hasRenderedToolCall(call: ToolCallRecord, turnId?: string): boolean {
  return Boolean(registry.get(keyOf(call, turnId))?.component);
}

/**
 * Register or update a call. Called from the ACP notification handler on
 * `tool_call` (pending) and `tool_call_update` (settled), and on resume from
 * persisted `antigravity-tool` / `antigravity-turn` entries.
 */
export function trackToolCall(call: ToolCallRecord, settled: boolean, turnId?: string): void {
  const key = keyOf(call, turnId);
  const entry = registry.get(key) ?? { call };
  if (!entry.component || settled || !isToolCallSettled(entry.call)) {
    entry.call = call;
  }
  registry.set(key, entry);
  if (settled && entry.component) {
    entry.component.updateResult(resultOf(call), false);
    repaint();
  }
}

/** Renderer for the `antigravity-tool` entry: the live component, once. */
export function renderToolEntry(
  call: ToolCallRecord,
  expanded: boolean,
  _theme: Theme,
  options: { turnId?: string; entryId?: string } = {}
): ToolExecutionComponent {
  const key = keyOf(call, options.turnId);
  const existing = registry.get(key);
  const isDifferentEntry = Boolean(
    options.entryId && existing?.entryId && existing.entryId !== options.entryId
  );
  const entry: Entry = isDifferentEntry
    ? { call, entryId: options.entryId }
    : (existing ?? { call, entryId: options.entryId });
  if (options.entryId && !entry.entryId) entry.entryId = options.entryId;
  // Keep a settled record intact if Pi rebuilds the pending entry on Ctrl+O.
  if (!entry.component || isToolCallSettled(call) || !isToolCallSettled(entry.call)) {
    entry.call = call;
  }
  registry.set(key, entry);
  if (!entry.component) {
    entry.component = build(entry);
    // A call that was already settled before its first render shows its result
    // immediately.
    if (isToolCallSettled(entry.call)) {
      entry.component.updateResult(resultOf(entry.call), false);
    }
  }
  entry.component.setExpanded(expanded);
  return entry.component;
}

/** Drop all live components (session reset). */
export function clearToolComponents(): void {
  registry.clear();
  editPreviewCache.clear();
}

const PERMISSION_TITLE = "Antigravity wants to run:";

function permissionCallParts(call: PermissionRequest["toolCall"]): { name: string; detail: string } {
  const name = sanitizeToolText(call?.name?.trim() || "tool") || "tool";
  const rawDetail =
    call?.title?.trim() ||
    (call?.args
      ? pickArg(call.args, [...COMMAND_KEYS, ...URL_KEYS, ...PATH_KEYS, ...QUERY_KEYS])?.value
      : undefined) ||
    call?.content?.find((part) => part.type === "diff")?.path?.trim();
  const detail = rawDetail ? sanitizeToolText(rawDetail) : "";
  if (!detail || detail === name) return { name, detail: "" };
  if (detail.startsWith(`${name} `) || detail.startsWith(`${name}\n`)) {
    return { name, detail: detail.slice(name.length).replace(/^[ \n]+/, "") };
  }
  return { name, detail };
}

/**
 * Format an ACP permission prompt into a short title (`Antigravity wants to run:`)
 * and body lines (`<tool> <command/target>` plus diff or execute notice).
 * When `theme` is supplied, styles the tool name, parameter, and secondary
 * notice distinctly while keeping every span inside body text colors (not title).
 */
export function describeToolPermission(
  request: PermissionRequest,
  theme?: Theme
): {
  title: string;
  body: string;
  summary: string;
} {
  const call = request.toolCall;
  const { name, detail } = permissionCallParts(call);
  const plainCallLine = detail ? `${name} ${detail}` : name;
  const styledCallLine = theme
    ? detail
      ? `${theme.fg("toolTitle", theme.bold(name))} ${theme.fg(
          call?.kind === "execute" ? "bashMode" : "text",
          detail
        )}`
      : theme.fg("toolTitle", theme.bold(name))
    : plainCallLine;
  const lines: string[] = [styledCallLine];
  const diff = call?.content?.find((entry) => entry.type === "diff");
  if (diff) {
    const path = sanitizeToolText(diff.path?.trim() || "file") || "file";
    lines.push(theme ? `${theme.fg("muted", "Path:")} ${theme.fg("text", path)}` : `Path: ${path}`);
    if (typeof diff.newText === "string") {
      const cleaned = stripTerminalSequences(diff.newText).replace(/\r/g, "");
      const body = cleaned.length > 1200 ? `${cleaned.slice(0, 1200)}\n… (truncated)` : cleaned;
      lines.push(theme ? theme.fg("muted", "Proposed content:") : "Proposed content:");
      lines.push(theme ? theme.fg("text", body) : body);
    }
  } else if (call?.kind === "execute") {
    const notice = "This runs a command in your workspace.";
    lines.push(theme ? theme.fg("muted", notice) : notice);
  }
  return {
    title: PERMISSION_TITLE,
    body: lines.join("\n"),
    summary: `${PERMISSION_TITLE} ${plainCallLine.split("\n")[0]}`,
  };
}

export interface ScrollableChoiceDialogOptions {
  title: string;
  body: string;
  options: readonly string[];
  onSelect: (choice: string) => void;
  onCancel: () => void;
  onToggleToolsExpanded?: () => void;
  onDispose?: () => void;
}

/**
 * Height-bounded confirmation/choice dialog with an independently scrollable
 * body and pinned action rows so long commands or diffs never push action
 * choices out of view.
 */
export class ScrollableChoiceDialog implements Component {
  readonly capturesViewportInput = true;
  private readonly frame: DialogFrame;
  private readonly options: string[];
  private selectedIndex = 0;
  private cachedWidth?: number;
  private cachedBody: string[] = [];

  constructor(
    private readonly tui: TUI,
    theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly config: ScrollableChoiceDialogOptions
  ) {
    this.frame = new DialogFrame(tui, theme);
    this.options = [...config.options];
  }

  invalidate(): void {
    this.cachedWidth = undefined;
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.config.onToggleToolsExpanded?.();
      this.tui.requestRender();
      return;
    }
    if (this.frame.handleInput(data)) return;
    if (matchesKey(data, "ctrl+u")) {
      this.frame.scrollBy(-Math.max(1, Math.floor(this.frame.bodyHeight / 2)));
      return;
    }
    if (matchesKey(data, "ctrl+d")) {
      this.frame.scrollBy(Math.max(1, Math.floor(this.frame.bodyHeight / 2)));
      return;
    }
    if (matchesKey(data, "shift+up")) {
      this.frame.scrollBy(-1);
      return;
    }
    if (matchesKey(data, "shift+down")) {
      this.frame.scrollBy(1);
      return;
    }
    if (matchesKey(data, "home")) {
      this.frame.scrollTo(0);
      return;
    }
    if (matchesKey(data, "end")) {
      this.frame.scrollTo(Number.MAX_SAFE_INTEGER);
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      this.keybindings.matches(data, "app.interrupt") ||
      data === "\x03"
    ) {
      this.config.onCancel();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm") || data === "\n") {
      if (this.frame.refocusScrolledAction(this.selectedIndex)) {
        this.tui.requestRender();
        return;
      }
      const selected = this.options[this.selectedIndex];
      if (selected !== undefined) this.config.onSelect(selected);
      return;
    }
    if (!this.options.length) return;
    const up = this.keybindings.matches(data, "tui.select.up") || data === "k";
    const down = this.keybindings.matches(data, "tui.select.down") || data === "j";
    if (matchesKey(data, "tab")) {
      this.selectedIndex = (this.selectedIndex + 1) % this.options.length;
      this.frame.followActions();
      this.tui.requestRender();
    } else if (up || down) {
      this.selectedIndex = up
        ? Math.max(0, this.selectedIndex - 1)
        : Math.min(this.options.length - 1, this.selectedIndex + 1);
      this.frame.followActions();
      this.tui.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const scrolled = this.frame.handleMouse(event);
    if (scrolled) return scrolled;
    const row = this.frame.actionRowAt(event.y);
    if (row === undefined || event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
      return undefined;
    }
    if (row >= 0 && row < this.options.length) {
      this.selectedIndex = row;
      this.frame.followActions();
      if (event.type === "click") this.config.onSelect(this.options[this.selectedIndex]);
      return { handled: true, render: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (this.cachedWidth !== safeWidth) {
      this.cachedWidth = safeWidth;
      const contentWidth = Math.max(1, safeWidth - 4);
      this.cachedBody = this.config.body
        ? wrapTextWithAnsi(this.config.body, contentWidth).map((line) => (line ? `  ${line}` : ""))
        : [];
    }
    return this.frame.render(safeWidth, {
      title: this.config.title,
      content: this.cachedBody,
      actions: renderDialogActions(this.options, this.selectedIndex, safeWidth),
      actionFocusLine: this.selectedIndex,
      hints: [
        rawKeyHint("↑↓", "navigate"),
        keyHint("tui.select.confirm", "select"),
        keyHint("tui.select.cancel", "cancel"),
      ],
    });
  }

  dispose(): void {
    this.config.onDispose?.();
  }
}

/**
 * Prompt the user to allow or deny an Antigravity tool call. Uses `DialogFrame`
 * in TUI mode so long commands or proposed diffs scroll inside a height-bounded
 * viewport while the `Yes` / `No` actions stay pinned at the bottom; falls back
 * to `ctx.ui.confirm` outside the TUI.
 */
export async function confirmToolPermission(
  request: PermissionRequest,
  ctx: Pick<ExtensionContext, "hasUI" | "mode" | "ui">,
  signal?: AbortSignal
): Promise<boolean> {
  if (!ctx.hasUI || signal?.aborted) return false;
  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    const { title, body } = describeToolPermission(request);
    return ctx.ui.confirm(title, body, signal ? { signal } : undefined);
  }
  return ctx.ui.custom<boolean>(
    (tui, theme, kb, done) => {
      let settled = false;
      const finish = (allowed: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        done(allowed);
      };
      const onAbort = () => finish(false);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) finish(false);

      const { title, body } = describeToolPermission(request, theme);
      return new ScrollableChoiceDialog(tui, theme, kb, {
        title,
        body,
        options: ["Yes", "No"],
        onSelect: (choice) => finish(choice === "Yes"),
        onCancel: () => finish(false),
        onToggleToolsExpanded:
          typeof ctx.ui.getToolsExpanded === "function" && typeof ctx.ui.setToolsExpanded === "function"
            ? () => ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded())
            : undefined,
        onDispose: () => signal?.removeEventListener("abort", onAbort),
      });
    },
    { blocked: { kind: "permission", message: describeToolPermission(request).summary } }
  );
}
