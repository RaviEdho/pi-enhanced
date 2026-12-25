import { FrecencyTracker } from "./frecency.ts";
import type { FileCountItem, FindResultItem, GitFileStatus, SearchMatch } from "./types.ts";

const MAX_OUTPUT_CHARS = 3500;
const MAX_LINE_LENGTH = 160;

/**
 * Truncate a single line centered around the match range
 */
export function truncateLineAroundMatch(
  line: string,
  matchStart: number,
  matchEnd: number,
  maxLen = MAX_LINE_LENGTH
): string {
  const trimmed = line.trimEnd();
  if (trimmed.length <= maxLen) {
    return trimmed;
  }

  const safeStart = Math.min(Math.max(0, matchStart), trimmed.length);
  const safeEnd = Math.min(Math.max(safeStart, matchEnd), trimmed.length);

  const matchLen = Math.max(0, safeEnd - safeStart);
  const budget = Math.max(0, maxLen - matchLen);
  const beforeBudget = Math.floor(budget / 3);
  const afterBudget = budget - beforeBudget;

  const winStart = Math.max(0, safeStart - beforeBudget);
  const winEnd = Math.min(trimmed.length, safeEnd + afterBudget);

  let result = trimmed.slice(winStart, winEnd);
  if (winStart > 0) {
    result = "…" + result;
  }
  if (winEnd < trimmed.length) {
    result = result + "…";
  }

  return result;
}

/**
 * Format file suffix with frecency and git status (clean status is suppressed)
 */
export function formatFileSuffix(gitStatus?: GitFileStatus, frecencyTag?: string): string {
  const parts: string[] = [];
  if (frecencyTag) {
    parts.push(frecencyTag);
  }
  if (gitStatus && gitStatus !== "deleted") {
    parts.push(`git:${gitStatus}`);
  }
  return parts.length > 0 ? ` [${parts.join(" ")}]` : "";
}

/**
 * Format find results into clean, token-efficient text for the model
 */
export function formatFindOutput(
  items: FindResultItem[],
  totalMatched: number,
  cursor?: string,
  type: "file" | "directory" = "file",
  plainPaths = false,
): string {
  const noun = type === "directory" ? "directories" : "files";
  if (items.length === 0) {
    return `No matching ${noun} found.`;
  }

  const lines: string[] = [];
  for (const item of items) {
    const suffix =
      type === "directory"
        ? (item.relativePath === "." || plainPaths ? "" : "/")
        : (plainPaths ? "" : formatFileSuffix(item.gitStatus, item.frecencyTag));
    lines.push(`${item.relativePath}${suffix}`);
  }

  let output = lines.join("\n");
  const notices: string[] = [];

  if (totalMatched > items.length) {
    notices.push(`Showing ${items.length} of ${totalMatched} ${noun}`);
  }
  if (cursor) {
    notices.push(`use cursor="${cursor}" for next page`);
  }

  if (notices.length > 0) {
    output += `\n\n[${notices.join(". ")}]`;
  }

  return output;
}

/**
 * Format grep / multiGrep results into compact, definition-first text
 */
export function formatGrepOutput(
  matches: SearchMatch[],
  totalMatched: number,
  cursor?: string,
  scanTruncated = false
): string {
  if (matches.length === 0) {
    return "No matches found.";
  }

  const lines: string[] = [];

  // Suggestion: if there is a primary definition found, suggest reading it
  const defMatch = matches.find((m) => m.isDefinition);
  if (defMatch) {
    lines.push(`→ Read ${defMatch.filePath} [def]`);
  } else if (matches.length > 0 && matches[0]) {
    lines.push(`→ Read ${matches[0].filePath} (best match)`);
  }

  // Group matches by file
  const byFile = new Map<string, SearchMatch[]>();
  for (const m of matches) {
    const list = byFile.get(m.filePath) || [];
    list.push(m);
    byFile.set(m.filePath, list);
  }

  let totalChars = lines.join("\n").length;
  let matchesShown = 0;
  let hitCharLimit = false;

  for (const [filePath, fileMatches] of byFile) {
    if (totalChars >= MAX_OUTPUT_CHARS) {
      hitCharLimit = true;
      break;
    }

    const fileHeader = `\n${filePath}:`;
    lines.push(fileHeader);
    totalChars += fileHeader.length;

    for (const m of fileMatches) {
      if (totalChars >= MAX_OUTPUT_CHARS) {
        hitCharLimit = true;
        break;
      }

      // Truncate line around match
      const truncated = truncateLineAroundMatch(m.lineContent, m.matchStart, m.matchEnd);
      const tag = m.isDefinition ? " [def]" : m.isImport ? " [import]" : "";
      const patTag = m.pattern ? ` (${m.pattern})` : "";
      const matchLine = `  ${m.lineNumber}: ${truncated}${tag}${patTag}`;

      lines.push(matchLine);
      totalChars += matchLine.length;
      matchesShown++;

      // Include context lines if present
      if (m.contextBefore && m.contextBefore.length > 0) {
        // Only if within character budget
        for (let c = 0; c < m.contextBefore.length; c++) {
          const cLine = `  - ${m.contextBefore[c].trim()}`;
          if (totalChars + cLine.length < MAX_OUTPUT_CHARS) {
            lines.push(cLine);
            totalChars += cLine.length;
          }
        }
      }
      if (m.contextAfter && m.contextAfter.length > 0) {
        for (let c = 0; c < m.contextAfter.length; c++) {
          const cLine = `  + ${m.contextAfter[c].trim()}`;
          if (totalChars + cLine.length < MAX_OUTPUT_CHARS) {
            lines.push(cLine);
            totalChars += cLine.length;
          }
        }
      }
    }
  }

  const notices: string[] = [];
  if (scanTruncated) {
    notices.push(`${matchesShown} of at least ${totalMatched} matches shown (scan cap reached; narrow the pattern)`);
  } else if (totalMatched > matchesShown || hitCharLimit) {
    notices.push(`${matchesShown}/${totalMatched} matches shown`);
  }
  if (cursor) {
    notices.push(`use cursor="${cursor}" for next page`);
  }

  let output = lines.join("\n");
  if (notices.length > 0) {
    output += `\n\n[${notices.join(". ")}]`;
  }

  return output.trim();
}

/**
 * Format `-l` (`--files-with-matches`) or `--files-without-match` output as clean file paths with optional pagination notice.
 */
export function formatGrepFilesOutput(
  files: SearchMatch[],
  totalFiles: number,
  cursor?: string,
  withoutMatch = false,
  plainPaths = false,
): string {
  if (files.length === 0) {
    return withoutMatch ? "No files without matches found." : "No matching files found.";
  }

  const lines = files.map((f) => `${f.filePath}${!plainPaths && f.isDefinition ? " [def]" : ""}`);
  const notices: string[] = [];
  if (totalFiles > files.length) {
    const noun = withoutMatch ? "files without matches" : "matching files";
    notices.push(`Showing ${files.length} of ${totalFiles} ${noun}`);
  }
  if (cursor) {
    notices.push(`use cursor="${cursor}" for next page`);
  }

  let output = lines.join("\n");
  if (notices.length > 0) {
    output += `\n\n[${notices.join(". ")}]`;
  }
  return output;
}

/**
 * Format `-c` (`--count`) output as per-file match counts with total summary.
 */
export function formatGrepCountsOutput(
  fileCounts: FileCountItem[],
  totalFiles: number,
  totalMatches: number,
  cursor?: string
): string {
  if (fileCounts.length === 0) {
    return "No matches found.";
  }

  const lines = fileCounts.map((item) => `${item.filePath}: ${item.count}`);
  const notices: string[] = [`${totalMatches} total matches across ${totalFiles} files`];
  if (totalFiles > fileCounts.length) {
    notices.unshift(`Showing ${fileCounts.length} of ${totalFiles} files`);
  }
  if (cursor) {
    notices.push(`use cursor="${cursor}" for next page`);
  }

  return `${lines.join("\n")}\n\n[${notices.join(". ")}]`;
}

const TRAILING_FOOTER_RE = /\n\n\[([^\n\]]+)\]\s*$/;
const SCOUT_CURSOR_PREFIX_RE = /^(?:SCOUT_CURSOR=(?:"[^"]*"|'[^']*'|\S+)\s+)+/;

/**
 * Strip leading `SCOUT_CURSOR=...` environment assignments from a shell command.
 */
export function stripScoutCursorPrefix(command: string): string {
  return command.replace(SCOUT_CURSOR_PREFIX_RE, "");
}

/**
 * Rewrite tool-style `use cursor="..." for next page` notices into runnable
 * `next page: SCOUT_CURSOR=<id> <command>` shell hints (or strip them when cold).
 */
export function formatCursorNoticeForShell(output: string, command: string, warm: boolean): string {
  if (!warm) {
    return output
      .replace(/\s*\.\s*use cursor="[^"]+" for next page/g, "")
      .replace(/\n*\[use cursor="[^"]+" for next page\]\s*$/g, "")
      .trimEnd();
  }
  const baseCommand = stripScoutCursorPrefix(command);
  return output.replace(/use cursor="([^"]+)" for next page/g, (_m, cursor: string) => {
    return `next page: SCOUT_CURSOR=${cursor} ${baseCommand}`;
  });
}

/**
 * Append subtle scout metadata tags to the trailing `[...]` footer,
 * merging with an existing pagination/summary footer when present.
 */
export function appendScoutFooter(
  output: string,
  leadingTags: readonly string[],
  trailingTags: readonly string[] = []
): string {
  const lead = leadingTags.filter(Boolean);
  const trail = trailingTags.filter(Boolean);
  const trimmed = output.trimEnd();
  const match = TRAILING_FOOTER_RE.exec(trimmed);

  if (match && match[1]) {
    const existing = match[1]
      .replace(/\. next page: /g, " · next page: ")
      .replace(/\. use cursor="/g, ' · use cursor="');
    const parts = [...lead, existing, ...trail];
    const prefix = trimmed.slice(0, match.index);
    return `${prefix}\n\n[${parts.join(" · ")}]`;
  }

  const parts = [...lead, ...trail];
  if (parts.length === 0) return trimmed;
  if (!trimmed) return `[${parts.join(" · ")}]`;
  return `${trimmed}\n\n[${parts.join(" · ")}]`;
}
