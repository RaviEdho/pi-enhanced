import { formatSearchResponseForLLM } from "../web/formatter.js";
import type { SearchSource } from "../web/types.js";

/**
 * Normalise Antigravity command output.
 *
 * `run_command` returns a result envelope rather than raw stdout:
 *
 *   Created At: 2026-12-04T02:13:45Z
 *   Completed At: 2026-12-04T02:13:45Z
 *   Command exited with code 0.
 *
 *   Command output:
 *   hi
 *
 * When the output is large, Antigravity replaces it with a notice and a link to
 * a file in its own workspace:
 *
 *   The tool's output was truncated due to being too long. You can find the full
 *   output in a file at file:///…/output.txt.
 *
 *   Here is a preview with the middle of the output truncated:
 *   Created At: …
 *
 * Only the text after `Command output:` is the program's own output, which is
 * what Pi's bash tool shows. The envelope timestamps duplicate ACP's own tool
 * timing, and the exit code arrives separately as `exit_code`.
 */

export interface NormalizedToolOutput {
  output: string;
  exitCode?: number;
  timedOut?: boolean;
  /** Set when Antigravity spilled the full output to its own workspace. */
  truncated?: boolean;
  fullOutputPath?: string;
}

export type NormalizedCommandOutput = NormalizedToolOutput;

const EXIT_CODE = /Command exited with code (-?\d+)\./i;
const TIMED_OUT = /Command (timed out|was terminated)/i;
const OUTPUT_MARKER = /^Command output:\s*$/im;
const TRUNCATION_NOTICE = /The tool's output was truncated/i;
const PREVIEW_NOTICE = /Here is a preview with the middle of the output truncated:/i;
const FULL_OUTPUT_PATH = /file:\/\/([^\s"')]+)/;
/** Antigravity's own preview tail, e.g. `… +147 lines`. */
const PREVIEW_TAIL = /^\s*…\s*\+\d+ lines?\s*$/im;

function isEnvelopeFramingLine(line: string): boolean {
  return (
    /^(Created At|Completed At):/i.test(line) ||
    TRUNCATION_NOTICE.test(line) ||
    /You can find the full output/i.test(line) ||
    PREVIEW_NOTICE.test(line)
  );
}

/** Filesystem path from a `file://` URI, when one is present. */
export function fullOutputPathFrom(raw: string): string | undefined {
  const match = FULL_OUTPUT_PATH.exec(raw);
  if (!match?.[1]) return undefined;
  // The URI is followed by sentence punctuation in the notice.
  const cleaned = match[1].replace(/[.,;:]+$/, "");
  try {
    return decodeURIComponent(cleaned);
  } catch {
    return cleaned;
  }
}

/**
 * Strip Antigravity's shared timestamp and truncation framing from any tool
 * output while preserving the payload body and extracting `fullOutputPath`.
 */
export function normalizeGenericOutput(raw: string | undefined): NormalizedToolOutput {
  if (!raw) return { output: "" };
  const text = raw.replace(/\r\n?/g, "\n");
  const truncated = TRUNCATION_NOTICE.test(text);
  const fullOutputPath = truncated ? fullOutputPathFrom(text) : undefined;

  let body = text
    .split("\n")
    .filter((line) => !isEnvelopeFramingLine(line))
    .join("\n");

  body = body.replace(/^\n+/, "");
  body = body.replace(PREVIEW_TAIL, "");
  body = body.replace(/\s+$/, "");

  return { output: body, truncated, fullOutputPath };
}

/**
 * Strip antigravity's truncation preamble and result envelope, keeping only the
 * command's own output.
 */
export function normalizeCommandOutput(raw: string | undefined): NormalizedCommandOutput {
  if (!raw) return { output: "" };
  const text = raw.replace(/\r\n?/g, "\n");

  const truncated = TRUNCATION_NOTICE.test(text);
  const fullOutputPath = truncated ? fullOutputPathFrom(text) : undefined;
  const exitMatch = EXIT_CODE.exec(text);
  const exitCode = exitMatch?.[1] !== undefined ? Number(exitMatch[1]) : undefined;
  const timedOut = TIMED_OUT.test(text);

  // Prefer the explicit output section: it follows every envelope variant.
  const marker = OUTPUT_MARKER.exec(text);
  let body: string;
  if (marker) {
    body = text.slice(marker.index + marker[0].length);
  } else {
    // No output section: drop known framing lines and keep the remainder.
    body = text
      .split("\n")
      .filter((line) => !isEnvelopeFramingLine(line) && !EXIT_CODE.test(line) && !TIMED_OUT.test(line))
      .join("\n");
  }

  body = body.replace(/^\n/, "");
  body = body.replace(PREVIEW_TAIL, "");
  body = body.replace(/\s+$/, "");

  return { output: body, exitCode, timedOut, truncated, fullOutputPath };
}

/**
 * Normalize `manage_task` output: task status/input results wrap command output
 * like `run_command`, while `list`/`kill` return plain status text.
 */
export function normalizeManageTaskOutput(raw: string | undefined): NormalizedToolOutput {
  if (!raw) return { output: "" };
  if (OUTPUT_MARKER.test(raw) || EXIT_CODE.test(raw) || TIMED_OUT.test(raw)) {
    return normalizeCommandOutput(raw);
  }
  return normalizeGenericOutput(raw);
}

/** Normalize `read_file` output, preserving line-range headers and indentation. */
export function normalizeReadFileOutput(raw: string | undefined): NormalizedToolOutput {
  return normalizeGenericOutput(raw);
}

const SEARCH_TIMESTAMPS = /^(?:Created At|Completed At):[^\n]*\n+/gim;
const SEARCH_PREAMBLE = /^The search for .* returned the following summary:\s*\n+/i;
const SEARCH_REDIRECT_NOTE = /\n*Note:\s*Source URLs are HTTP redirects;[^\n]*$/i;
const SEARCH_SOURCES_SECTION = /(?:^|\n)Sources:\s*\n([\s\S]*)$/i;
const MARKDOWN_SOURCE_LINE = /^\[\d+\]\s+\[(.+)\]\((https?:\/\/[^\s)]+)\)\s*$/;
const URL_SOURCE_LINE = /^\[\d+\]\s+(https?:\/\/\S+)\s*$/;
const LABELED_SOURCE_LINE = /^\[\d+\]\s+(.+?)\s+-\s+(https?:\/\/\S+)\s*$/;

function parseSearchSources(block: string): SearchSource[] {
  const sources: SearchSource[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const md = MARKDOWN_SOURCE_LINE.exec(line);
    if (md?.[1] && md[2]) {
      sources.push({ title: md[1].trim(), url: md[2] });
      continue;
    }
    const labeled = LABELED_SOURCE_LINE.exec(line);
    if (labeled?.[1] && labeled[2]) {
      sources.push({ title: labeled[1].trim(), url: labeled[2] });
      continue;
    }
    const plain = URL_SOURCE_LINE.exec(line);
    if (plain?.[1]) {
      sources.push({ title: plain[1], url: plain[1] });
    }
  }
  return sources;
}

/**
 * Convert `agy`'s `search_web` summary into Pi's `web_search` transcript shape
 * (`formatSearchResponseForLLM`), stripping Antigravity's wrapper preamble
 * and redirect notice.
 */
export function normalizeSearchWebOutput(raw: string | undefined, query?: string): string {
  if (!raw || !raw.trim()) return "";
  let text = raw.replace(/\r\n?/g, "\n").trim();
  text = text.replace(SEARCH_TIMESTAMPS, "").trim();
  text = text.replace(SEARCH_PREAMBLE, "").trim();
  text = text.replace(SEARCH_REDIRECT_NOTE, "").trim();
  if (!text) return "";

  const sourcesMatch = SEARCH_SOURCES_SECTION.exec(text);
  if (sourcesMatch?.[1]) {
    const sources = parseSearchSources(sourcesMatch[1]);
    if (sources.length > 0) {
      const answer = text.slice(0, sourcesMatch.index).trim();
      return formatSearchResponseForLLM({
        provider: "none",
        query: query ?? "",
        answer: answer || undefined,
        sources,
      });
    }
  }

  return text;
}

function queryArgFrom(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  if (typeof args.query === "string") return args.query;
  if (typeof args.Query === "string") return args.Query;
  return undefined;
}

/**
 * Normalize any Antigravity tool output according to tool name/kind, sharing
 * timestamp and truncation-notice stripping across all tools.
 */
export function normalizeToolOutput(options: {
  name?: string;
  kind?: string;
  args?: Record<string, unknown>;
  rawOutput?: string;
}): NormalizedToolOutput {
  const name = (options.name ?? "").toLowerCase();
  const kind = (options.kind ?? "").toLowerCase();
  const raw = options.rawOutput;

  if (name === "run_command" || kind === "execute") {
    return normalizeCommandOutput(raw);
  }
  if (name === "search_web" || kind === "search") {
    const base = normalizeGenericOutput(raw);
    return {
      output: normalizeSearchWebOutput(base.output, queryArgFrom(options.args)),
      truncated: base.truncated,
      fullOutputPath: base.fullOutputPath,
    };
  }
  if (name === "manage_task") {
    return normalizeManageTaskOutput(raw);
  }
  if (name === "read_file" || kind === "read") {
    return normalizeReadFileOutput(raw);
  }
  return normalizeGenericOutput(raw);
}
