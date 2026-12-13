// ANSI escape regex matching colors, styles, cursor movements, and OSC strings
const ANSI_REGEX =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;

// Matches >=3 consecutive alternating non-NUL/NUL pairs (UTF-16LE or UTF-16BE
// text decoded as UTF-8, e.g. `wsl.exe` stdout through a UTF-8 TextDecoder).
const STRONG_UTF16_RUN_REGEX = /(?:[^\0]\0){3,}|(?:\0[^\0]){3,}/;
// Matches short pure alternating-NUL lines (e.g. a UTF-16LE blank line `\0\r\0`
// or 1-char line `\02\0\r\0`) that accompany other UTF-16 lines.
const SHORT_UTF16_LINE_REGEX = /^(?:\0?(?:[^\0]\0)+|(?:\0[^\0]){2,})$/;

function isStrongUtf16Line(line: string): boolean {
  if (!line.includes("\0") || !STRONG_UTF16_RUN_REGEX.test(line)) {
    return false;
  }
  // Guard against binary blobs padded with long runs of consecutive NULs:
  // in UTF-16 text, most NULs are isolated single bytes separating characters.
  let totalNuls = 0;
  let isolatedNuls = 0;
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) !== 0) continue;
    totalNuls++;
    const prevIsNul = i > 0 && line.charCodeAt(i - 1) === 0;
    const nextIsNul = i + 1 < line.length && line.charCodeAt(i + 1) === 0;
    if (!prevIsNul && !nextIsNul) {
      isolatedNuls++;
    }
  }
  return isolatedNuls * 2 >= totalNuls;
}

function hasVisibleText(value: string): boolean {
  const stripped = value.includes("\0") ? value.replaceAll("\0", "") : value;
  return stripped.trim().length > 0;
}

/**
 * Repairs text that originated as UTF-16LE/BE bytes decoded as UTF-8 (most
 * commonly `wsl.exe` on Windows routed through a UTF-8 TextDecoder).
 *
 * Operates per line so mixed UTF-8 + UTF-16 output (e.g. `echo ...; wsl ...`)
 * is repaired regardless of size ratio, while sparse-NUL outputs such as
 * `git ls-files -z` pass through untouched.
 *
 * Limitation: because upstream UTF-8 decoding discards original non-ASCII /
 * non-BMP byte values before extensions see the string, NUL-stripping recovers
 * ASCII text rather than performing lossless UTF-16 transcoding.
 */
export function repairUtf16AsUtf8(text: string): string {
  if (!text.includes("\0")) return text;

  const lines = text.split("\n");
  const isUtf16 = lines.map(isStrongUtf16Line);

  let anyStrong = isUtf16.some(Boolean);
  if (!anyStrong) {
    let shortCount = 0;
    for (let i = 0; i < lines.length; i++) {
      if (SHORT_UTF16_LINE_REGEX.test(lines[i])) {
        shortCount++;
      }
    }
    if (shortCount >= 2) {
      for (let i = 0; i < lines.length; i++) {
        if (SHORT_UTF16_LINE_REGEX.test(lines[i])) {
          isUtf16[i] = true;
          anyStrong = true;
        }
      }
    }
  }

  if (!anyStrong) return text;

  // Propagate across short adjacent UTF-16 lines (e.g. blank `\0\r\0`, single-
  // char `\02\0\r\0`, or LF-only empty `\0` lines inside a UTF-16LE block).
  for (let i = 1; i < lines.length; i++) {
    if (isUtf16[i] || !isUtf16[i - 1]) continue;
    if (
      SHORT_UTF16_LINE_REGEX.test(lines[i]) ||
      (lines[i] === "\0" && lines[i - 1].endsWith("\0"))
    ) {
      isUtf16[i] = true;
    }
  }
  for (let i = lines.length - 2; i >= 0; i--) {
    if (isUtf16[i] || !isUtf16[i + 1]) continue;
    if (SHORT_UTF16_LINE_REGEX.test(lines[i])) {
      isUtf16[i] = true;
    }
  }

  let changed = false;
  const repaired = lines.map((line, i) => {
    if (isUtf16[i]) {
      changed = true;
      return line.replaceAll("\0", "");
    }
    // UTF-16LE newlines (`0a 00`) decode as `\n\0`, leaving a single leading
    // NUL on the line right after a UTF-16LE block (e.g. `\0---`, `\0world`).
    if (
      i > 0 &&
      isUtf16[i - 1] &&
      lines[i - 1].endsWith("\0") &&
      line.startsWith("\0") &&
      !line.startsWith("\0\0")
    ) {
      changed = true;
      return line.slice(1);
    }
    return line;
  });

  return changed ? repaired.join("\n") : text;
}

/**
 * Strips ANSI terminal escape sequences.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

/**
 * Handles terminal carriage returns (\r) which are commonly used for in-place
 * progress bar overwrites (e.g. `10%\r20%\r100%`).
 */
export function resolveCarriageReturns(text: string): string {
  const lines = text.split("\n");
  const resolved = lines.map((line) => {
    if (!line.includes("\r")) return line;
    const segments = line.split("\r").filter(hasVisibleText);
    return segments.length > 0 ? segments[segments.length - 1] : "";
  });
  return resolved.join("\n");
}

/**
 * Collapses consecutive identical lines to reduce repetitive logs.
 * Example:
 *   [info] processing...
 *   [info] processing...
 *   [info] processing...
 * becomes:
 *   [info] processing...
 *     ↳ [repeated 3 times]
 */
export function collapseConsecutiveDuplicates(lines: string[]): string[] {
  if (lines.length <= 2) return lines;

  const result: string[] = [];
  let prevLine: string | null = null;
  let repeatCount = 0;

  for (const line of lines) {
    if (prevLine !== null && line === prevLine && hasVisibleText(line)) {
      repeatCount++;
    } else {
      if (repeatCount > 1) {
        result.push(`  ↳ [repeated ${repeatCount} times]`);
      }
      result.push(line);
      prevLine = line;
      repeatCount = 1;
    }
  }

  if (repeatCount > 1) {
    result.push(`  ↳ [repeated ${repeatCount} times]`);
  }

  return result;
}

/**
 * Collapses multiple consecutive empty lines into a single empty line.
 */
export function collapseEmptyLines(lines: string[]): string[] {
  const result: string[] = [];
  let wasEmpty = false;

  for (const line of lines) {
    const isEmpty = line.trim().length === 0;
    if (isEmpty) {
      if (!wasEmpty) {
        result.push("");
        wasEmpty = true;
      }
    } else {
      result.push(line);
      wasEmpty = false;
    }
  }

  return result;
}

/**
 * Basic universal pre-cleaner applied before specialized parsing.
 */
export function preCleanOutput(text: string): string {
  let cleaned = repairUtf16AsUtf8(text);
  if (cleaned.charCodeAt(0) === 0xfeff) {
    cleaned = cleaned.slice(1);
  }
  cleaned = stripAnsi(cleaned);
  cleaned = resolveCarriageReturns(cleaned);
  return cleaned;
}
