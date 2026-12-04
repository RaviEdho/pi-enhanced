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

export interface NormalizedCommandOutput {
  output: string;
  exitCode?: number;
  timedOut?: boolean;
  /** Set when Antigravity spilled the full output to its own workspace. */
  truncated?: boolean;
  fullOutputPath?: string;
}

const EXIT_CODE = /Command exited with code (-?\d+)\./i;
const TIMED_OUT = /Command (timed out|was terminated)/i;
const OUTPUT_MARKER = /^Command output:\s*$/im;
const TRUNCATION_NOTICE = /The tool's output was truncated/i;
const PREVIEW_NOTICE = /Here is a preview with the middle of the output truncated:/i;
const FULL_OUTPUT_PATH = /file:\/\/([^\s"')]+)/;
/** Antigravity's own preview tail, e.g. `… +147 lines`. */
const PREVIEW_TAIL = /^\s*…\s*\+\d+ lines?\s*$/im;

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
      .filter(
        (line) =>
          !/^(Created At|Completed At):/i.test(line) &&
          !EXIT_CODE.test(line) &&
          !TIMED_OUT.test(line) &&
          !TRUNCATION_NOTICE.test(line) &&
          !/You can find the full output/i.test(line) &&
          !PREVIEW_NOTICE.test(line)
      )
      .join("\n");
  }

  body = body.replace(/^\n/, "");
  body = body.replace(PREVIEW_TAIL, "");
  body = body.replace(/\s+$/, "");

  return { output: body, exitCode, timedOut, truncated, fullOutputPath };
}
