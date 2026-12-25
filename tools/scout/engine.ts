import os from "node:os";
import path from "node:path";
import { parseQueryConstraints } from "./matcher.ts";
import type { ParsedSearchCommand } from "./search-command.ts";
import type { FileCountItem, FindResultItem, GlobConstraint, GrepOutputMode, LineFilterSpec, SearchMatch, SearchQueryConstraints } from "./types.ts";

export const PAGE_SIZE_FIND = 30;
export const PAGE_SIZE_GREP = 35;
export const MAX_DIRECTORY_DEPTH = 15;

export interface FindParams {
  pattern?: string;
  patterns?: string[];
  queries?: SearchQueryConstraints[];
  path?: string;
  paths?: string[];
  type?: "file" | "directory";
  depth?: number;
  minDepth?: number;
  maxDepth?: number;
  limit?: number;
  offset?: number;
  cursor?: string;
  excludeHidden?: boolean;
  includeRoot?: boolean;
  plainPaths?: boolean;
}

export interface GrepParams {
  pattern?: string;
  patterns?: string[];
  path?: string;
  paths?: string[];
  glob?: string;
  globs?: string[];
  globConstraints?: GlobConstraint[];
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
  cursor?: string;
  outputMode?: GrepOutputMode;
  countTotalOnly?: boolean;
  excludeHidden?: boolean;
  includeZeroCountFiles?: boolean;
  plainPaths?: boolean;
  lineFilters?: LineFilterSpec[];
}

let loadedIndexer: typeof import("./indexer.ts") | undefined;
let indexerPromise: Promise<typeof import("./indexer.ts")> | undefined;
let indexerGeneration = 0;

// Jiti can expose incomplete exports to overlapping imports. Share every
// first-use module load between find/grep, not just the indexer import.
let scoutModulesPromise: Promise<[
  typeof import("./cursor.ts"),
  typeof import("./external.ts"),
  typeof import("./formatter.ts"),
  typeof import("./frecency.ts"),
]> | undefined;

function loadScoutModules() {
  return scoutModulesPromise ??= Promise.all([
    import("./cursor.ts"), import("./external.ts"), import("./formatter.ts"), import("./frecency.ts"),
  ]).catch((error) => {
    scoutModulesPromise = undefined;
    throw error;
  });
}

export async function loadFileIndexer(): Promise<typeof import("./indexer.ts")> {
  const generation = indexerGeneration;
  const loaded = await (indexerPromise ??= import("./indexer.ts").catch((error) => {
    indexerPromise = undefined;
    throw error;
  }));
  if (generation !== indexerGeneration) throw new Error("Scout session ended while loading its index");
  loadedIndexer = loaded;
  return loaded;
}

export function disposeScoutIndex(): void {
  indexerGeneration++;
  // Keep module promises: restarting an in-flight import would recreate the
  // race. Each loadFileIndexer caller checks its own session generation.
  loadedIndexer?.FileIndexer.disposeIfInitialized();
}

export function shouldDelegateToExternal(targetPath: string | undefined, cwd: string): boolean {
  if (!targetPath || targetPath === "." || targetPath === "./") return false;
  let trimmed = targetPath.trim();

  // Expand ~ and ~/
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    trimmed = path.join(os.homedir(), trimmed.slice(1));
  }

  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return true;
    }
  } else if (trimmed.startsWith("../") || trimmed === "..") {
    return true;
  }

  const norm = trimmed.replace(/\\/g, "/");
  // Check unindexed dirs
  if (
    /(?:^|\/)(?:node_modules|\.git|dist|build|target|\.next|\.turbo|\.cache|\.venv|venv|__pycache__|coverage)(?:\/|$)/.test(
      norm
    )
  ) {
    return true;
  }
  return false;
}

export function findPatterns(params: Pick<FindParams, "pattern" | "patterns">): string[] {
  const candidates = Array.isArray(params.patterns) ? [params.pattern, ...params.patterns] : [params.pattern];
  const patterns = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) patterns.add(candidate.trim());
  }
  return [...patterns];
}

export async function executeFind(params: FindParams, cwd: string): Promise<{ output: string; details: any }> {
  const [{ CursorStore }, { externalFind, findDirectories, resolveTargetPath }, { formatFindOutput }, { FrecencyTracker }] =
    await loadScoutModules();
  const cursorStore = CursorStore.getInstance();
  let previous: ReturnType<typeof cursorStore.get>;
  if (params.cursor) {
    const stored = cursorStore.get(params.cursor);
    if (!stored || stored.type !== "find") {
      throw new Error(`Invalid or expired find cursor "${params.cursor}". Re-run the search without a cursor.`);
    }
    if (stored.cwd && stored.cwd !== cwd) {
      throw new Error(`Find cursor "${params.cursor}" belongs to a different working directory.`);
    }
    previous = stored;
  }
  const search = previous ? previous.options as FindParams : params;
  const patterns = findPatterns(search);
  const rawQueries = search.queries?.length ? search.queries : (patterns.length ? patterns : [""]).map(parseQueryConstraints);
  const queries = search.excludeHidden ? rawQueries.map((q) => ({ ...q, excludeHidden: true })) : rawQueries;
  const type = search.type ?? "file";
  const depth = search.depth ?? 1;
  const minDepth = search.minDepth;
  const maxDepth = search.maxDepth;
  const rawPaths = search.paths?.length ? search.paths : search.path?.trim() ? [search.path.trim()] : [];
  const resolvedPaths = rawPaths.map((p) => resolveTargetPath(p, cwd));
  const targetPath = resolvedPaths[0];
  const limit = params.limit ?? search.limit ?? PAGE_SIZE_FIND;
  const offset = previous?.nextOffset ?? params.offset ?? 0;
  const options = {
    path: targetPath,
    paths: resolvedPaths.length > 1 ? resolvedPaths : undefined,
    minDepth,
    maxDepth,
    limit,
    offset,
    ...(search.excludeHidden ? { excludeHidden: true } : {}),
    ...(search.includeRoot ? { includeRoot: true } : {}),
  };

  let items: FindResultItem[];
  let totalMatched: number;
  const external = resolvedPaths.some((p) => shouldDelegateToExternal(p, cwd));
  if (type === "directory") {
    if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DIRECTORY_DEPTH) {
      throw new Error(`Directory search depth must be an integer from 1 to ${MAX_DIRECTORY_DEPTH}.`);
    }
    if (queries.some((query) => query.gitFilter)) {
      throw new Error("Git status filters apply to file searches, not directory searches.");
    }
    ({ items, totalMatched } = await findDirectories(queries, { ...options, depth }, cwd));
  } else if (external) {
    ({ items, totalMatched } = await externalFind(queries, options, cwd));
  } else {
    const { FileIndexer } = await loadFileIndexer();
    const frecency = FrecencyTracker.getInstance();
    const result = await FileIndexer.getInstance(cwd).findFiles(queries, options);
    totalMatched = result.totalMatched;
    // Record access for the top 3 matched files in frecency memory.
    for (const file of result.files.slice(0, 3)) frecency.recordAccess(file.relativePath);
    items = result.files.map((file) => ({
      relativePath: file.relativePath,
      gitStatus: file.gitStatus,
      frecencyTag: frecency.getFrecencyTag(file.frecencyScore),
      score: file.frecencyScore,
    }));
  }

  const nextCursor = items.length && offset + items.length < totalMatched
    ? cursorStore.store("find", patterns.join(" | "), offset + items.length, { patterns, queries: search.queries, type, depth, minDepth, maxDepth, path: targetPath, paths: options.paths, limit, excludeHidden: search.excludeHidden, includeRoot: search.includeRoot, plainPaths: search.plainPaths }, cwd)
    : undefined;
  return {
    output: formatFindOutput(items, totalMatched, nextCursor, type, Boolean(search.plainPaths)),
    details: { totalMatched, count: items.length, ...(external ? { external: true } : {}) },
  };
}

export async function executeGrep(
  params: GrepParams,
  cwd: string
): Promise<{ output: string; details: any }> {
  const [modules, { FileIndexer }] = await Promise.all([loadScoutModules(), loadFileIndexer()]);
  const [
    { CursorStore },
    { externalGrep, externalMultiGrep },
    { formatGrepOutput, formatGrepFilesOutput, formatGrepCountsOutput },
    { FrecencyTracker },
  ] = modules;
  const cursorStore = CursorStore.getInstance();

  let pattern = params.pattern;
  let patterns = params.patterns ? [...params.patterns] : undefined;
  let offset = params.offset ?? 0;
  let limit = params.limit ?? PAGE_SIZE_GREP;
  let targetPath = params.path;
  let targetPaths = params.paths ? [...params.paths] : undefined;
  let glob = params.glob;
  let globs = params.globs ? [...params.globs] : undefined;
  let globConstraints = params.globConstraints ? [...params.globConstraints] : undefined;
  let ignoreCase = params.ignoreCase;
  let literal = params.literal;
  let wordRegexp = params.wordRegexp;
  let lineRegexp = params.lineRegexp;
  let context = params.context;
  let contextBefore = params.contextBefore;
  let contextAfter = params.contextAfter;
  let maxDepth = params.maxDepth;
  let maxPerFile = params.maxPerFile;
  let outputMode: GrepOutputMode = params.outputMode ?? "matches";
  let excludeHidden = params.excludeHidden;
  let includeZeroCountFiles = params.includeZeroCountFiles;
  let plainPaths = params.plainPaths;
  let lineFilters = params.lineFilters;

  if (params.cursor) {
    const stored = cursorStore.get(params.cursor);
    if (!stored || stored.type !== "grep") {
      throw new Error(`Invalid or expired grep cursor "${params.cursor}". Re-run the search without a cursor.`);
    }
    if (stored.cwd && stored.cwd !== cwd) {
      throw new Error(`Grep cursor "${params.cursor}" belongs to a different working directory.`);
    }
    offset = stored.nextOffset;
    if (stored.options?.patterns && Array.isArray(stored.options.patterns)) {
      patterns = stored.options.patterns;
    } else {
      pattern = stored.query;
    }
    targetPath = targetPath ?? stored.options?.path;
    targetPaths = targetPaths ?? stored.options?.paths;
    glob = glob ?? stored.options?.glob;
    globs = globs ?? stored.options?.globs;
    globConstraints = globConstraints ?? stored.options?.globConstraints;
    ignoreCase = ignoreCase ?? stored.options?.ignoreCase;
    literal = literal ?? stored.options?.literal;
    wordRegexp = wordRegexp ?? stored.options?.wordRegexp;
    lineRegexp = lineRegexp ?? stored.options?.lineRegexp;
    context = context ?? stored.options?.context;
    contextBefore = contextBefore ?? stored.options?.contextBefore;
    contextAfter = contextAfter ?? stored.options?.contextAfter;
    maxDepth = maxDepth ?? stored.options?.maxDepth;
    maxPerFile = maxPerFile ?? stored.options?.maxPerFile;
    outputMode = stored.options?.outputMode ?? outputMode;
    excludeHidden = excludeHidden ?? stored.options?.excludeHidden;
    includeZeroCountFiles = includeZeroCountFiles ?? stored.options?.includeZeroCountFiles;
    plainPaths = plainPaths ?? stored.options?.plainPaths;
    lineFilters = lineFilters ?? stored.options?.lineFilters;
    if (params.limit === undefined && typeof stored.options?.limit === "number") {
      limit = stored.options.limit;
    }
  }

  // Normalize patterns vs pattern
  if (patterns && patterns.length > 0) {
    if (pattern && !patterns.includes(pattern)) {
      patterns.unshift(pattern);
    }
    if (patterns.length === 1) {
      pattern = patterns[0];
      patterns = undefined;
    }
  }

  // If neither pattern nor patterns is provided
  if (!pattern && (!patterns || patterns.length === 0)) {
    return {
      output: "Error: Must provide either 'pattern' or 'patterns' to grep.",
      details: { totalMatched: 0, count: 0, error: "Missing pattern" },
    };
  }

  const effectivePaths = targetPaths?.length ? targetPaths : targetPath ? [targetPath] : [];
  const isExternal = effectivePaths.some((p) => shouldDelegateToExternal(p, cwd));
  const isMulti = Boolean(patterns && patterns.length > 1);
  const queryLabel = isMulti ? patterns!.join(" | ") : pattern!;
  const cursorOptions = {
    ...params,
    patterns: isMulti ? patterns : undefined,
    path: targetPath,
    paths: targetPaths,
    glob,
    globs,
    globConstraints,
    ignoreCase,
    literal,
    wordRegexp,
    lineRegexp,
    context,
    contextBefore,
    contextAfter,
    maxDepth,
    maxPerFile,
    limit,
    outputMode,
    excludeHidden,
    includeZeroCountFiles,
    plainPaths,
    lineFilters,
  };

  let matches: SearchMatch[];
  let totalMatched: number;
  let filesSearched = 0;
  let truncated: boolean | undefined;
  let fileCounts: FileCountItem[] | undefined;
  let totalFiles: number | undefined;

  if (isMulti) {
    if (isExternal) {
      ({ matches, totalMatched, fileCounts, totalFiles } = await externalMultiGrep(
        patterns!,
        { path: targetPath, paths: targetPaths, glob, globs, globConstraints, ignoreCase, context, contextBefore, contextAfter, limit, offset, maxDepth, maxPerFile, outputMode, excludeHidden, lineFilters },
        cwd
      ));
    } else {
      const indexer = FileIndexer.getInstance(cwd);
      ({ matches, totalMatched, filesSearched, truncated, fileCounts, totalFiles } = await indexer.multiGrep(patterns!, {
        path: targetPath,
        paths: targetPaths,
        glob,
        globs,
        globConstraints,
        ignoreCase,
        context,
        contextBefore,
        contextAfter,
        limit,
        offset,
        maxDepth,
        maxPerFile,
        outputMode,
        excludeHidden,
        includeZeroCountFiles,
        lineFilters,
      }));
    }
  } else if (isExternal) {
    ({ matches, totalMatched, fileCounts, totalFiles } = await externalGrep(
      pattern!,
      { path: targetPath, paths: targetPaths, glob, globs, globConstraints, ignoreCase, literal, wordRegexp, lineRegexp, context, contextBefore, contextAfter, limit, offset, maxDepth, maxPerFile, outputMode, excludeHidden, lineFilters },
      cwd
    ));
  } else {
    const indexer = FileIndexer.getInstance(cwd);
    ({ matches, totalMatched, filesSearched, truncated, fileCounts, totalFiles } = await indexer.grep(pattern!, {
      path: targetPath,
      paths: targetPaths,
      glob,
      globs,
      globConstraints,
      ignoreCase,
      literal,
      wordRegexp,
      lineRegexp,
      context,
      contextBefore,
      contextAfter,
      limit,
      offset,
      maxDepth,
      maxPerFile,
      enableFuzzyFallback: outputMode === "matches" && !params.countTotalOnly,
      outputMode,
      excludeHidden,
      includeZeroCountFiles,
      lineFilters,
    }));
  }

  if (!isExternal && outputMode === "matches") {
    const frecency = FrecencyTracker.getInstance();
    for (const m of matches) {
      if (m.isDefinition) frecency.recordAccess(m.filePath);
    }
  }

  if (params.countTotalOnly) {
    const totalCount = includeZeroCountFiles && outputMode === "count" ? (totalFiles ?? fileCounts?.length ?? 0) : totalMatched;
    return {
      output: String(totalCount),
      details: {
        totalMatched: totalCount,
        count: totalCount,
        filesSearched,
        ...(isExternal ? { external: true } : {}),
        ...(isMulti ? { patterns } : {}),
      },
    };
  }

  if (outputMode === "count") {
    const counts = fileCounts ?? [];
    const totalFileCount = totalFiles ?? counts.length;
    const nextCursor =
      counts.length && offset + counts.length < totalFileCount
        ? cursorStore.store("grep", queryLabel, offset + counts.length, cursorOptions, cwd)
        : undefined;
    return {
      output: formatGrepCountsOutput(counts, totalFileCount, totalMatched, nextCursor),
      details: {
        totalMatched,
        totalFiles: totalFileCount,
        count: counts.length,
        filesSearched,
        outputMode,
        ...(isExternal ? { external: true } : {}),
      },
    };
  }

  const nextCursor =
    matches.length && offset + matches.length < totalMatched
      ? cursorStore.store("grep", queryLabel, offset + matches.length, cursorOptions, cwd)
      : undefined;

  const output =
    outputMode === "files" || outputMode === "filesWithoutMatch"
      ? formatGrepFilesOutput(matches, totalMatched, nextCursor, outputMode === "filesWithoutMatch", Boolean(plainPaths))
      : formatGrepOutput(matches, totalMatched, nextCursor, truncated);

  return {
    output,
    details: {
      totalMatched,
      count: matches.length,
      filesSearched,
      ...(truncated ? { truncated: true } : {}),
      ...(outputMode !== "matches" ? { outputMode } : {}),
      ...(isExternal ? { external: true } : {}),
      ...(isMulti ? { patterns } : {}),
    },
  };
}

function isSpecialOrAbsolutePath(p: string): boolean {
  return p === "~" || p.startsWith("~/") || p.startsWith("!") || path.isAbsolute(p);
}

function hasAnchoredGlobs(parsed: ParsedSearchCommand): boolean {
  if (parsed.type === "grep") {
    const globs = parsed.globConstraints?.map((g) => g.pattern) ?? parsed.globs ?? (parsed.glob ? [parsed.glob] : []);
    return globs.some((g) => (g.startsWith("!") ? g.slice(1) : g).includes("/"));
  }
  return Boolean(
    parsed.queries?.some((q) =>
      (q.globConstraints?.map((g) => g.pattern) ?? q.globs ?? []).some((g) =>
        (g.startsWith("!") ? g.slice(1) : g).includes("/")
      )
    )
  );
}

/**
 * Resolve effective cwd and target paths for an intercepted search command
 * (preserving warm workspace indexing when `cd <subdir> && ...` stays inside baseCwd).
 */
export function resolveParsedSearchContext(
  parsed: ParsedSearchCommand,
  baseCwd: string
): { cwd: string; path?: string; paths?: string[] } {
  let effectiveCwd = baseCwd;
  const rawPaths = parsed.paths?.length ? [...parsed.paths] : parsed.path ? [parsed.path] : [];

  if (parsed.cwd) {
    let cdTarget = parsed.cwd.trim();
    if (cdTarget === "~" || cdTarget.startsWith("~/")) {
      cdTarget = path.join(os.homedir(), cdTarget.slice(1));
    }
    const resolvedCd = path.isAbsolute(cdTarget) ? cdTarget : path.resolve(baseCwd, cdTarget);
    const relFromBase = path.relative(baseCwd, resolvedCd).replace(/\\/g, "/");
    const insideBase = relFromBase === "" || (!relFromBase.startsWith("..") && !path.isAbsolute(relFromBase));

    if (insideBase && relFromBase !== "" && !hasAnchoredGlobs(parsed)) {
      // Keep baseCwd to reuse the warm workspace index by rebasing relative paths.
      if (rawPaths.length === 0) {
        return { cwd: baseCwd, path: relFromBase };
      }
      const rebased = rawPaths.map((p) => {
        if (isSpecialOrAbsolutePath(p)) return p;
        const joined = path.posix.join(relFromBase, p.replace(/\\/g, "/"));
        return joined || ".";
      });
      return {
        cwd: baseCwd,
        path: rebased[0],
        paths: rebased.length > 1 ? rebased : undefined,
      };
    }

    effectiveCwd = resolvedCd;
  }

  return {
    cwd: effectiveCwd,
    path: rawPaths[0] ?? parsed.path,
    paths: rawPaths.length > 1 ? rawPaths : undefined,
  };
}

/**
 * Execute a parsed shell search command via Scout's find/grep engine.
 */
export async function executeParsedSearch(
  parsed: ParsedSearchCommand,
  baseCwd: string
): Promise<{ output: string; details: any }> {
  const { cwd, path: targetPath, paths: targetPaths } = resolveParsedSearchContext(parsed, baseCwd);

  if (parsed.type === "grep") {
    return executeGrep(
      {
        pattern: parsed.pattern,
        patterns: parsed.patterns,
        path: targetPath,
        paths: targetPaths,
        glob: parsed.glob,
        globs: parsed.globs,
        globConstraints: parsed.globConstraints,
        ignoreCase: parsed.ignoreCase,
        literal: parsed.literal,
        wordRegexp: parsed.wordRegexp,
        lineRegexp: parsed.lineRegexp,
        context: parsed.context,
        contextBefore: parsed.contextBefore,
        contextAfter: parsed.contextAfter,
        limit: parsed.limit,
        offset: parsed.offset,
        maxDepth: parsed.maxDepth,
        maxPerFile: parsed.maxPerFile,
        cursor: parsed.cursor,
        outputMode: parsed.outputMode,
        countTotalOnly: parsed.countTotalOnly,
        excludeHidden: parsed.excludeHidden,
        includeZeroCountFiles: parsed.includeZeroCountFiles,
        lineFilters: parsed.lineFilters,
        plainPaths: true,
      },
      cwd
    );
  }

  const findRes = await executeFind(
    {
      pattern: parsed.pattern,
      patterns: parsed.patterns,
      queries: parsed.queries,
      path: targetPath,
      paths: targetPaths,
      type: parsed.findType,
      depth: parsed.depth,
      minDepth: parsed.minDepth,
      maxDepth: parsed.maxDepth,
      limit: parsed.limit,
      offset: parsed.offset,
      cursor: parsed.cursor,
      excludeHidden: parsed.excludeHidden,
      includeRoot: parsed.includeRoot,
      plainPaths: true,
    },
    cwd
  );

  if (parsed.countTotalOnly) {
    const total = Number(findRes.details?.totalMatched ?? 0);
    return {
      output: String(total),
      details: { ...findRes.details, count: total },
    };
  }
  return findRes;
}
