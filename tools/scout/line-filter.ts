import type { GrepOutputMode, LineFilterSpec } from "./types.ts";

export type CompiledLineFilter = (lineText: string) => boolean;

/**
 * Compile downstream `| grep` / `| grep -v` / `| rg` pipe stages into a single predicate
 * evaluated against formatted output lines (`path:line:content` or `path`).
 */
export function compileLineFilters(filters?: readonly LineFilterSpec[]): CompiledLineFilter | undefined {
  if (!filters || filters.length === 0) return undefined;
  const predicates = filters.map((f) => {
    if (f.literal) {
      const needle = f.ignoreCase ? f.pattern.toLowerCase() : f.pattern;
      return (text: string) => {
        const hay = f.ignoreCase ? text.toLowerCase() : text;
        const matched = hay.includes(needle);
        return f.invert ? !matched : matched;
      };
    }
    const regex = new RegExp(f.pattern, f.ignoreCase ? "i" : "");
    return (text: string) => {
      const matched = regex.test(text);
      return f.invert ? !matched : matched;
    };
  });
  return (text: string) => predicates.every((pred) => pred(text));
}

export function formatLineForFilter(
  filePath: string,
  lineNumber: number,
  lineContent: string,
  outputMode: GrepOutputMode
): string {
  if (outputMode === "files" || outputMode === "filesWithoutMatch") {
    return filePath;
  }
  return `${filePath}:${lineNumber}:${lineContent}`;
}
