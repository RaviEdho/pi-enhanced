import os from "node:os";
import path from "node:path";
import { parseQueryConstraints } from "./matcher.js";
import type { ParsedSearchCommand } from "./search-command.js";
import type { FindResultItem } from "./types.js";

export const PAGE_SIZE_FIND = 30;
export const PAGE_SIZE_GREP = 35;
export const MAX_DIRECTORY_DEPTH = 15;

export interface FindParams {
  pattern?: string;
  patterns?: string[];
  path?: string;
  paths?: string[];
  type?: "file" | "directory";
  depth?: number;
  limit?: number;
  cursor?: string;
}

export interface GrepParams {
  pattern?: string;
  patterns?: string[];
  path?: string;
  paths?: string[];
  glob?: string;
  globs?: string[];
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
  cursor?: string;
}

let loadedIndexer: typeof import("./indexer.js") | undefined;
let indexerPromise: Promise<typeof import("./indexer.js")> | undefined;
let indexerGeneration = 0;

// Jiti can expose incomplete exports to overlapping imports. Share every
// first-use module load between find/grep, not just the indexer import.
let scoutModulesPromise: Promise<[
  typeof import("./cursor.js"),
  typeof import("./external.js"),
  typeof import("./formatter.js"),
  typeof import("./frecency.js"),
]> | undefined;

function loadScoutModules() {
  return scoutModulesPromise ??= Promise.all([
    import("./cursor.js"), import("./external.js"), import("./formatter.js"), import("./frecency.js"),
  ]).catch((error) => {
    scoutModulesPromise = undefined;
    throw error;
  });
}

export async function loadFileIndexer(): Promise<typeof import("./indexer.js")> {
  const generation = indexerGeneration;
  const loaded = await (indexerPromise ??= import("./indexer.js").catch((error) => {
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
  const stored = params.cursor ? cursorStore.get(params.cursor) : undefined;
  const previous = stored?.type === "find" ? stored : undefined;
  const search = previous ? previous.options as FindParams : params;
  const patterns = findPatterns(search);
  const queries = (patterns.length ? patterns : [""]).map(parseQueryConstraints);
  const type = search.type ?? "file";
  const depth = search.depth ?? 1;
  const rawPaths = search.paths?.length ? search.paths : search.path?.trim() ? [search.path.trim()] : [];
  const resolvedPaths = rawPaths.map((p) => resolveTargetPath(p, cwd));
  const targetPath = resolvedPaths[0];
  const limit = params.limit ?? search.limit ?? PAGE_SIZE_FIND;
  const offset = previous?.nextOffset ?? 0;
  const options = {
    path: targetPath,
    paths: resolvedPaths.length > 1 ? resolvedPaths : undefined,
    limit,
    offset,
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
    ? cursorStore.store("find", patterns.join(" | "), offset + items.length, { patterns, type, depth, path: targetPath, paths: options.paths, limit })
    : undefined;
  return {
    output: formatFindOutput(items, totalMatched, nextCursor, type),
    details: { totalMatched, count: items.length, ...(external ? { external: true } : {}) },
  };
}

export async function executeGrep(
  params: GrepParams,
  cwd: string
): Promise<{ output: string; details: any }> {
  const [modules, { FileIndexer }] = await Promise.all([loadScoutModules(), loadFileIndexer()]);
  const [{ CursorStore }, { externalGrep, externalMultiGrep }, { formatGrepOutput }, { FrecencyTracker }] = modules;
  const cursorStore = CursorStore.getInstance();

  let pattern = params.pattern;
  let patterns = params.patterns ? [...params.patterns] : undefined;
  let offset = 0;
  let limit = params.limit ?? PAGE_SIZE_GREP;
  let targetPath = params.path;
  let targetPaths = params.paths ? [...params.paths] : undefined;
  let glob = params.glob;
  let globs = params.globs ? [...params.globs] : undefined;
  let ignoreCase = params.ignoreCase;
  let literal = params.literal;
  let context = params.context;

  if (params.cursor) {
    const stored = cursorStore.get(params.cursor);
    if (stored && stored.type === "grep") {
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
      ignoreCase = ignoreCase ?? stored.options?.ignoreCase;
      literal = literal ?? stored.options?.literal;
      context = context ?? stored.options?.context;
      if (params.limit === undefined && typeof stored.options?.limit === "number") {
        limit = stored.options.limit;
      }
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

  // Handle multi-pattern search when multiple patterns are present
  if (patterns && patterns.length > 1) {
    if (isExternal) {
      const { matches, totalMatched } = await externalMultiGrep(
        patterns,
        {
          path: targetPath,
          paths: targetPaths,
          glob,
          globs,
          ignoreCase,
          context,
          limit,
          offset,
        },
        cwd
      );

      let nextCursor: string | undefined;
      if (offset + matches.length < totalMatched) {
        nextCursor = cursorStore.store("grep", patterns.join(" | "), offset + matches.length, {
          ...params,
          patterns,
          path: targetPath,
          paths: targetPaths,
          glob,
          globs,
          ignoreCase,
          context,
          limit,
        });
      }

      const output = formatGrepOutput(matches, totalMatched, nextCursor);
      return {
        output,
        details: { totalMatched, count: matches.length, filesSearched: 0, external: true, patterns },
      };
    }

    const indexer = FileIndexer.getInstance(cwd);
    const frecency = FrecencyTracker.getInstance();

    const { matches, totalMatched, filesSearched } = await indexer.multiGrep(patterns, {
      path: targetPath,
      paths: targetPaths,
      glob,
      globs,
      ignoreCase,
      context,
      limit,
      offset,
    });

    for (const m of matches) {
      if (m.isDefinition) {
        frecency.recordAccess(m.filePath);
      }
    }

    let nextCursor: string | undefined;
    if (offset + matches.length < totalMatched) {
      nextCursor = cursorStore.store("grep", patterns.join(" | "), offset + matches.length, {
        ...params,
        patterns,
        path: targetPath,
        paths: targetPaths,
        glob,
        globs,
        ignoreCase,
        context,
        limit,
      });
    }

    const output = formatGrepOutput(matches, totalMatched, nextCursor);
    return {
      output,
      details: { totalMatched, count: matches.length, filesSearched, patterns },
    };
  }

  // Fallback to single pattern
  const singlePattern = pattern!;

  if (isExternal) {
    const { matches, totalMatched } = await externalGrep(
      singlePattern,
      {
        path: targetPath,
        paths: targetPaths,
        glob,
        globs,
        ignoreCase,
        literal,
        context,
        limit,
        offset,
      },
      cwd
    );

    let nextCursor: string | undefined;
    if (offset + matches.length < totalMatched) {
      nextCursor = cursorStore.store("grep", singlePattern, offset + matches.length, {
        ...params,
        path: targetPath,
        paths: targetPaths,
        glob,
        globs,
        ignoreCase,
        literal,
        context,
      });
    }

    const output = formatGrepOutput(matches, totalMatched, nextCursor);
    return {
      output,
      details: { totalMatched, count: matches.length, filesSearched: 0, external: true },
    };
  }

  const indexer = FileIndexer.getInstance(cwd);
  const frecency = FrecencyTracker.getInstance();

  const { matches, totalMatched, filesSearched } = await indexer.grep(singlePattern, {
    path: targetPath,
    paths: targetPaths,
    glob,
    globs,
    ignoreCase,
    literal,
    context,
    limit,
    offset,
  });

  // Record frecency access for files containing matched definitions
  for (const m of matches) {
    if (m.isDefinition) {
      frecency.recordAccess(m.filePath);
    }
  }

  let nextCursor: string | undefined;
  if (offset + matches.length < totalMatched) {
    nextCursor = cursorStore.store("grep", singlePattern, offset + matches.length, params);
  }

  const output = formatGrepOutput(matches, totalMatched, nextCursor);
  return {
    output,
    details: { totalMatched, count: matches.length, filesSearched },
  };
}

function isSpecialOrAbsolutePath(p: string): boolean {
  return p === "~" || p.startsWith("~/") || p.startsWith("!") || path.isAbsolute(p);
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

    if (insideBase && relFromBase !== "") {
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
        ignoreCase: parsed.ignoreCase,
        literal: parsed.literal,
        context: parsed.context,
        limit: parsed.limit,
      },
      cwd
    );
  }

  return executeFind(
    {
      pattern: parsed.pattern,
      patterns: parsed.patterns,
      path: targetPath,
      paths: targetPaths,
      type: parsed.findType,
      depth: parsed.depth,
      limit: parsed.limit,
    },
    cwd
  );
}
