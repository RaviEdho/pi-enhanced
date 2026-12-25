import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { classifyLine } from "./classifier.ts";
import { matchesDepthRange, parseQueryConstraints, scoreFindPath } from "./matcher.ts";
import { TopK } from "./ranking.ts";
import { compileLineFilters, formatLineForFilter, type CompiledLineFilter } from "./line-filter.ts";
import type { FileCountItem, FindResultItem, GlobConstraint, GrepOutputMode, LineFilterSpec, SearchMatch, SearchQueryConstraints } from "./types.ts";
import { DEFAULT_IGNORED_DIRS, isHiddenDirectory, readScoutVisibilitySettings } from "./visibility.ts";

const execFileAsync = promisify(execFile);

/**
 * Expand leading ~ or relative path against working directory
 */
export function resolveTargetPath(rawPath: string, cwd: string): string {
  let p = rawPath.trim();
  if (p === "~" || p.startsWith("~/")) {
    p = path.join(os.homedir(), p.slice(1));
  } else if (!path.isAbsolute(p)) {
    p = path.resolve(cwd, p);
  }
  return p;
}

/**
 * Clean path for display: use ~/ if within home, or relative to cwd if within cwd
 */
export function formatDisplayPath(absPath: string, cwd: string): string {
  const home = os.homedir();
  const normalizedAbs = absPath.replace(/\\/g, "/");
  const normalizedCwd = cwd.replace(/\\/g, "/");
  const normalizedHome = home.replace(/\\/g, "/");

  if (normalizedAbs === normalizedCwd) {
    return ".";
  }
  if (normalizedAbs.startsWith(normalizedCwd + "/")) {
    return path.relative(cwd, absPath).replace(/\\/g, "/");
  }
  if (normalizedAbs === normalizedHome) {
    return "~";
  }
  if (normalizedAbs.startsWith(normalizedHome + "/")) {
    return "~/" + path.relative(home, absPath).replace(/\\/g, "/");
  }
  return normalizedAbs;
}

interface RawLineItem {
  type: "match" | "context";
  filePath: string;
  lineNumber: number;
  content: string;
}

function parseRawGrepOutput(rawOutput: string, cwd: string): RawLineItem[] {
  const lines = rawOutput.split(/\r?\n/);
  const items: RawLineItem[] = [];

  for (const line of lines) {
    if (!line || line === "--") continue;

    const match = line.match(/^(.*?):(\d+):(.*)$/);
    if (match) {
      const lineNum = parseInt(match[2], 10);
      if (!isNaN(lineNum)) {
        items.push({
          type: "match",
          filePath: formatDisplayPath(match[1], cwd),
          lineNumber: lineNum,
          content: match[3],
        });
        continue;
      }
    }

    const ctxMatch = line.match(/^(.*?)-(\d+)-(.*)$/);
    if (ctxMatch) {
      const lineNum = parseInt(ctxMatch[2], 10);
      if (!isNaN(lineNum)) {
        items.push({
          type: "context",
          filePath: formatDisplayPath(ctxMatch[1], cwd),
          lineNumber: lineNum,
          content: ctxMatch[3],
        });
      }
    }
  }

  return items;
}

export interface ExternalGrepOptions {
  path?: string;
  paths?: readonly string[];
  glob?: string;
  globs?: readonly string[];
  globConstraints?: readonly GlobConstraint[];
  ignoreCase?: boolean;
  literal?: boolean;
  wordRegexp?: boolean;
  lineRegexp?: boolean;
  context?: number;
  contextBefore?: number;
  contextAfter?: number;
  limit?: number;
  offset?: number;
  maxDepth?: number;
  maxPerFile?: number;
  outputMode?: GrepOutputMode;
  excludeHidden?: boolean;
  lineFilters?: readonly LineFilterSpec[];
}

function appendContextArgs(args: string[], before: number, after: number): void {
  if (before > 0 && before === after) {
    args.push("-C", String(before));
    return;
  }
  if (before > 0) args.push("-B", String(before));
  if (after > 0) args.push("-A", String(after));
}

function collectRawContext(
  rawItems: readonly RawLineItem[],
  index: number,
  before: number,
  after: number
): { contextBefore: string[]; contextAfter: string[] } {
  const item = rawItems[index];
  const contextBefore: string[] = [];
  const contextAfter: string[] = [];

  if (before > 0) {
    for (let j = index - 1; j >= 0; j--) {
      const prev = rawItems[j];
      if (prev.filePath !== item.filePath || prev.type !== "context") break;
      if (item.lineNumber - prev.lineNumber <= before && item.lineNumber > prev.lineNumber) {
        contextBefore.unshift(prev.content);
      } else {
        break;
      }
    }
  }

  if (after > 0) {
    for (let j = index + 1; j < rawItems.length; j++) {
      const next = rawItems[j];
      if (next.filePath !== item.filePath || next.type !== "context") break;
      if (next.lineNumber - item.lineNumber <= after && next.lineNumber > item.lineNumber) {
        contextAfter.push(next.content);
      } else {
        break;
      }
    }
  }

  return { contextBefore, contextAfter };
}

function parseExternalFilesList(
  rawOutput: string,
  cwd: string,
  offset: number,
  limit: number,
  lineFilter?: CompiledLineFilter
): { matches: SearchMatch[]; totalMatched: number } {
  const seen = new Set<string>();
  const files: SearchMatch[] = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const displayPath = formatDisplayPath(trimmed, cwd);
    if (lineFilter && !lineFilter(displayPath)) continue;
    if (seen.has(displayPath)) continue;
    seen.add(displayPath);
    files.push({
      filePath: displayPath,
      lineNumber: 1,
      lineContent: "",
      isDefinition: false,
      isImport: false,
      matchStart: 0,
      matchEnd: 0,
    });
  }
  return { matches: files.slice(offset, offset + limit), totalMatched: files.length };
}

function parseExternalCountsList(
  rawOutput: string,
  cwd: string,
  offset: number,
  limit: number
): { matches: SearchMatch[]; totalMatched: number; fileCounts: FileCountItem[]; totalFiles: number } {
  const counts: FileCountItem[] = [];
  let totalMatched = 0;
  for (const line of rawOutput.split(/\r?\n/)) {
    const m = line.match(/^(.*):(\d+)$/);
    if (!m) continue;
    const count = parseInt(m[2], 10);
    if (isNaN(count) || count <= 0) continue;
    totalMatched += count;
    counts.push({ filePath: formatDisplayPath(m[1], cwd), count });
  }
  counts.sort((a, b) => b.count - a.count);
  return {
    matches: [],
    totalMatched,
    fileCounts: counts.slice(offset, offset + limit),
    totalFiles: counts.length,
  };
}

function resolveTargetDirs(pathOpt: string | undefined, pathsOpt: readonly string[] | undefined, cwd: string): string[] {
  const raw = pathsOpt?.length ? pathsOpt : [pathOpt || cwd];
  return raw.map((p) => resolveTargetPath(p, cwd));
}

function appendRgGlobs(
  rgArgs: string[],
  globOpt: string | undefined,
  globsOpt: readonly string[] | undefined,
  globConstraintsOpt?: readonly GlobConstraint[]
): void {
  if (globConstraintsOpt?.length) {
    for (const g of globConstraintsOpt) {
      const pat = g.pattern.trim();
      if (pat) rgArgs.push(g.ignoreCase ? "--iglob" : "-g", pat);
    }
    return;
  }
  const globs = globsOpt?.length ? globsOpt : globOpt ? [globOpt] : [];
  for (const g of globs) {
    if (g.trim()) rgArgs.push("-g", g.trim());
  }
}

function appendGrepGlobs(grepArgs: string[], globOpt: string | undefined, globsOpt: readonly string[] | undefined): void {
  const globs = globsOpt?.length ? globsOpt : globOpt ? [globOpt] : [];
  for (const raw of globs) {
    const g = raw.trim();
    if (!g) continue;
    if (g.startsWith("!")) {
      grepArgs.push(`--exclude=${g.slice(1)}`);
    } else {
      grepArgs.push(`--include=${g}`);
    }
  }
}

/**
 * Execute ripgrep (or fallback to grep) on an external or unindexed directory
 * and return parsed SearchMatch items formatted for the FFF pipeline.
 */
export async function externalGrep(
  pattern: string,
  options: ExternalGrepOptions,
  cwd: string
): Promise<{ matches: SearchMatch[]; totalMatched: number; fileCounts?: FileCountItem[]; totalFiles?: number }> {
  const outputMode = options.outputMode ?? "matches";
  const targetDirs = resolveTargetDirs(options.path, options.paths, cwd);
  const limit = options.limit ?? 40;
  const offset = options.offset ?? 0;
  const contextBeforeLines = outputMode === "matches" ? Math.max(0, options.contextBefore ?? options.context ?? 0) : 0;
  const contextAfterLines = outputMode === "matches" ? Math.max(0, options.contextAfter ?? options.context ?? 0) : 0;

  // Build ripgrep arguments
  const rgArgs = [
    ...(outputMode === "files"
      ? ["-l"]
      : outputMode === "filesWithoutMatch"
        ? ["--files-without-match"]
        : outputMode === "count"
          ? ["--count", "--with-filename"]
          : ["--line-number", "--no-heading", "-H", "--max-columns=500", "--max-columns-preview"]),
    "--color=never",
    "--no-ignore",
    ...(options.excludeHidden ? [] : ["--hidden"]),
    "-g", "!.git/*",
  ];

  if (options.ignoreCase === true) {
    rgArgs.push("-i");
  } else if (options.ignoreCase === false) {
    rgArgs.push("-s");
  } else {
    rgArgs.push("-S");
  }

  if (options.literal) {
    rgArgs.push("-F");
  }
  if (options.wordRegexp) {
    rgArgs.push("-w");
  }
  if (options.lineRegexp) {
    rgArgs.push("-x");
  }

  if (options.maxDepth !== undefined) {
    rgArgs.push(`--max-depth=${options.maxDepth}`);
  }
  if (options.maxPerFile !== undefined && outputMode !== "filesWithoutMatch") {
    rgArgs.push(`--max-count=${options.maxPerFile}`);
  }

  appendRgGlobs(rgArgs, options.glob, options.globs, options.globConstraints);

  appendContextArgs(rgArgs, contextBeforeLines, contextAfterLines);

  rgArgs.push("-e", pattern, "--", ...targetDirs);

  let rawOutput = "";
  try {
    const { stdout } = await execFileAsync("rg", rgArgs, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 10000,
    });
    rawOutput = stdout;
  } catch (err: any) {
    if (err && typeof err.stdout === "string" && err.stdout.length > 0) {
      rawOutput = err.stdout;
    } else if (err.code === 1) {
      return outputMode === "count"
        ? { matches: [], totalMatched: 0, fileCounts: [], totalFiles: 0 }
        : { matches: [], totalMatched: 0 };
    } else {
      if (options.maxDepth !== undefined || options.globConstraints?.some((g) => g.ignoreCase)) {
        throw err;
      }
      // Fallback to standard grep if rg is missing or errored without stdout
      try {
        const grepArgs =
          outputMode === "files"
            ? ["-rl", "-I"]
            : outputMode === "filesWithoutMatch"
              ? ["-rL", "-I"]
              : outputMode === "count"
                ? ["-rc", "-H", "-I"]
                : ["-rn", "-H", "-I"];
        if (options.ignoreCase) grepArgs.push("-i");
        if (options.literal) grepArgs.push("-F");
        if (options.wordRegexp) grepArgs.push("-w");
        if (options.lineRegexp) grepArgs.push("-x");
        if (options.maxPerFile !== undefined && outputMode !== "filesWithoutMatch") {
          grepArgs.push("-m", String(options.maxPerFile));
        }
        appendGrepGlobs(grepArgs, options.glob, options.globs);
        appendContextArgs(grepArgs, contextBeforeLines, contextAfterLines);
        grepArgs.push("-e", pattern, "--", ...targetDirs);

        const { stdout } = await execFileAsync("grep", grepArgs, {
          maxBuffer: 10 * 1024 * 1024,
          timeout: 10000,
        });
        rawOutput = stdout;
      } catch (grepErr: any) {
        if (grepErr && typeof grepErr.stdout === "string" && grepErr.stdout.length > 0) {
          rawOutput = grepErr.stdout;
        } else {
          return outputMode === "count"
            ? { matches: [], totalMatched: 0, fileCounts: [], totalFiles: 0 }
            : { matches: [], totalMatched: 0 };
        }
      }
    }
  }

  const lineFilter = compileLineFilters(options.lineFilters);
  if (outputMode === "files" || outputMode === "filesWithoutMatch") {
    return parseExternalFilesList(rawOutput, cwd, offset, limit, lineFilter);
  }
  if (outputMode === "count") {
    return parseExternalCountsList(rawOutput, cwd, offset, limit);
  }

  const rawItems = parseRawGrepOutput(rawOutput, cwd);
  const allMatches: SearchMatch[] = [];

  let regex: RegExp | null = null;
  if (!options.literal) {
    try {
      regex = new RegExp(pattern, (options.ignoreCase ?? (pattern.toLowerCase() === pattern)) ? "i" : "");
    } catch {}
  }

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (item.type !== "match") continue;
    if (lineFilter && !lineFilter(formatLineForFilter(item.filePath, item.lineNumber, item.content, "matches"))) {
      continue;
    }

    const { contextBefore, contextAfter } = collectRawContext(rawItems, i, contextBeforeLines, contextAfterLines);

    // Compute match start/end
    let matchStart = 0;
    let matchEnd = 0;

    if (regex) {
      const regMatch = regex.exec(item.content);
      if (regMatch) {
        matchStart = regMatch.index;
        matchEnd = regMatch.index + regMatch[0].length;
      }
    } else {
      const fold = options.ignoreCase ?? (pattern.toLowerCase() === pattern);
      const haystack = fold ? item.content.toLowerCase() : item.content;
      const needle = fold ? pattern.toLowerCase() : pattern;
      const idx = haystack.indexOf(needle);
      if (idx >= 0) {
        matchStart = idx;
        matchEnd = idx + pattern.length;
      }
    }

    const { isDefinition, isImport } = classifyLine(item.content, { start: matchStart, end: matchEnd }, item.filePath);

    allMatches.push({
      filePath: item.filePath,
      lineNumber: item.lineNumber,
      lineContent: item.content,
      isDefinition,
      isImport,
      matchStart,
      matchEnd,
      contextBefore: contextBefore.length > 0 ? contextBefore : undefined,
      contextAfter: contextAfter.length > 0 ? contextAfter : undefined,
    });
  }

  // Sort definitions first, then usages, then imports
  allMatches.sort((a, b) => {
    if (a.isDefinition && !b.isDefinition) return -1;
    if (!a.isDefinition && b.isDefinition) return 1;
    if (a.isImport && !b.isImport) return 1;
    if (!a.isImport && b.isImport) return -1;
    return 0;
  });

  const totalMatched = allMatches.length;
  const paginated = allMatches.slice(offset, offset + limit);

  return { matches: paginated, totalMatched };
}

export interface ExternalMultiGrepOptions {
  path?: string;
  paths?: readonly string[];
  glob?: string;
  globs?: readonly string[];
  globConstraints?: readonly GlobConstraint[];
  ignoreCase?: boolean;
  context?: number;
  contextBefore?: number;
  contextAfter?: number;
  limit?: number;
  offset?: number;
  maxDepth?: number;
  maxPerFile?: number;
  outputMode?: GrepOutputMode;
  excludeHidden?: boolean;
  lineFilters?: readonly LineFilterSpec[];
}

/**
 * Execute ripgrep on an external directory searching multiple patterns in one pass
 */
export async function externalMultiGrep(
  patterns: string[],
  options: ExternalMultiGrepOptions,
  cwd: string
): Promise<{ matches: SearchMatch[]; totalMatched: number; fileCounts?: FileCountItem[]; totalFiles?: number }> {
  const outputMode = options.outputMode ?? "matches";
  if (patterns.length === 0) {
    return outputMode === "count"
      ? { matches: [], totalMatched: 0, fileCounts: [], totalFiles: 0 }
      : { matches: [], totalMatched: 0 };
  }

  const targetDirs = resolveTargetDirs(options.path, options.paths, cwd);
  const limit = options.limit ?? 40;
  const offset = options.offset ?? 0;
  const contextBeforeLines = outputMode === "matches" ? Math.max(0, options.contextBefore ?? options.context ?? 0) : 0;
  const contextAfterLines = outputMode === "matches" ? Math.max(0, options.contextAfter ?? options.context ?? 0) : 0;

  const rgArgs = [
    ...(outputMode === "files"
      ? ["-l"]
      : outputMode === "filesWithoutMatch"
        ? ["--files-without-match"]
        : outputMode === "count"
          ? ["--count", "--with-filename"]
          : ["--line-number", "--no-heading", "-H", "--max-columns=500", "--max-columns-preview"]),
    "--color=never",
    "--no-ignore",
    ...(options.excludeHidden ? [] : ["--hidden"]),
    "-g", "!.git/*",
    "-F",
  ];

  if (options.ignoreCase === true) {
    rgArgs.push("-i");
  } else if (options.ignoreCase === false) {
    rgArgs.push("-s");
  } else {
    rgArgs.push("-S");
  }

  if (options.maxDepth !== undefined) {
    rgArgs.push(`--max-depth=${options.maxDepth}`);
  }
  if (options.maxPerFile !== undefined && outputMode !== "filesWithoutMatch") {
    rgArgs.push(`--max-count=${options.maxPerFile}`);
  }

  appendRgGlobs(rgArgs, options.glob, options.globs, options.globConstraints);

  appendContextArgs(rgArgs, contextBeforeLines, contextAfterLines);

  for (const pat of patterns) {
    rgArgs.push("-e", pat);
  }

  rgArgs.push("--", ...targetDirs);

  let rawOutput = "";
  try {
    const { stdout } = await execFileAsync("rg", rgArgs, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 10000,
    });
    rawOutput = stdout;
  } catch (err: any) {
    if (err && typeof err.stdout === "string" && err.stdout.length > 0) {
      rawOutput = err.stdout;
    } else if (err.code === 1) {
      return outputMode === "count"
        ? { matches: [], totalMatched: 0, fileCounts: [], totalFiles: 0 }
        : { matches: [], totalMatched: 0 };
    } else {
      if (options.maxDepth !== undefined || options.globConstraints?.some((g) => g.ignoreCase)) {
        throw err;
      }
      // Fallback to grep
      try {
        const grepArgs =
          outputMode === "files"
            ? ["-rl", "-I", "-F"]
            : outputMode === "filesWithoutMatch"
              ? ["-rL", "-I", "-F"]
              : outputMode === "count"
                ? ["-rc", "-H", "-I", "-F"]
                : ["-rn", "-H", "-I", "-F"];
        if (options.ignoreCase) grepArgs.push("-i");
        if (options.maxPerFile !== undefined && outputMode !== "filesWithoutMatch") {
          grepArgs.push("-m", String(options.maxPerFile));
        }
        appendGrepGlobs(grepArgs, options.glob, options.globs);
        appendContextArgs(grepArgs, contextBeforeLines, contextAfterLines);
        for (const pat of patterns) {
          grepArgs.push("-e", pat);
        }
        grepArgs.push("--", ...targetDirs);

        const { stdout } = await execFileAsync("grep", grepArgs, {
          maxBuffer: 10 * 1024 * 1024,
          timeout: 10000,
        });
        rawOutput = stdout;
      } catch (grepErr: any) {
        if (grepErr && typeof grepErr.stdout === "string" && grepErr.stdout.length > 0) {
          rawOutput = grepErr.stdout;
        } else {
          return outputMode === "count"
            ? { matches: [], totalMatched: 0, fileCounts: [], totalFiles: 0 }
            : { matches: [], totalMatched: 0 };
        }
      }
    }
  }

  const multiLineFilter = compileLineFilters(options.lineFilters);
  if (outputMode === "files" || outputMode === "filesWithoutMatch") {
    return parseExternalFilesList(rawOutput, cwd, offset, limit, multiLineFilter);
  }
  if (outputMode === "count") {
    return parseExternalCountsList(rawOutput, cwd, offset, limit);
  }

  const rawItems = parseRawGrepOutput(rawOutput, cwd);
  const allMatches: SearchMatch[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (item.type !== "match") continue;
    if (multiLineFilter && !multiLineFilter(formatLineForFilter(item.filePath, item.lineNumber, item.content, "matches"))) {
      continue;
    }

    const { contextBefore, contextAfter } = collectRawContext(rawItems, i, contextBeforeLines, contextAfterLines);

    // Identify which pattern matched
    // rg smart-case applies to the whole OR expression, not each alternative.
    const fold = options.ignoreCase ?? patterns.every((pat) => pat.toLowerCase() === pat);
    const haystack = fold ? item.content.toLowerCase() : item.content;
    let matchedPattern: string | undefined;
    let matchStart = 0;
    let matchEnd = 0;

    for (const pat of patterns) {
      const needle = fold ? pat.toLowerCase() : pat;
      const idx = haystack.indexOf(needle);
      if (idx >= 0) {
        matchedPattern = pat;
        matchStart = idx;
        matchEnd = idx + pat.length;
        break;
      }
    }

    const { isDefinition, isImport } = classifyLine(item.content, { start: matchStart, end: matchEnd }, item.filePath);

    allMatches.push({
      filePath: item.filePath,
      lineNumber: item.lineNumber,
      lineContent: item.content,
      isDefinition,
      isImport,
      matchStart,
      matchEnd,
      pattern: matchedPattern,
      contextBefore: contextBefore.length > 0 ? contextBefore : undefined,
      contextAfter: contextAfter.length > 0 ? contextAfter : undefined,
    });
  }

  allMatches.sort((a, b) => {
    if (a.isDefinition && !b.isDefinition) return -1;
    if (!a.isDefinition && b.isDefinition) return 1;
    if (a.isImport && !b.isImport) return 1;
    if (!a.isImport && b.isImport) return -1;
    return 0;
  });

  const totalMatched = allMatches.length;
  const paginated = allMatches.slice(offset, offset + limit);

  return { matches: paginated, totalMatched };
}

export interface ExternalFindOptions {
  path?: string;
  paths?: readonly string[];
  limit?: number;
  offset?: number;
  minDepth?: number;
  maxDepth?: number;
  excludeHidden?: boolean;
  includeRoot?: boolean;
}

// External scans are not guaranteed to enumerate paths in the same order per page.
function compareFindResults(a: FindResultItem, b: FindResultItem): number {
  return b.score - a.score || (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
}

/**
 * Execute ripgrep --files (or find) on an external directory, ranked with FFF fuzzy matcher
 */
export async function externalFind(
  query: string | readonly SearchQueryConstraints[],
  options: ExternalFindOptions,
  cwd: string
): Promise<{ items: FindResultItem[]; totalMatched: number }> {
  const queries = typeof query === "string" ? [parseQueryConstraints(query)] : query;
  const targetDirs = resolveTargetDirs(options.path, options.paths, cwd);
  const limit = options.limit ?? 30;
  const offset = options.offset ?? 0;
  const maxDepth = options.maxDepth ?? 15;
  const needsSizeStat = queries.some((q) => (q.sizeFilters?.length ?? 0) > 0 || q.emptyOnly !== undefined);

  let rawOutput = "";
  try {
    const { stdout } = await execFileAsync(
      "rg",
      ["--files", "--no-ignore", ...(options.excludeHidden ? [] : ["--hidden"]), "-g", "!.git/*", `--max-depth=${maxDepth}`, ...targetDirs],
      {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 10000,
      }
    );
    rawOutput = stdout;
  } catch {
    try {
      const { stdout } = await execFileAsync(
        "find",
        [...targetDirs, "-maxdepth", String(maxDepth), "-not", "(", "-path", "*/.git/*", "-prune", ")", "-type", "f"],
        {
          maxBuffer: 10 * 1024 * 1024,
          timeout: 10000,
        }
      );
      rawOutput = stdout;
    } catch {
      throw new Error(`Could not scan files in ${targetDirs.map((d) => formatDisplayPath(d, cwd)).join(", ")}. Check that the path is readable or try a narrower directory.`);
    }
  }

  const rawFiles = rawOutput.split(/\r?\n/).filter(Boolean);
  const targetScopes = targetDirs.map((d) => formatDisplayPath(d, cwd));
  const scored = new TopK<FindResultItem>(Math.max(0, offset + limit), compareFindResults);
  let totalMatched = 0;
  const sizeCandidates: Array<{ rawFile: string; displayPath: string }> = [];

  for (const rawFile of rawFiles) {
    const displayPath = formatDisplayPath(rawFile, cwd);
    if (!matchesDepthRange(displayPath, options.minDepth, options.maxDepth, targetScopes)) {
      continue;
    }
    const score = scoreFindPath(displayPath, queries);
    if (score === undefined) continue;
    if (needsSizeStat) {
      sizeCandidates.push({ rawFile, displayPath });
    } else {
      scored.add({ relativePath: displayPath, score });
      totalMatched++;
    }
  }

  if (needsSizeStat && sizeCandidates.length > 0) {
    for (let i = 0; i < sizeCandidates.length; i += 8) {
      await Promise.all(
        sizeCandidates.slice(i, i + 8).map(async ({ rawFile, displayPath }) => {
          try {
            const stat = await lstat(rawFile);
            if (!stat.isFile()) return;
            const score = scoreFindPath(displayPath, queries, undefined, stat.size);
            if (score === undefined) return;
            scored.add({ relativePath: displayPath, score });
            totalMatched++;
          } catch {
            /* File may disappear mid-scan. */
          }
        })
      );
    }
  }

  return { items: scored.sorted().slice(offset, offset + limit), totalMatched };
}

/** List physical directories, including empty ones, without building a file index. */
export async function findDirectories(
  queries: readonly SearchQueryConstraints[],
  options: ExternalFindOptions & { depth: number },
  cwd: string,
): Promise<{ items: FindResultItem[]; totalMatched: number }> {
  const roots = resolveTargetDirs(options.path, options.paths, cwd);
  const limit = options.limit ?? 30;
  const offset = options.offset ?? 0;
  const { includeHidden } = readScoutVisibilitySettings();
  const scored = new TopK<FindResultItem>(Math.max(0, offset + limit), compareFindResults);
  let totalMatched = 0;

  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      // A child can disappear between reading its parent and descending.
      if (prefix && error.code === "ENOENT") return [];
      throw new Error(`Could not read directory ${formatDisplayPath(dir, cwd)}${error.code ? ` (${error.code})` : ""}.`);
    });
    for (const entry of entries) {
      // Do not follow child symlinks or walk dependency/cache trees.
      if (!entry.isDirectory() || DEFAULT_IGNORED_DIRS.has(entry.name) ||
        (!includeHidden && isHiddenDirectory(entry.name))) continue;
      const relativePath = prefix + entry.name;
      const absolutePath = path.join(dir, entry.name);
      if (options.minDepth === undefined || depth >= options.minDepth) {
        const score = scoreFindPath(relativePath, queries);
        if (score !== undefined) {
          scored.add({ relativePath: formatDisplayPath(absolutePath, cwd), score });
          totalMatched++;
        }
      }
      if (depth < options.depth) await walk(absolutePath, `${relativePath}/`, depth + 1);
    }
  }

  for (const root of roots) {
    if (options.includeRoot && (options.minDepth === undefined || options.minDepth === 0)) {
      const displayRoot = formatDisplayPath(root, cwd);
      const score = scoreFindPath(displayRoot, queries);
      if (score !== undefined) {
        scored.add({ relativePath: displayRoot, score });
        totalMatched++;
      }
    }
    if (options.depth >= 1) {
      await walk(root, "", 1);
    }
  }
  return { items: scored.sorted().slice(offset, offset + limit), totalMatched };
}
