import type { FindSizeFilter, GitFileStatus, GlobConstraint, SearchQueryConstraints } from "./types.js";

/**
 * Parses user query into search constraints and core text pattern.
 * e.g. "git:modified *.ts !test/ authService" ->
 * {
 *   pattern: "authService",
 *   gitFilter: "modified",
 *   extensions: [".ts"],
 *   excludePaths: ["test/"]
 * }
 */
export function parseQueryConstraints(query: string): SearchQueryConstraints {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  const patternParts: string[] = [];
  const extensions: string[] = [];
  const includePaths: string[] = [];
  const excludePaths: string[] = [];
  const globs: string[] = [];
  let gitFilter: GitFileStatus | undefined;

  for (const token of tokens) {
    if (token.startsWith("git:")) {
      const status = token.slice(4).toLowerCase();
      if (status === "modified" || status === "staged" || status === "untracked" || status === "deleted") {
        gitFilter = status as GitFileStatus;
        continue;
      }
    }

    if (token.startsWith("!") && token.length > 1) {
      if (token.includes("*")) {
        globs.push(token);
      } else {
        excludePaths.push(token.slice(1).replace(/\\/g, "/"));
      }
      continue;
    }

    // Brace expansion or wildcard glob e.g. *.{ts,tsx} or **/*.json
    if (token.startsWith("*.") && token.includes("{")) {
      globs.push(token);
      continue;
    }

    if (token.startsWith("*.") && token.length > 2) {
      extensions.push(token.slice(1).toLowerCase()); // e.g. ".ts"
      continue;
    }

    if (token.includes("*")) {
      globs.push(token);
      continue;
    }

    // Path constraints: any token with a slash
    if (token.includes("/")) {
      includePaths.push(token.replace(/\\/g, "/"));
      continue;
    }

    patternParts.push(token);
  }

  return {
    pattern: patternParts.join(" "),
    extensions: extensions.length > 0 ? extensions : undefined,
    includePaths: includePaths.length > 0 ? includePaths : undefined,
    excludePaths: excludePaths.length > 0 ? excludePaths : undefined,
    globs: globs.length > 0 ? globs : undefined,
    globConstraints: globs.length > 0 ? globs.map((pattern) => ({ pattern, ignoreCase: true })) : undefined,
    gitFilter,
  };
}

/**
 * Checks if a relative file path matches a glob pattern (e.g. *.ts, *.{ts,tsx}, src/** /*.ts, !*.test.ts).
 * Case-sensitive by default; pass ignoreCase=true for case-insensitive matching.
 */
export function globMatches(filePath: string, glob: string, ignoreCase = false): boolean {
  if (!glob) return true;
  const isNegative = glob.startsWith("!");
  const rawPattern = isNegative ? glob.slice(1) : glob;
  const anchored = rawPattern.includes("/");
  let pattern = rawPattern.replace(/^(?:\.\/|\/)+/, "");
  if (pattern.endsWith("/")) {
    pattern += "**";
  }
  const normPath = filePath.replace(/\\/g, "/");
  const hayPath = ignoreCase ? normPath.toLowerCase() : normPath;

  // Simple extension check: *.ext
  if (!anchored && /^\*\.[a-zA-Z0-9_-]+$/.test(pattern)) {
    const ext = ignoreCase ? pattern.slice(1).toLowerCase() : pattern.slice(1);
    const matches = hayPath.endsWith(ext);
    return isNegative ? !matches : matches;
  }

  // Brace expansion: *.{ts,tsx,js}
  const braceMatch = !anchored ? pattern.match(/^\*\.\{([a-zA-Z0-9_,-]+)\}$/) : null;
  if (braceMatch) {
    const exts = braceMatch[1].split(",").map((e) => {
      const cleaned = e.trim();
      return `.${ignoreCase ? cleaned.toLowerCase() : cleaned}`;
    });
    const matches = exts.some((ext) => hayPath.endsWith(ext));
    return isNegative ? !matches : matches;
  }

  // Convert glob to RegExp
  let regexStr = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        regexStr += "(?:.+/)?";
        i += 3;
      } else {
        regexStr += ".*";
        i += 2;
      }
    } else if (c === "*") {
      regexStr += "[^/]*";
      i++;
    } else if (c === "?") {
      regexStr += "[^/]";
      i++;
    } else if (c === "{" && pattern.includes("}", i)) {
      const closeIdx = pattern.indexOf("}", i);
      const parts = pattern.slice(i + 1, closeIdx).split(",");
      regexStr += "(" + parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")";
      i = closeIdx + 1;
    } else if (/[.+^$()[\]|\\]/.test(c)) {
      regexStr += "\\" + c;
      i++;
    } else {
      regexStr += c;
      i++;
    }
  }

  try {
    const regex = new RegExp(anchored ? `^${regexStr}$` : `(^|/)${regexStr}$`, ignoreCase ? "i" : "");
    const matches = regex.test(normPath);
    return isNegative ? !matches : matches;
  } catch {
    return true;
  }
}

export function isHiddenPathExcluded(
  filePath: string,
  constraints: SearchQueryConstraints,
  scopes?: readonly string[],
): boolean {
  let normPath = filePath.replace(/\\/g, "/");
  if (normPath.startsWith("./")) {
    normPath = normPath.slice(2);
  }
  const segments = normPath.split("/");
  if (!segments.some((s) => s.startsWith("."))) {
    return false;
  }

  const explicitPrefixes = [
    ...(constraints.includePaths ?? []),
    ...(scopes ?? []),
  ]
    .map((s) => s.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((s) => s && s !== ".");

  for (const prefix of explicitPrefixes) {
    if (normPath === prefix) return false;
    if (normPath.startsWith(`${prefix}/`)) {
      const rest = normPath.slice(prefix.length + 1);
      return rest.split("/").some((s) => s.startsWith("."));
    }
  }

  if (!segments.slice(0, -1).some((s) => s.startsWith("."))) {
    const globSpecs =
      constraints.globConstraints && constraints.globConstraints.length > 0
        ? constraints.globConstraints
        : (constraints.globs ?? []).map((pattern) => ({ pattern }));
    const hasExplicitDotGlob = globSpecs.some(
      (g) => !g.pattern.startsWith("!") && g.pattern.replace(/^(?:\.\/|\/)+/, "").startsWith(".")
    );
    if (hasExplicitDotGlob) return false;
  }

  return true;
}

/**
 * Checks if a relative file path matches the parsed constraints
 */
export function matchesConstraints(
  filePath: string,
  constraints: SearchQueryConstraints,
  gitStatus?: GitFileStatus
): boolean {
  let normPath = filePath.replace(/\\/g, "/");
  if (normPath.startsWith("./")) {
    normPath = normPath.slice(2);
  }

  if (constraints.excludeHidden && isHiddenPathExcluded(normPath, constraints)) {
    return false;
  }

  // Check git status constraint
  if (constraints.gitFilter) {
    if (!gitStatus || gitStatus !== constraints.gitFilter) {
      return false;
    }
  }

  // Check extension constraint
  if (constraints.extensions && constraints.extensions.length > 0) {
    const hasExt = constraints.extensions.some((ext) => normPath.toLowerCase().endsWith(ext));
    if (!hasExt) return false;
  }

  // Check exclusion paths
  if (constraints.excludePaths && constraints.excludePaths.length > 0) {
    for (const excl of constraints.excludePaths) {
      const cleanExcl = excl.startsWith("./") ? excl.slice(2) : excl;
      if (normPath.includes(cleanExcl) || normPath.startsWith(cleanExcl)) {
        return false;
      }
    }
  }

  // Check glob constraints: positive globs OR together; negative (!...) globs AND together.
  const globSpecs: readonly GlobConstraint[] =
    constraints.globConstraints && constraints.globConstraints.length > 0
      ? constraints.globConstraints
      : (constraints.globs ?? []).map((pattern) => ({ pattern, ignoreCase: false }));
  if (globSpecs.length > 0) {
    const positiveGlobs: GlobConstraint[] = [];
    for (const g of globSpecs) {
      if (g.pattern.startsWith("!")) {
        if (!globMatches(normPath, g.pattern, Boolean(g.ignoreCase))) return false;
      } else {
        positiveGlobs.push(g);
      }
    }
    if (positiveGlobs.length > 0 && !positiveGlobs.some((g) => globMatches(normPath, g.pattern, Boolean(g.ignoreCase)))) {
      return false;
    }
  }

  // Check include paths
  if (constraints.includePaths && constraints.includePaths.length > 0) {
    const matchesInclude = constraints.includePaths.some((inc) => {
      let cleanInc = inc.endsWith("/") ? inc.slice(0, -1) : inc;
      if (cleanInc.startsWith("./")) cleanInc = cleanInc.slice(2);
      if (!cleanInc || cleanInc === ".") return true;
      return (
        normPath === cleanInc ||
        normPath.startsWith(`${cleanInc}/`) ||
        normPath.includes(`/${cleanInc}/`) ||
        normPath.endsWith(`/${cleanInc}`) ||
        normPath.includes(cleanInc)
      );
    });
    if (!matchesInclude) return false;
  }

  return true;
}

export function countPathSegments(relPath: string): number {
  const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean || clean === ".") return 0;
  let count = 1;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "/") count++;
  }
  return count;
}

/** Check whether a path falls within [minDepth, maxDepth] relative to one of the active scopes. */
export function matchesDepthRange(
  filePath: string,
  minDepth: number | undefined,
  maxDepth: number | undefined,
  scopes?: readonly string[]
): boolean {
  if (minDepth === undefined && maxDepth === undefined) return true;
  const normPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const cleanScopes = (scopes ?? []).map((s) => {
    let c = s.replace(/\\/g, "/").trim();
    if (c.endsWith("/")) c = c.slice(0, -1);
    if (c.startsWith("./")) c = c.slice(2);
    return c;
  });

  const checkDepth = (d: number): boolean => {
    if (minDepth !== undefined && d < minDepth) return false;
    if (maxDepth !== undefined && d > maxDepth) return false;
    return true;
  };

  if (cleanScopes.length === 0) {
    return checkDepth(countPathSegments(normPath));
  }

  for (const scope of cleanScopes) {
    if (!scope || scope === ".") {
      if (checkDepth(countPathSegments(normPath))) return true;
    } else if (normPath === scope) {
      if (checkDepth(0)) return true;
    } else if (normPath.startsWith(`${scope}/`)) {
      const rel = normPath.slice(scope.length + 1);
      if (checkDepth(countPathSegments(rel))) return true;
    }
  }
  return false;
}

/** Check GNU find-compatible rounded block size constraints against a file size in bytes. */
export function matchesSizeFilter(fileSizeBytes: number, filter: FindSizeFilter): boolean {
  const blocks = Math.ceil(fileSizeBytes / filter.unitBytes);
  switch (filter.op) {
    case "eq": return blocks === filter.value;
    case "ne": return blocks !== filter.value;
    case "gt": return blocks > filter.value;
    case "lt": return blocks < filter.value;
    case "ge": return blocks >= filter.value;
    case "le": return blocks <= filter.value;
  }
}

/** Check per-branch file size and emptiness constraints. */
export function matchesFileMetadataConstraints(
  fileSizeBytes: number,
  constraints: SearchQueryConstraints
): boolean {
  if (constraints.emptyOnly !== undefined) {
    const isEmpty = fileSizeBytes === 0;
    if (constraints.emptyOnly ? !isEmpty : isEmpty) return false;
  }
  if (constraints.sizeFilters && constraints.sizeFilters.length > 0) {
    for (const filter of constraints.sizeFilters) {
      if (!matchesSizeFilter(fileSizeBytes, filter)) return false;
    }
  }
  return true;
}

/** Score a path once using the best matching OR branch, or reject it. */
export function scoreFindPath(
  filePath: string,
  queries: readonly SearchQueryConstraints[],
  gitStatus?: GitFileStatus,
  fileSizeBytes?: number,
): number | undefined {
  let best: number | undefined;
  for (const constraints of queries) {
    if (!matchesConstraints(filePath, constraints, gitStatus)) continue;
    if (fileSizeBytes !== undefined && !matchesFileMetadataConstraints(fileSizeBytes, constraints)) continue;
    const score = constraints.pattern ? fuzzyMatch(constraints.pattern, filePath)?.score : 50;
    if (score !== undefined && (best === undefined || score > best)) best = score;
  }
  return best;
}

export interface FuzzyScoreResult {
  score: number;
  matchRanges: Array<[number, number]>;
}

/**
 * Typo-tolerant, boundary-aware fuzzy matching algorithm for paths and symbols.
 * Based on modified Smith-Waterman / FZY scoring with typo tolerance.
 */
export function fuzzyMatch(pattern: string, target: string): FuzzyScoreResult | null {
  if (!pattern) {
    return { score: 0, matchRanges: [] };
  }

  const pLower = pattern.toLowerCase();
  const tLower = target.toLowerCase();

  // Fast exact substring match check for maximum score boost
  const subIdx = tLower.indexOf(pLower);
  if (subIdx !== -1) {
    let exactScore = 150 + pattern.length * 10;
    // Word boundary bonus
    if (subIdx === 0 || "/\\_- .".includes(target[subIdx - 1])) {
      exactScore += 50;
    }
    return {
      score: exactScore,
      matchRanges: [[subIdx, subIdx + pattern.length]],
    };
  }

  // Character-by-character fuzzy match with typo tolerance
  let pIdx = 0;
  let tIdx = 0;
  let score = 0;
  let consecutive = 0;
  const matchPositions: number[] = [];
  let allowedTypos = pattern.length >= 6 ? 2 : pattern.length >= 4 ? 1 : 0;
  let typoCount = 0;

  while (pIdx < pattern.length && tIdx < target.length) {
    const pChar = pLower[pIdx];
    const tChar = tLower[tIdx];

    if (pChar === tChar) {
      matchPositions.push(tIdx);
      consecutive += 1;
      score += 15 + consecutive * 5;

      // Bonus for match at start of word, camelCase, or separator
      if (tIdx === 0) {
        score += 30;
      } else {
        const prevChar = target[tIdx - 1];
        if (prevChar === "/" || prevChar === "\\" || prevChar === "_" || prevChar === "-" || prevChar === ".") {
          score += 25;
        } else if (prevChar >= "a" && prevChar <= "z" && target[tIdx] >= "A" && target[tIdx] <= "Z") {
          score += 20; // camelCase
        }
      }

      pIdx++;
      tIdx++;
    } else {
      // Check transposition (e.g. "shcema" vs "schema")
      if (
        allowedTypos > 0 &&
        pIdx + 1 < pattern.length &&
        tIdx + 1 < target.length &&
        pLower[pIdx + 1] === tChar &&
        pLower[pIdx] === tLower[tIdx + 1]
      ) {
        matchPositions.push(tIdx);
        matchPositions.push(tIdx + 1);
        score += 10;
        pIdx += 2;
        tIdx += 2;
        typoCount++;
        allowedTypos--;
        consecutive = 0;
        continue;
      }

      // Check single dropped character / substitution typo if at least 2 chars already matched
      if (allowedTypos > 0 && pIdx > 1 && pIdx + 1 < pattern.length && pLower[pIdx + 1] === tChar) {
        // pattern had an extra character or typo
        pIdx++;
        typoCount++;
        allowedTypos--;
        continue;
      }

      consecutive = 0;
      score -= 1; // Slight gap penalty
      tIdx++;
    }
  }

  // Must match all or almost all pattern characters
  const matchedChars = pIdx;
  if (matchedChars < pattern.length - typoCount) {
    return null;
  }

  // Weak match detection: if match ratio is very low, treat as noise
  if (score < 10) {
    return null;
  }

  // Group matched positions into ranges
  const matchRanges: Array<[number, number]> = [];
  if (matchPositions.length > 0) {
    let start = matchPositions[0];
    let prev = start;
    for (let i = 1; i < matchPositions.length; i++) {
      const cur = matchPositions[i];
      if (cur === prev + 1) {
        prev = cur;
      } else {
        matchRanges.push([start, prev + 1]);
        start = cur;
        prev = cur;
      }
    }
    matchRanges.push([start, prev + 1]);
  }

  return { score, matchRanges };
}
