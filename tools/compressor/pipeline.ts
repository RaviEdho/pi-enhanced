import { analyzeShellCommand, containsGitShowBlobCommand } from "./command.ts";
import { filterGitCommand } from "./parsers/git.ts";
import { filterLintCommand } from "./parsers/lint.ts";
import { filterSystemCommand } from "./parsers/system.ts";
import { filterTestCommand } from "./parsers/test.ts";
import { DECLARATIVE_RULES } from "./rules.ts";
import {
  collapseConsecutiveDuplicates,
  collapseEmptyLines,
  preCleanOutput,
  repairUtf16AsUtf8,
} from "./sanitizer.ts";
import type { DeclarativeRule, FilterResult, ParserResult } from "./types.ts";

/**
 * Normalizes parser output into a uniform text and lossy flag.
 */
function normalizeParserResult(res: ParserResult): { text: string; lossy: boolean; passthrough?: boolean } | null {
  if (res === null) return null;
  if (typeof res === "string") {
    return { text: res, lossy: false };
  }
  return { text: res.text, lossy: res.lossy ?? false, passthrough: res.passthrough };
}

export function formatRecallHint(id: string): string {
  return `full output: /recall ${id}`;
}

/**
 * Append a trailing `[compressor]` metadata footer matching Scout's footer style,
 * combining optional trailing tags (such as a recall hint) with ` · `.
 */
export function appendCompressorFooter(
  output: string,
  trailingTags: readonly string[] = []
): string {
  const parts = ["compressor", ...trailingTags.filter(Boolean)];
  const trimmed = output.trimEnd();
  if (!trimmed) return `[${parts.join(" · ")}]`;
  return `${trimmed}\n\n[${parts.join(" · ")}]`;
}

const LINT_COMMANDS = /^(?:tsc|eslint|biome|ruff check|oxlint|rubocop|golangci-lint|markdownlint|yamllint|hadolint|sqlfluff)\b/;
const LINE_SAFE_TEST_COMMANDS = /^(?:node test|(?:npm|pnpm|yarn|rake) test|vitest(?: run)?|jest|rspec|cargo test|go test)$/;
const PACKAGE_INSTALL_COMMANDS = /^(?:npm|pnpm|yarn|bun)\s+(?:install|add|i|ci|update|up)\b|^(?:pip|poetry|uv)\s+(?:install|add|sync)\b/;

/**
 * Line-level noise removal for compound commands whose segments are all recognized.
 * Never truncates, replaces with `onEmpty`, or runs stateful single-command parsers.
 */
function filterCompoundLines(
  segmentCommands: readonly string[],
  cleaned: string,
  isError: boolean
): { text: string; lossy: boolean } | null {
  const hasLint = segmentCommands.some((c) => LINT_COMMANDS.test(c));
  const hasLineSafeTest = segmentCommands.some((c) => LINE_SAFE_TEST_COMMANDS.test(c));
  const hasGit = segmentCommands.some((c) => c === "git" || c.startsWith("git "));
  const hasDocker = segmentCommands.some((c) => /^(?:docker|podman)\s+(?:compose|pull|build)\b/.test(c));
  const hasPkgInstall =
    !isError &&
    segmentCommands.some((c) => PACKAGE_INSTALL_COMMANDS.test(c)) &&
    !/\b(?:error|warning|warn|err|vulnerability|vulnerabilities|deprecated|security)\b/i.test(cleaned);

  const lines = cleaned.split("\n");
  const hasLintDiagnostics =
    hasLint &&
    lines.some(
      (line) =>
        /\b(?:error|warning) TS\d+:/.test(line) ||
        /\d+:\d+(?::|\s).*\b(?:error|warning|[A-Z]+\d+)\b/i.test(line) ||
        /[┌╭].*\d+:\d+/.test(line)
    );

  let inDiffChunk = false;
  const kept: string[] = [];

  for (const line of lines) {
    const t = line.trim();
    if (line.startsWith("diff --git ")) inDiffChunk = true;

    if (hasLintDiagnostics) {
      if (/^[│┃|]?\s*[\^~]+\s*$/.test(t) || /^[└┘┌┐╰╯─━]+$/.test(t)) continue;
    }

    if (hasLineSafeTest) {
      if (
        /^PASS\s/.test(t) ||
        /^[✓✔]\s/.test(t) ||
        /^(?:RUN|DEV)\s+v\d/.test(t) ||
        /^ok \d+ - /.test(t) ||
        /^test .+ \.\.\. (?:ok|ignored)$/.test(t) ||
        /^(?:=== (?:RUN|PAUSE|CONT)\s|--- (?:PASS|SKIP):)/.test(t)
      ) {
        continue;
      }
    }

    if (hasGit) {
      if (t.startsWith("hint:") || (t.startsWith("(") && (t.includes('use "git') || t.includes("commit -a")))) {
        continue;
      }
      if (
        inDiffChunk &&
        (/^(?:index [0-9a-f]+(\.\.[0-9a-f]+)?( \d+)?|similarity index \d+%|(?:old|new) mode \d+)$/i.test(line))
      ) {
        continue;
      }
    }

    if (hasDocker) {
      if (
        /^(?:Waiting|Pulling fs layer|Verifying Checksum|Download complete|Pull complete|Already exists)$/.test(t) ||
        /^[0-9a-f]{12}:\s+(?:Waiting|Pulling fs layer|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b/.test(t) ||
        /^(?:Downloading|Extracting)\s+\[[=>\s]+\]\s+[\d.]+/.test(t)
      ) {
        continue;
      }
    }

    if (hasPkgInstall) {
      if (
        /^(?:added|readded|removed|changed)\s+\d+\s+packages/i.test(t) ||
        /^audited\s+\d+\s+packages/i.test(t) ||
        /^Progress:/i.test(t) ||
        /^packages are looking for funding/i.test(t) ||
        /^Requirement already satisfied:/i.test(t) ||
        /^Using cached/i.test(t)
      ) {
        continue;
      }
    }

    kept.push(line);
  }

  if (kept.length === lines.length) return null;
  return { text: kept.join("\n"), lossy: true };
}

/** Runs output reduction; the delivered text including footer and recall must never grow. */
export function runFilterPipeline(
  command: string,
  rawOutput: string,
  isError: boolean
): FilterResult | null {
  if (containsGitShowBlobCommand(command)) {
    return null;
  }

  const originalBytes = Buffer.byteLength(rawOutput, "utf8");

  // Phase 1: Repair UTF-16-as-UTF-8 NUL artifacts, strip BOM/ANSI, and resolve CRs
  const repaired = repairUtf16AsUtf8(rawOutput);
  const hadUtf16Repair = repaired !== rawOutput;
  const cleaned = preCleanOutput(repaired);
  const analysis = analyzeShellCommand(command);
  const singleCommand = analysis.mode === "single" ? (analysis.filterCommand ?? "") : "";

  let parsed: { text: string; lossy: boolean; passthrough?: boolean } | null = null;
  let filterName = "generic";
  let isDeclarative = false;

  // Phase 2: Specialized ecosystem parsers (single command only)
  if (singleCommand) {
    parsed = isError ? null : normalizeParserResult(filterGitCommand(singleCommand, cleaned, isError));
    if (parsed?.passthrough) {
      return null;
    }
    if (parsed !== null) {
      filterName = "git";
    }

    if (parsed === null) {
      parsed = normalizeParserResult(filterTestCommand(singleCommand, cleaned, isError));
      if (parsed !== null) {
        filterName = "test";
      }
    }

    if (parsed === null) {
      parsed = normalizeParserResult(filterLintCommand(singleCommand, cleaned, isError));
      if (parsed !== null) {
        filterName = "lint";
      }
    }

    if (parsed === null) {
      parsed = normalizeParserResult(filterSystemCommand(singleCommand, cleaned, isError));
      if (parsed !== null) {
        filterName = "system";
      }
    }

    // Phase 3: Declarative rules table
    if (parsed === null && !isError) {
      for (const rule of DECLARATIVE_RULES) {
        if (rule.matchCommand.test(singleCommand)) {
          parsed = applyDeclarativeRule(rule, cleaned, { disableOnEmpty: Boolean(analysis.hasDisplayPipe) });
          filterName = rule.name;
          isDeclarative = true;
          break;
        }
      }
    }
  } else if (analysis.mode === "compound" && analysis.allSegmentsRecognized && analysis.segmentCommands?.length) {
    const compoundFiltered = filterCompoundLines(analysis.segmentCommands, cleaned, isError);
    if (compoundFiltered !== null) {
      const lines = compoundFiltered.text.split("\n");
      const finalText =
        lines.length > 8
          ? collapseEmptyLines(collapseConsecutiveDuplicates(lines)).join("\n")
          : compoundFiltered.text;
      parsed = { text: finalText, lossy: compoundFiltered.lossy };
      filterName = "compound";
    }
  }

  // Phase 4: Fallback generic deduplication (only on >8 lines to avoid
  // tracking trivial ANSI/whitespace cleanup as deduplication).
  if (parsed === null) {
    const lines = cleaned.split("\n");
    if (lines.length > 8) {
      const deduped = collapseConsecutiveDuplicates(lines);
      const compacted = collapseEmptyLines(deduped);
      const compactedText = compacted.join("\n");
      if (compactedText !== cleaned) {
        parsed = { text: compactedText, lossy: false };
        filterName = "dedup";
      }
    }
  }

  // If UTF-16-as-UTF-8 repair stripped NUL artifacts (e.g. `wsl.exe`) and no
  // downstream parser or dedup rewrote the output, still deliver the repaired
  // text rather than falling back to the raw NUL-interleaved string.
  // Keep lossy: false — stripping encoding-artifact NULs is repair, not truncation.
  if (parsed === null && hadUtf16Repair) {
    parsed = { text: cleaned, lossy: false };
    filterName = "utf16-repair";
  }

  // If no parser matched or the output was unchanged, pass through
  if (parsed === null || parsed.text === rawOutput) {
    return null;
  }

  const filteredText = parsed.text;
  // Specialized parsers can discard details even without hitting a line cap.
  // Conservatively expose recall for semantic rewrites, while trusting
  // declarative rules' own lossy tracking and keeping dedup lossless.
  parsed.lossy ||= filterName !== "dedup" && !isDeclarative && filteredText !== cleaned;
  const delivered = appendCompressorFooter(
    filteredText,
    parsed.lossy ? [formatRecallHint("00000000")] : []
  );
  const filteredBytes = Buffer.byteLength(filteredText, "utf8");
  const allowUtf16RepairGrowth = filterName === "utf16-repair" && filteredBytes < originalBytes;
  if (
    !allowUtf16RepairGrowth &&
    (Buffer.byteLength(delivered, "utf8") >= originalBytes ||
      Math.ceil(delivered.length / 4) > Math.ceil(rawOutput.length / 4))
  ) {
    return null;
  }
  const savedBytes = originalBytes - filteredBytes;

  return {
    text: filteredText,
    originalBytes,
    filteredBytes,
    savedBytes,
    filterName,
    lossy: parsed.lossy,
  };
}

function applyDeclarativeRule(
  rule: DeclarativeRule,
  text: string,
  options: { disableOnEmpty?: boolean } = {}
): { text: string; lossy: boolean } {
  // A successful exit does not imply there are no security/deprecation reports
  // or warnings. Never truncate their following explanation or remediation.
  if (/\b(?:error|warning|warn|err|vulnerability|vulnerabilities|deprecated|security)\b/i.test(text)) {
    return { text, lossy: false };
  }
  let lines = text.split("\n");
  let lossy = false;

  const beforeFilterCount = lines.length;

  if (rule.stripLinesMatching) {
    lines = lines.filter((line) => {
      return !rule.stripLinesMatching!.some((regex) => regex.test(line));
    });
  }

  if (rule.keepLinesMatching) {
    lines = lines.filter((line) => {
      return rule.keepLinesMatching!.some((regex) => regex.test(line));
    });
  }

  if (lines.length !== beforeFilterCount) {
    lossy = true;
  }

  if (rule.maxLines && lines.length > rule.maxLines) {
    lossy = true;
    const head = lines.slice(0, rule.maxLines);
    head.push(`... and ${lines.length - rule.maxLines} more lines`);
    lines = head;
  }

  const result = lines.join("\n").trim();
  if (result.length === 0 && rule.onEmpty && !options.disableOnEmpty) {
    return { text: rule.onEmpty, lossy };
  }

  return { text: result, lossy };
}
