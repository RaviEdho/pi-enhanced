import { getFilterCommand, isGitShowBlobCommand } from "./command.js";
import { filterGitCommand } from "./parsers/git.js";
import { filterLintCommand } from "./parsers/lint.js";
import { filterSystemCommand } from "./parsers/system.js";
import { filterTestCommand } from "./parsers/test.js";
import { DECLARATIVE_RULES } from "./rules.js";
import {
  collapseConsecutiveDuplicates,
  collapseEmptyLines,
  preCleanOutput,
  repairUtf16AsUtf8,
} from "./sanitizer.js";
import type { DeclarativeRule, FilterResult, ParserResult } from "./types.js";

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

/** Runs output reduction; the delivered text including footer and recall must never grow. */
export function runFilterPipeline(
  command: string,
  rawOutput: string,
  isError: boolean
): FilterResult | null {
  if (isGitShowBlobCommand(command)) {
    return null;
  }

  const originalBytes = Buffer.byteLength(rawOutput, "utf8");

  // Phase 1: Repair UTF-16-as-UTF-8 NUL artifacts, strip BOM/ANSI, and resolve CRs
  const repaired = repairUtf16AsUtf8(rawOutput);
  const hadUtf16Repair = repaired !== rawOutput;
  const cleaned = preCleanOutput(repaired);
  const filterCommand = getFilterCommand(command);
  // Unknown, chained, piped, redirected, or script commands only get generic
  // cleanup: their combined output cannot safely be attributed to one parser.
  command = filterCommand ?? "";

  let parsed: { text: string; lossy: boolean; passthrough?: boolean } | null = null;
  let filterName = "generic";
  let isDeclarative = false;

  // Phase 2: Specialized ecosystem parsers
  parsed = isError ? null : normalizeParserResult(filterGitCommand(command, cleaned, isError));
  if (parsed?.passthrough) {
    return null;
  }
  if (parsed !== null) {
    filterName = "git";
  }

  if (parsed === null) {
    parsed = normalizeParserResult(filterTestCommand(command, cleaned, isError));
    if (parsed !== null) {
      filterName = "test";
    }
  }

  if (parsed === null) {
    parsed = normalizeParserResult(filterLintCommand(command, cleaned, isError));
    if (parsed !== null) {
      filterName = "lint";
    }
  }

  if (parsed === null) {
    parsed = normalizeParserResult(filterSystemCommand(command, cleaned, isError));
    if (parsed !== null) {
      filterName = "system";
    }
  }

  // Phase 3: Declarative rules table
  if (parsed === null && !isError) {
    for (const rule of DECLARATIVE_RULES) {
      if (rule.matchCommand.test(command)) {
        parsed = applyDeclarativeRule(rule, cleaned);
        filterName = rule.name;
        isDeclarative = true;
        break;
      }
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

function applyDeclarativeRule(rule: DeclarativeRule, text: string): { text: string; lossy: boolean } {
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
  if (result.length === 0 && rule.onEmpty) {
    return { text: rule.onEmpty, lossy };
  }

  return { text: result, lossy };
}
