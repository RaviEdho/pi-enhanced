import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isGitShowBlobCommand } from "../compressor/command.js";
import { runFilterPipeline } from "../compressor/pipeline.js";
import { executeParsedSearch } from "./engine.js";
import { appendScoutFooter } from "./formatter.js";
import { parseSearchCommand, type ParsedSearchCommand } from "./search-command.js";
import { executeShellCommand } from "./shell-exec.js";

export type CompoundOp = "&&" | "||" | ";";

export type CompoundStep =
  | { kind: "cd"; dir: string; raw: string; op?: CompoundOp }
  | { kind: "scout"; parsed: ParsedSearchCommand; raw: string; op?: CompoundOp }
  | { kind: "shell"; raw: string; op?: CompoundOp };

export interface ParsedCompoundSearch {
  steps: CompoundStep[];
  pureSearch: boolean;
}

const UNSAFE_SHELL_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi",
  "for", "while", "until", "do", "done",
  "case", "esac", "function", "select", "time", "coproc", "!",
  "export", "unset", "set", "trap", "source", ".", "eval", "exec",
  "alias", "unalias", "pushd", "popd", "declare", "local", "readonly", "typeset",
]);

const PURE_SEPARATOR_BINS = new Set(["echo", "printf", "pwd", "true", ":"]);

const SAFE_INSPECTION_BINS = new Set([
  ...PURE_SEPARATOR_BINS,
  "ls", "dir", "vdir", "git", "which", "whereis", "type", "command",
  "wc", "head", "tail", "cat", "stat", "file", "readlink", "realpath",
  "basename", "dirname", "date", "uname", "id", "hostname", "test", "[",
]);

interface RawSegment {
  text: string;
  op?: CompoundOp;
}

/**
 * Split a compound command into raw top-level segments separated by `&&`, `||`, `;`, or `\n`.
 * Returns null on control-flow syntax, subshells, substitutions, heredocs, or stdout redirects.
 */
function splitCompoundSegments(rawCmd: string): RawSegment[] | null {
  const segments: RawSegment[] = [];
  let segStart = 0;
  let pendingOp: CompoundOp | undefined;
  let inSingle = false;
  let inDouble = false;

  const pushSegment = (endIdx: number, nextOp?: CompoundOp) => {
    const text = rawCmd.slice(segStart, endIdx).trim();
    if (!text) return false;
    segments.push({ text, op: pendingOp });
    pendingOp = nextOp;
    return true;
  };

  for (let i = 0; i < rawCmd.length; i++) {
    const ch = rawCmd[i];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "`" || (ch === "$" && (rawCmd[i + 1] === "(" || /[A-Za-z_{0-9]/.test(rawCmd[i + 1] ?? "")))) {
        return null;
      } else if (ch === "\\") {
        i++;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }

    if (ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return null;
    }
    if (ch === "$" && (rawCmd[i + 1] === "(" || rawCmd[i + 1] === "'" || /[A-Za-z_{0-9]/.test(rawCmd[i + 1] ?? ""))) {
      return null;
    }
    if (ch === "#" && (i === 0 || /\s/.test(rawCmd[i - 1]))) {
      return null;
    }

    if (ch === "<" || ch === ">") {
      const rest = rawCmd.slice(i);
      if (/^2>&1(?=$|\s|;|&|\|)/.test(rest) || /^1>&2(?=$|\s|;|&|\|)/.test(rest)) {
        i += 3;
        continue;
      }
      if (/^(?:2>|0?<)\s*\/dev\/null(?=$|\s|;|&|\|)/.test(rest)) {
        const m = rest.match(/^(?:2>|0?<)\s*\/dev\/null/)!;
        i += m[0].length - 1;
        continue;
      }
      // Allow single-digit fd prefix immediately before `2>/dev/null` or `2>&1`
      if ((ch === ">" || ch === "<") && i > 0 && (rawCmd[i - 1] === "2" || (ch === "<" && rawCmd[i - 1] === "0")) && (i === 1 || /\s/.test(rawCmd[i - 2]))) {
        const fdRest = rawCmd.slice(i - 1);
        if (/^2>&1(?=$|\s|;|&|\|)/.test(fdRest) || /^1>&2(?=$|\s|;|&|\|)/.test(fdRest)) {
          i += 2;
          continue;
        }
        const m = fdRest.match(/^(?:2>|0?<)\s*\/dev\/null/);
        if (m) {
          i += m[0].length - 2;
          continue;
        }
      }
      return null;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && rawCmd[i + 1] === "\n") i++;
      if (rawCmd.slice(segStart, i).trim()) {
        if (!pushSegment(i, ";")) return null;
      } else {
        // Ignore blank lines between segments
      }
      segStart = i + 1;
      continue;
    }

    if (ch === ";") {
      if (!pushSegment(i, ";")) return null;
      segStart = i + 1;
      continue;
    }

    if (ch === "&") {
      if (rawCmd[i + 1] === "&") {
        if (!pushSegment(i, "&&")) return null;
        i++;
        segStart = i + 1;
        continue;
      }
      return null;
    }

    if (ch === "|") {
      if (rawCmd[i + 1] === "|") {
        if (!pushSegment(i, "||")) return null;
        i++;
        segStart = i + 1;
      }
      // Single `|` stays inside the segment
      continue;
    }
  }

  if (inSingle || inDouble) return null;
  const tail = rawCmd.slice(segStart).trim();
  if (!tail) {
    if (segments.length === 0 || pendingOp === "&&" || pendingOp === "||") return null;
    return segments;
  }
  segments.push({ text: tail, op: pendingOp });
  return segments;
}

function splitSegmentLeadingWords(segment: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\") {
        if (i + 1 < segment.length) cur += segment[++i];
      } else cur += ch;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "\\") {
      if (i + 1 < segment.length) cur += segment[++i];
    } else if (/\s/.test(ch)) {
      if (cur) {
        words.push(cur);
        cur = "";
      }
    } else if (ch === "|") {
      break;
    } else {
      cur += ch;
    }
  }
  if (cur) words.push(cur);
  return words;
}

function parseSimpleCd(segment: string): string | null {
  const words = splitSegmentLeadingWords(segment);
  if (words[0] !== "cd" || segment.includes("|")) return null;
  let target: string | undefined;
  let endOpts = false;
  for (let i = 1; i < words.length; i++) {
    const a = words[i];
    if (!endOpts && a === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && (a === "-L" || a === "-P" || a === "-e")) continue;
    if (!endOpts && (a === "-" || a.startsWith("-"))) return null;
    if (target !== undefined) return null;
    target = a;
  }
  return target ?? "~";
}

function resolveDir(dir: string, currentCwd: string): string {
  if (dir === "~") return os.homedir();
  if (dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(2));
  return path.isAbsolute(dir) ? dir : path.resolve(currentCwd, dir);
}

function splitUnquotedPipes(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\") i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "|") {
      parts.push(segment.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(segment.slice(start));
  return parts;
}

function classifyShellSegment(segment: string): "unsafe" | "pure-sep" | "safe-inspect" {
  // Reject pipeline segments containing unsafe binaries
  const pipeParts = splitUnquotedPipes(segment);
  let primaryKind: "pure-sep" | "safe-inspect" = "pure-sep";

  for (let p = 0; p < pipeParts.length; p++) {
    const words = splitSegmentLeadingWords(pipeParts[p]);
    if (words.length === 0) return "unsafe";

    let idx = 0;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx])) idx++;
    if (idx >= words.length) return "unsafe"; // standalone assignment

    if (words[idx] === "env") {
      idx++;
      while (idx < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]) || words[idx].startsWith("-"))) idx++;
    }
    if (words[idx] === "command") {
      idx++;
      while (idx < words.length && words[idx].startsWith("-")) idx++;
    }
    if (idx >= words.length) return "unsafe";

    const bin = path.basename(words[idx]).toLowerCase();
    if (UNSAFE_SHELL_KEYWORDS.has(bin)) return "unsafe";
    if (p === 0 && isGitShowBlobCommand(pipeParts[p].trim())) return "unsafe";
    if (!SAFE_INSPECTION_BINS.has(bin)) return "unsafe";
    if (!PURE_SEPARATOR_BINS.has(bin)) primaryKind = "safe-inspect";
  }

  return primaryKind;
}

/**
 * Parse a compound shell command (`&&`, `;`, `||`, newlines) containing one or more
 * Scout-accelerated searches alongside safe `cd` or read-only inspection segments.
 * Single commands (or single `cd && search`) return null so `parseSearchCommand` handles them directly.
 */
export function parseCompoundSearch(
  rawCmd: string,
  baseCwd = process.cwd(),
  options: { allowMixed?: boolean } = {}
): ParsedCompoundSearch | null {
  const trimmed = rawCmd.trim();
  if (!trimmed) return null;

  // Single-search commands (including `cd <dir> && ...` and `... || true`) belong to parseSearchCommand.
  if (parseSearchCommand(trimmed, baseCwd)) return null;

  const rawSegments = splitCompoundSegments(trimmed);
  if (!rawSegments || rawSegments.length < 2) return null;

  const allowMixed = options.allowMixed ?? true;
  const steps: CompoundStep[] = [];
  let currentCwd = baseCwd;
  let scoutCount = 0;
  let pureSearch = true;

  for (const seg of rawSegments) {
    const cdDir = parseSimpleCd(seg.text);
    if (cdDir !== null) {
      const nextCwd = resolveDir(cdDir, currentCwd);
      if (!existsSync(nextCwd)) return null;
      currentCwd = nextCwd;
      steps.push({ kind: "cd", dir: cdDir, raw: seg.text, op: seg.op });
      continue;
    }

    const firstWord = splitSegmentLeadingWords(seg.text)[0];
    if (firstWord && UNSAFE_SHELL_KEYWORDS.has(firstWord)) {
      return null;
    }

    const parsedScout = parseSearchCommand(seg.text, currentCwd);
    if (parsedScout) {
      scoutCount++;
      steps.push({ kind: "scout", parsed: parsedScout, raw: seg.text, op: seg.op });
      continue;
    }

    const shellKind = classifyShellSegment(seg.text);
    if (shellKind === "unsafe") return null;
    if (shellKind === "safe-inspect") {
      if (!allowMixed) return null;
      pureSearch = false;
    }

    steps.push({ kind: "shell", raw: seg.text, op: seg.op });
  }

  if (scoutCount === 0) return null;
  return { steps, pureSearch };
}

/**
 * Execute a parsed compound search plan, respecting `cd`, `&&`, `||`, `;`,
 * and applying optional output compression to non-Scout inspection segments.
 */
export async function executeCompoundSearch(
  plan: ParsedCompoundSearch,
  baseCwd = process.cwd(),
  options: { skipCompressor?: boolean } = {}
): Promise<{ output: string; exitCode: number; scoutSegmentsExecuted: number }> {
  let currentCwd = baseCwd;
  let lastExitCode = 0;
  let scoutSegmentsExecuted = 0;
  const chunks: string[] = [];

  const compressorEnabled =
    !options.skipCompressor &&
    process.env.PI_COMPRESSOR_DISABLED !== "1" &&
    process.env.PI_FILTER_DISABLED !== "1";

  for (const step of plan.steps) {
    if (step.op === "&&" && lastExitCode !== 0) continue;
    if (step.op === "||" && lastExitCode === 0) continue;

    if (step.kind === "cd") {
      const nextCwd = resolveDir(step.dir, currentCwd);
      if (existsSync(nextCwd)) {
        currentCwd = nextCwd;
        lastExitCode = 0;
      } else {
        chunks.push(`cd: ${step.dir}: No such file or directory`);
        lastExitCode = 1;
      }
      continue;
    }

    if (step.kind === "scout") {
      const res = await executeParsedSearch(step.parsed, currentCwd);
      scoutSegmentsExecuted++;
      const totalMatched = Number(res.details?.totalMatched ?? 0);
      lastExitCode = step.parsed.type === "grep" && totalMatched === 0 ? 1 : 0;
      const body = res.output.trim();
      if (body) {
        chunks.push(body);
      }
      continue;
    }

    const { rawOutput, exitCode } = await executeShellCommand(step.raw, currentCwd, "ignore");
    lastExitCode = exitCode;
    let text = rawOutput.trimEnd();
    if (text && compressorEnabled) {
      const filtered = runFilterPipeline(step.raw, text, exitCode !== 0);
      if (filtered && filtered.text && filtered.savedBytes > 0) {
        text = filtered.text.trimEnd();
      }
    }
    if (text) {
      chunks.push(text);
    }
  }

  const combinedBody = chunks.join("\n\n");
  if (!combinedBody.trim()) {
    return {
      output: lastExitCode === 0 ? appendScoutFooter("", ["scout"]) : "",
      exitCode: lastExitCode,
      scoutSegmentsExecuted,
    };
  }

  return {
    output: appendScoutFooter(combinedBody, ["scout"]),
    exitCode: lastExitCode,
    scoutSegmentsExecuted,
  };
}
