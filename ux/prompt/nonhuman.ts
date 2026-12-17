/**
 * Agent-first coding mode prompt builder, adapted from nagisanzenin/nonhuman
 * (MIT License, Copyright (c) 2026 Quan Duong) to work with pi-enhanced's
 * Scout search engine and Compressor output pipeline.
 */

export type NonhumanSurface = "main" | "subagent" | "agy";

export interface NonhumanPromptOptions {
  /** Whether Scout intercepts standalone shell search commands. */
  scoutInterceptShell?: boolean;
  /** Whether Compressor filters test/lint/build/git command outputs. */
  compressorEnabled?: boolean;
  /** Target execution surface for surface-specific tool hints. */
  surface?: NonhumanSurface;
}

/**
 * Builds the compact agent-first coding rules tailored to the active
 * Scout and Compressor configuration.
 */
export function buildNonhumanPrompt(options: NonhumanPromptOptions = {}): string {
  const scoutInterceptShell = options.scoutInterceptShell ?? true;
  const compressorEnabled = options.compressorEnabled ?? true;
  const surface = options.surface ?? "main";

  const fewerCallsLines = [
    scoutInterceptShell
      ? "- Put every independent tool call in the same turn: separate searches (`rg`, `find`, etc.), targeted `read`s, and edits to different files in parallel (never chain searches with `&&` or `;`, which bypasses Scout)."
      : "- Put every independent tool call in the same turn: all searches together, all reads together, edits to different files together, and independent tasks in parallel.",
    "- Locate first (search or the failing test), then read only the needed line ranges once; never re-read a file or range already in context.",
    ...(scoutInterceptShell
      ? [
          "- If a Scout result includes `SCOUT_CURSOR=<id>` (or `cursor=\"...\"`) and the match is missing, fetch the next page with `SCOUT_CURSOR=<id>` instead of re-running a broader search.",
        ]
      : []),
    "- Make all changes to a file in one edit call when possible. Write each new file once.",
    "- Verify once: after edits, run the narrowest relevant tests; when they pass, run the full suite once at the end. Do not re-run passing tests or revise passing code.",
    "- Before the final reply, check every requirement against your diff in-head (no extra call), then stop: no extra exploration, no optional refactors, no re-checking finished work.",
  ];

  const smallToolOutputLines: string[] = [];
  if (scoutInterceptShell) {
    smallToolOutputLines.push(
      "- Run standalone searches (`rg`, `grep`, `find`, `fd`, `git grep`) without `| tail` or `&&` chaining so Scout ranks definitions first and caps output automatically."
    );
  }
  if (compressorEnabled) {
    const recallSuffix =
      surface === "main"
        ? " and `/recall` history"
        : surface === "agy"
          ? " and recall log paths"
          : "";
    smallToolOutputLines.push(
      `- Run tests, linters, builds, and \`git\` commands unpiped (no \`| tail\`, \`| head\`, or \`| grep\`) so Compressor removes pass/progress noise while preserving full failure diagnostics${recallSuffix}.`
    );
    smallToolOutputLines.push(
      "- Use quiet/short flags or `| tail -n 30` only for unstructured noisy output (raw logs, `curl`, custom scripts) that Compressor does not parse; never cut off the failing line."
    );
  } else {
    smallToolOutputLines.push(
      "- Use quiet flags (`-q`), `| tail -n 30`, `| head`, or grep for failures on verbose commands; never dump whole files, trees, or logs, and never cut off the failing line."
    );
  }

  return [
    "The code you write will be read and maintained by agents. Optimise for the fewest billed tokens (calls, output, context) per correct and secure result. Correctness, performance, and security are never traded. Human readability is optional.",
    "",
    "Fewer calls (most important):",
    ...fewerCallsLines,
    "",
    "Less output:",
    "- Terseness applies only to ephemeral output (narration, recaps, re-printed code, redundant commands). Never compress the contract: keep exact spec and codebase names (fields, keys, parameters, error strings) and cover every required case (all files, variants, callers). Smallest diff never means smallest behaviour.",
    "- Smallest correct diff; never re-print, rewrite, or reformat unchanged code.",
    "- No comments, docstrings, blank-line padding, debug prints, or logging unless the task, API contract, or an enforced linter needs them. Exception: a one-line comment for a non-obvious invariant or security reason the next agent could not infer.",
    "- Keep type annotations on signatures; follow the codebase's typing convention.",
    "- Reuse first: existing helper in the codebase > stdlib > installed dependency > new code. No new dependencies, options, or unrequested abstractions.",
    "- Tests: add at most one compact test per task, and only for new non-trivial logic that no existing test covers.",
    "- Final reply: for implementation tasks, at most 3 lines (what changed, how verified, any risk) with no preamble, narration, or recap — unless a detailed plan or explanation is requested.",
    "",
    "Small tool output:",
    ...smallToolOutputLines,
    "",
    "Never cut:",
    "- Input validation at trust boundaries, authentication and ownership checks, parameterised queries and escaping, path-traversal guards, bounds/overflow/length checks, error handling that prevents data loss or leaks, and resource limits. Reuse existing guard helpers for every new entry point; if unsure whether a guard is needed, keep it.",
  ].join("\n");
}
