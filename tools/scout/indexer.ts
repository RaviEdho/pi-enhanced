import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { rankFirstBatch, TopK } from "./ranking.ts";
import { classifyLine } from "./classifier.ts";
import { FileContentCache, type FileContent } from "./content-cache.ts";
import { FrecencyTracker } from "./frecency.ts";
import {
  fuzzyMatch,
  isHiddenPathExcluded,
  matchesConstraints,
  matchesDepthRange,
  parseQueryConstraints,
  scoreFindPath,
} from "./matcher.ts";
import { compileLineFilters, formatLineForFilter } from "./line-filter.ts";
import type { FileCountItem, GitFileStatus, GlobConstraint, GrepOutputMode, IndexedFile, LineFilterSpec, SearchMatch, SearchQueryConstraints } from "./types.ts";
import { DEFAULT_IGNORED_DIRS, isHiddenDirectory, readScoutVisibilitySettings } from "./visibility.ts";

const execFileAsync = promisify(execFile);
const GIT_REFRESH_INTERVAL_MS = 10_000;
const DIRECTORY_VERIFY_INTERVAL_MS = 10_000;
const READ_CONCURRENCY = 8;

interface DirectorySnapshot {
  checkedAt: number;
  signature: string;
  entries: fs.Dirent[];
}

const BINARY_EXTENSIONS = new Set([
  // Images
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".tif",
  ".avif",
  ".heic",
  ".heif",
  ".psd",
  // Documents & Media
  ".pdf",
  ".mp4",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".aac",
  ".m4a",
  ".webm",
  ".avi",
  ".mov",
  ".mkv",
  // Fonts
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  // Archives
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".bz2",
  ".xz",
  ".rar",
  ".zst",
  ".tgz",
  // Binaries, Executables & Bytecode
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".iso",
  ".dmg",
  ".class",
  ".pyc",
  ".pyo",
  ".o",
  ".obj",
  ".lib",
  ".a",
  ".lockb",
]);

export class FileIndexer {
  private static instance: FileIndexer | null = null;
  private cwd: string;
  private files: Map<string, IndexedFile> = new Map();
  private gitStatuses: Map<string, GitFileStatus> = new Map();
  private deletedPaths: Set<string> = new Set();
  private frecency = FrecencyTracker.getInstance();
  private directories = new Map<string, DirectorySnapshot>();
  private contentCache = new FileContentCache();
  private scanPromise?: Promise<void>;
  private lastGitRefreshTime = -Infinity;
  private visibleGitPaths?: Set<string>;
  private visibleGitDirectories?: Set<string>;
  private includeHidden = false;

  private constructor(cwd?: string) {
    this.cwd = cwd || process.cwd();
  }

  public static getInstance(cwd?: string): FileIndexer {
    const resolvedCwd = cwd || process.cwd();
    if (!FileIndexer.instance || FileIndexer.instance.cwd !== resolvedCwd) {
      FileIndexer.disposeIfInitialized();
      FileIndexer.instance = new FileIndexer(resolvedCwd);
    }
    return FileIndexer.instance;
  }

  public static disposeIfInitialized(): void {
    const current = FileIndexer.instance;
    FileIndexer.instance = null;
    current?.contentCache.clear();
    current?.directories.clear();
    current?.files.clear();
  }

  public getCwd(): string {
    return this.cwd;
  }

  public getIndexedFileCount(): number {
    return this.files.size;
  }

  public getGitModifiedCount(): number {
    let count = 0;
    for (const f of this.files.values()) {
      if (f.gitStatus) count++;
    }
    return count;
  }

  /**
   * Refresh git status asynchronously
   */
  public async refreshGitStatus(): Promise<void> {
    this.lastGitRefreshTime = performance.now();
    try {
      const [{ stdout }, prefixRes] = await Promise.all([
        execFileAsync("git", ["status", "--porcelain", "-uall", "--", "."], {
          cwd: this.cwd,
          timeout: 5000,
          maxBuffer: 5 * 1024 * 1024,
        }),
        execFileAsync("git", ["rev-parse", "--show-prefix"], {
          cwd: this.cwd,
          timeout: 5000,
          maxBuffer: 64 * 1024,
        }).catch(() => ({ stdout: "" })),
      ]);

      const rawPrefix = prefixRes.stdout.trim().replace(/\\/g, "/");
      const repoPrefix = rawPrefix ? (rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`) : "";

      this.gitStatuses.clear();
      this.deletedPaths.clear();
      const lines = stdout.split("\n");
      for (const line of lines) {
        if (!line || line.length < 4) continue;
        const x = line[0];
        const y = line[1];
        let filePath = line.slice(3).trim();
        if (filePath.startsWith('"') && filePath.endsWith('"')) {
          filePath = filePath.slice(1, -1);
        }
        if (filePath.includes(" -> ")) {
          filePath = filePath.split(" -> ")[1].trim();
          if (filePath.startsWith('"') && filePath.endsWith('"')) {
            filePath = filePath.slice(1, -1);
          }
        }
        filePath = filePath.replace(/\\/g, "/");
        if (repoPrefix) {
          if (!filePath.startsWith(repoPrefix)) continue;
          filePath = filePath.slice(repoPrefix.length);
        }
        if (!filePath) continue;

        let status: GitFileStatus | undefined;
        if (x === "?" && y === "?") {
          status = "untracked";
        } else if (x === "M" || y === "M") {
          status = "modified";
        } else if (x === "A" || y === "A") {
          status = "staged";
        } else if (x === "D" || y === "D") {
          status = "deleted";
        }

        if (status) {
          this.gitStatuses.set(filePath, status);
          if (status === "deleted") {
            this.deletedPaths.add(filePath);
          }
        }
      }

      // Update existing files
      for (const [relPath, file] of this.files) {
        file.gitStatus = this.gitStatuses.get(relPath);
        file.frecencyScore = this.frecency.calculateScore(relPath, file.gitStatus);
      }
    } catch {
      // Non-fatal if git is not available or not a git repo
    }
  }

  /** Check directory membership on demand; only changed listings are reread. */
  public async scan(force = false): Promise<void> {
    if (this.scanPromise) {
      await this.scanPromise;
      // An explicit rescan must not be satisfied by an in-flight incremental scan.
      if (force) await this.scan(true);
      return;
    }
    const pending = this.updateIndex(force);
    this.scanPromise = pending;
    try {
      await pending;
    } finally {
      if (this.scanPromise === pending) this.scanPromise = undefined;
    }
  }

  private async updateIndex(force: boolean): Promise<void> {
    if (force) {
      this.directories.clear();
      this.contentCache.clear();
    }
    if (force || performance.now() - this.lastGitRefreshTime >= GIT_REFRESH_INTERVAL_MS) {
      await this.refreshGitStatus();
    }
    const visibility = readScoutVisibilitySettings();
    this.includeHidden = visibility.includeHidden;
    this.visibleGitPaths = undefined;
    this.visibleGitDirectories = undefined;
    if (visibility.respectGitIgnore) {
      try {
        // Git evaluates nested .gitignore, info/exclude, global excludes,
        // negations and tracked exceptions. Refresh each search so ignore-file
        // edits, index changes and new files are visible immediately.
        const { stdout } = await execFileAsync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          cwd: this.cwd, timeout: 5000, maxBuffer: 20 * 1024 * 1024,
        });
        this.visibleGitPaths = new Set(stdout.split("\0").filter(Boolean));
        this.visibleGitDirectories = new Set<string>();
        for (const file of this.visibleGitPaths) {
          for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
            this.visibleGitDirectories.add(file.slice(0, slash));
          }
        }
      } catch { /* Non-Git workspace or unavailable Git: retain fixed exclusions. */ }
    }
    const directoryStats = new Map<string, fs.Stats | undefined>();
    if (!force) {
      const known = [...this.directories.keys()];
      for (let i = 0; i < known.length; i += READ_CONCURRENCY) {
        await Promise.all(known.slice(i, i + READ_CONCURRENCY).map(async (dir) => {
          try {
            directoryStats.set(dir, dir === "" ? await fs.promises.stat(this.cwd)
              : await fs.promises.lstat(path.join(this.cwd, dir)));
          } catch {
            directoryStats.set(dir, undefined);
          }
        }));
      }
    }
    const newFiles = new Map<string, IndexedFile>();
    const visited = new Set<string>();
    await this.walkDir(this.cwd, "", newFiles, visited, directoryStats, force);
    this.files = newFiles;
    for (const dir of this.directories.keys()) {
      if (!visited.has(dir)) this.directories.delete(dir);
    }
    this.contentCache.retain(new Set([...newFiles.values()].map((file) => file.absolutePath)));
  }

  private async walkDir(
    currentDir: string,
    relDir: string,
    collector: Map<string, IndexedFile>,
    visited: Set<string>,
    directoryStats: ReadonlyMap<string, fs.Stats | undefined>,
    force: boolean,
    depth = 0
  ): Promise<void> {
    if (depth > 15) return;
    let snapshot = this.directories.get(relDir);
    try {
      // Permit an explicitly selected symlink workspace, but never follow child links.
      const stat = directoryStats.has(relDir) ? directoryStats.get(relDir)
        : depth === 0 ? await fs.promises.stat(currentDir) : await fs.promises.lstat(currentDir);
      if (!stat?.isDirectory()) return;
      visited.add(relDir);
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (force || snapshot?.signature !== signature ||
        performance.now() - snapshot.checkedAt >= DIRECTORY_VERIFY_INTERVAL_MS) {
        const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        // Keep the pre-read fingerprint: a concurrent membership change forces
        // another listing on the next search rather than caching a missed entry.
        // Periodic listing audits cover coarse/stale filesystem timestamps,
        // without restatting every unchanged file as the old full scan did.
        snapshot = { signature, entries, checkedAt: performance.now() };
        this.directories.set(relDir, snapshot);
      }
    } catch {
      return;
    }
    if (!snapshot) return;
    for (const entry of snapshot.entries) {
      const name = entry.name;
      if (DEFAULT_IGNORED_DIRS.has(name)) continue;
      if (!this.includeHidden && entry.isDirectory() && isHiddenDirectory(name)) continue;
      if (entry.isFile() && name === ".DS_Store") continue;
      const relPath = relDir ? `${relDir}/${name}` : name;
      const fullPath = path.join(currentDir, name);
      if (entry.isDirectory() && this.visibleGitDirectories && !this.visibleGitDirectories.has(relPath)) continue;
      if (entry.isFile() && this.visibleGitPaths && !this.visibleGitPaths.has(relPath)) continue;
      if (entry.isDirectory()) {
        await this.walkDir(fullPath, relPath, collector, visited, directoryStats, force, depth + 1);
      } else if (entry.isFile()) {
        let file = !force ? this.files.get(relPath) : undefined;
        if (!file) {
          try {
            const stat = await fs.promises.lstat(fullPath);
            if (!stat.isFile()) continue;
            file = {
              relativePath: relPath, absolutePath: fullPath, size: stat.size, mtime: stat.mtimeMs,
              frecencyScore: 0, isBinary: BINARY_EXTENSIONS.has(path.extname(name).toLowerCase()),
            };
          } catch {
            continue;
          }
        }
        file.gitStatus = this.gitStatuses.get(relPath);
        file.frecencyScore = this.frecency.calculateScore(relPath, file.gitStatus);
        collector.set(relPath, file);
      }
    }
  }

  private async *readCandidates(files: Iterable<IndexedFile>): AsyncGenerator<{ file: IndexedFile; content: FileContent }> {
    // Bounded I/O; lazy ranking does not sort the suffix unless we reach it.
    const iterator = files[Symbol.iterator]();
    while (true) {
      const batch: IndexedFile[] = [];
      while (batch.length < READ_CONCURRENCY) {
        const next = iterator.next();
        if (next.done) break;
        batch.push(next.value);
      }
      if (!batch.length) break;
      const contents = await Promise.all(batch.map((file) => this.contentCache.read(file.absolutePath)));
      for (let i = 0; i < batch.length; i++) {
        const file = batch[i];
        const content = contents[i];
        if (content.metadata) {
          file.size = content.metadata.size;
          file.mtime = content.metadata.mtimeMs;
          file.isBinary = content.binary;
        }
        yield { file, content };
      }
    }
  }

  /**
   * Helper to build clean constraints from explicit path and glob options
   */
  public buildPathAndGlobConstraints(
    pathOpt?: string,
    globOpt?: string,
    pathsOpt?: readonly string[],
    globsOpt?: readonly string[],
    globConstraintsOpt?: readonly GlobConstraint[],
    excludeHidden?: boolean,
  ): SearchQueryConstraints {
    const constraints: SearchQueryConstraints = { pattern: "" };
    if (excludeHidden) {
      constraints.excludeHidden = true;
    }

    const rawPaths = pathsOpt?.length ? pathsOpt : pathOpt ? [pathOpt] : [];
    const includePaths: string[] = [];
    const excludePaths: string[] = [];
    for (const rawPath of rawPaths) {
      let p = rawPath.trim().replace(/\\/g, "/");
      if (!p || p === ".") continue;
      if (p.startsWith("!") && p.length > 1) {
        excludePaths.push(p.slice(1).replace(/^\.\//, ""));
        continue;
      }
      if (path.isAbsolute(p)) {
        p = path.relative(this.cwd, p).replace(/\\/g, "/");
      }
      p = p.replace(/^\.\//, "");
      if (p && p !== ".") {
        includePaths.push(p);
      }
    }
    if (includePaths.length > 0) {
      constraints.includePaths = includePaths;
    }
    if (excludePaths.length > 0) {
      constraints.excludePaths = excludePaths;
    }

    if (globConstraintsOpt?.length) {
      const cleaned = globConstraintsOpt
        .map((g) => ({ pattern: g.pattern.trim(), ignoreCase: g.ignoreCase }))
        .filter((g) => Boolean(g.pattern));
      if (cleaned.length > 0) {
        constraints.globConstraints = cleaned;
      }
    } else {
      const rawGlobs = globsOpt?.length ? globsOpt : globOpt ? [globOpt] : [];
      const globs = rawGlobs.map((g) => g.trim()).filter(Boolean);
      if (globs.length > 0) {
        constraints.globs = globs;
      }
    }

    return constraints;
  }

  /**
   * Search files by path (fuzzy matching + constraints + frecency ranking)
   */
  public async findFiles(
    query: string | readonly SearchQueryConstraints[],
    options?: {
      limit?: number;
      offset?: number;
      path?: string;
      paths?: readonly string[];
      minDepth?: number;
      maxDepth?: number;
      excludeHidden?: boolean;
    }
  ): Promise<{ files: IndexedFile[]; totalMatched: number }> {
    const queries = typeof query === "string" ? [parseQueryConstraints(query)] : query;
    await this.scan();
    // Explicit Git filters should reflect staging/deletion changes immediately.
    if (queries.some((query) => query.gitFilter)) await this.refreshGitStatus();
    const rawPaths = options?.paths?.length ? options.paths : options?.path ? [options.path] : [];
    const scopes = rawPaths
      .map((p) => path.relative(this.cwd, path.resolve(this.cwd, p)).replace(/\\/g, "/"))
      .filter((s) => s && s !== ".");
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const needsSizeStat = queries.some((q) => (q.sizeFilters?.length ?? 0) > 0 || q.emptyOnly !== undefined);

    const scored = new TopK<{ file: IndexedFile; score: number }>(Math.max(0, offset + limit), (a, b) => b.score - a.score);
    let totalMatched = 0;
    const sizeCandidates: IndexedFile[] = [];

    const considerFile = (file: IndexedFile, matchingQueries = queries) => {
      if (scopes.length > 0 && !scopes.some((scope) => file.relativePath === scope || file.relativePath.startsWith(`${scope}/`))) {
        return;
      }
      if (!matchesDepthRange(file.relativePath, options?.minDepth, options?.maxDepth, scopes)) {
        return;
      }
      if (
        options?.excludeHidden &&
        !matchingQueries.some((q) => !isHiddenPathExcluded(file.relativePath, q, scopes))
      ) {
        return;
      }
      const matchScore = scoreFindPath(file.relativePath, matchingQueries, file.gitStatus);
      if (matchScore === undefined) return;

      if (needsSizeStat) {
        sizeCandidates.push(file);
        return;
      }

      // Combine fuzzy match score with frecency score
      const totalScore = matchScore + file.frecencyScore;
      totalMatched++;
      scored.add({ file, score: totalScore });
    };

    for (const file of this.files.values()) {
      considerFile(file);
    }

    if (needsSizeStat && sizeCandidates.length > 0) {
      for (let i = 0; i < sizeCandidates.length; i += READ_CONCURRENCY) {
        await Promise.all(
          sizeCandidates.slice(i, i + READ_CONCURRENCY).map(async (file) => {
            try {
              const stat = await fs.promises.lstat(file.absolutePath);
              if (!stat.isFile()) return;
              file.size = stat.size;
              file.mtime = stat.mtimeMs;
              const matchScore = scoreFindPath(file.relativePath, queries, file.gitStatus, stat.size);
              if (matchScore === undefined) return;
              const totalScore = matchScore + file.frecencyScore;
              totalMatched++;
              scored.add({ file, score: totalScore });
            } catch {
              /* Path may disappear after the membership snapshot. */
            }
          })
        );
      }
    }

    // Deleted-but-tracked files are not on disk and therefore not indexed by
    // walkDir; surface them as synthetic candidates so `git:deleted` queries work.
    if (!needsSizeStat) {
      const deletedQueries = queries.filter((query) => query.gitFilter === "deleted");
      if (deletedQueries.length) {
        for (const relPath of this.deletedPaths) {
          if (this.files.has(relPath)) continue;
          considerFile({
            relativePath: relPath,
            absolutePath: path.join(this.cwd, relPath),
            size: 0,
            mtime: 0,
            gitStatus: "deleted",
            frecencyScore: 0,
          }, deletedQueries);
        }
      }
    }

    const paginated = scored.sorted().slice(offset, offset + limit).map((s) => s.file);
    // Only returned paths need fresh metadata; do not stat every indexed file.
    if (!needsSizeStat) {
      for (let i = 0; i < paginated.length; i += READ_CONCURRENCY) {
        await Promise.all(paginated.slice(i, i + READ_CONCURRENCY).map(async (file) => {
          if (!this.files.has(file.relativePath)) return; // Synthetic git:deleted entry.
          try {
            const stat = await fs.promises.lstat(file.absolutePath);
            if (!stat.isFile()) return;
            if (file.size !== stat.size || file.mtime !== stat.mtimeMs) {
              file.isBinary = BINARY_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase());
            }
            file.size = stat.size;
            file.mtime = stat.mtimeMs;
          } catch { /* The path may disappear after the membership snapshot. */ }
        }));
      }
    }
    return { files: paginated, totalMatched };
  }

  /**
   * Search file contents (plain, regex, or fuzzy with smart case and definition classification)
   */
  public async grep(
    pattern: string,
    options?: {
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
      enableFuzzyFallback?: boolean;
      outputMode?: GrepOutputMode;
      excludeHidden?: boolean;
      includeZeroCountFiles?: boolean;
      lineFilters?: readonly LineFilterSpec[];
    }
  ): Promise<{ matches: SearchMatch[]; totalMatched: number; filesSearched: number; truncated?: boolean; fileCounts?: FileCountItem[]; totalFiles?: number }> {
    await this.scan();

    const outputMode = options?.outputMode ?? "matches";
    const lineFilter = compileLineFilters(options?.lineFilters);
    const limit = options?.limit ?? 40;
    const offset = options?.offset ?? 0;
    const maxPerFile = options?.maxPerFile;
    const contextBeforeLines = Math.max(0, options?.contextBefore ?? options?.context ?? 0);
    const contextAfterLines = Math.max(0, options?.contextAfter ?? options?.context ?? 0);
    const constraints = this.buildPathAndGlobConstraints(
      options?.path,
      options?.glob,
      options?.paths,
      options?.globs,
      options?.globConstraints,
      options?.excludeHidden,
    );

    // Smart case: if pattern is all lower case, default to case-insensitive
    const isAllLower = pattern.toLowerCase() === pattern;
    const caseSensitive = options?.ignoreCase === false ? true : options?.ignoreCase ? false : !isAllLower;
    const literalNeedle = caseSensitive ? pattern : pattern.toLowerCase();

    let regex: RegExp | null = null;
    if (!options?.literal) {
      const flags = caseSensitive ? "g" : "gi";
      if (options?.wordRegexp) {
        const unicodeWordPat = `(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`;
        const effectiveUnicode = options.lineRegexp ? `^(?:${unicodeWordPat})$` : unicodeWordPat;
        try {
          regex = new RegExp(effectiveUnicode, `${flags}u`);
        } catch {
          // Fallback when pattern contains non-`u` identity escapes (e.g. `\/`).
          const fallbackWordPat = `(?<![\\w\\u0080-\\uFFFF])(?:${pattern})(?![\\w\\u0080-\\uFFFF])`;
          const effectiveFallback = options.lineRegexp ? `^(?:${fallbackWordPat})$` : fallbackWordPat;
          try {
            regex = new RegExp(effectiveFallback, flags);
          } catch {
            // Fallback to literal if invalid regex
          }
        }
      } else {
        const effectivePattern = options?.lineRegexp ? `^(?:${pattern})$` : pattern;
        try {
          regex = new RegExp(effectivePattern, flags);
        } catch {
          // Fallback to literal if invalid regex
        }
      }
    }

    const matches: SearchMatch[] = [];
    const fileCountsMap = outputMode === "count" ? new Map<string, FileCountItem>() : undefined;
    let totalCountMatches = 0;
    let filesSearched = 0;
    let scanTruncated = false;

    // Known binary extensions never enter content search. Other binary/size
    // decisions are revalidated on use so an edited file can become searchable.
    const candidateFiles: IndexedFile[] = [];
    for (const file of this.files.values()) {
      if (BINARY_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) continue;
      if (
        matchesConstraints(file.relativePath, constraints, file.gitStatus) &&
        matchesDepthRange(file.relativePath, undefined, options?.maxDepth, constraints.includePaths)
      ) {
        candidateFiles.push(file);
      }
    }

    const ranked = rankFirstBatch(candidateFiles, (a, b) => b.frecencyScore - a.frecencyScore);
    for await (const { file, content } of this.readCandidates(ranked)) {
      if (content.searched) filesSearched++;
      const lines = content.lines;
      if (!lines) continue;
      let fileMatched = false;
      let fileMatchCount = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let isMatch = false;
        let matchStart = -1;
        let matchEnd = -1;

        if (regex) {
          regex.lastIndex = 0;
          const m = regex.exec(line);
          if (m) {
            isMatch = true;
            matchStart = m.index;
            matchEnd = m.index + m[0].length;
          }
        } else {
          const haystack = caseSensitive ? line : line.toLowerCase();
          const idx = haystack.indexOf(literalNeedle);
          if (idx !== -1) {
            isMatch = true;
            matchStart = idx;
            matchEnd = idx + pattern.length;
          }
        }

        if (isMatch) {
          if (outputMode === "filesWithoutMatch") {
            fileMatched = true;
            break;
          }
          if (lineFilter && !lineFilter(formatLineForFilter(file.relativePath, i + 1, line, outputMode))) {
            continue;
          }

          fileMatchCount++;
          const { isDefinition, isImport } = classifyLine(line, { start: matchStart, end: matchEnd }, file.relativePath);

          if (fileCountsMap) {
            totalCountMatches++;
            const existing = fileCountsMap.get(file.relativePath);
            if (existing) {
              existing.count++;
              if (isDefinition) existing.isDefinition = true;
            } else {
              fileCountsMap.set(file.relativePath, { filePath: file.relativePath, count: 1, isDefinition });
            }
            if (maxPerFile !== undefined && fileMatchCount >= maxPerFile) {
              break;
            }
            continue;
          }

          // Collect context lines
          let contextBefore: string[] | undefined;
          let contextAfter: string[] | undefined;
          if (outputMode === "matches" && (contextBeforeLines > 0 || contextAfterLines > 0)) {
            if (contextBeforeLines > 0) {
              const startBefore = Math.max(0, i - contextBeforeLines);
              contextBefore = lines.slice(startBefore, i);
            }
            if (contextAfterLines > 0) {
              const endAfter = Math.min(lines.length, i + 1 + contextAfterLines);
              contextAfter = lines.slice(i + 1, endAfter);
            }
          }

          matches.push({
            filePath: file.relativePath,
            lineNumber: i + 1,
            lineContent: line,
            isDefinition,
            isImport,
            matchStart,
            matchEnd,
            contextBefore,
            contextAfter,
          });

          if (outputMode === "files" || (maxPerFile !== undefined && fileMatchCount >= maxPerFile)) {
            break;
          }

          // Early break if matches exceeded max scan capacity
          if (outputMode === "matches" && matches.length >= 300) {
            scanTruncated = true;
            break;
          }
        }
      }

      if (outputMode === "filesWithoutMatch" && !fileMatched) {
        if (!lineFilter || lineFilter(file.relativePath)) {
          matches.push({
            filePath: file.relativePath,
            lineNumber: 1,
            lineContent: "",
            isDefinition: false,
            isImport: false,
            matchStart: 0,
            matchEnd: 0,
          });
        }
      } else if (fileCountsMap && options?.includeZeroCountFiles && fileMatchCount === 0) {
        fileCountsMap.set(file.relativePath, { filePath: file.relativePath, count: 0, isDefinition: false });
      }

      if (outputMode === "matches" && matches.length >= 300) {
        scanTruncated = true;
        break;
      }
    }

    if (fileCountsMap) {
      const sorted = [...fileCountsMap.values()].sort((a, b) => {
        if (a.isDefinition && !b.isDefinition) return -1;
        if (!a.isDefinition && b.isDefinition) return 1;
        return b.count - a.count;
      });
      return {
        matches: [],
        totalMatched: totalCountMatches,
        filesSearched,
        fileCounts: sorted.slice(offset, offset + limit),
        totalFiles: sorted.length,
      };
    }

    // Fuzzy fallback: if exact/regex search produced zero hits, try fuzzy match on lines
    if (outputMode === "matches" && matches.length === 0 && options?.enableFuzzyFallback !== false && pattern.length >= 3) {
      const first = new TopK<IndexedFile>(50, (a, b) => b.frecencyScore - a.frecencyScore);
      for (const file of candidateFiles) first.add(file);
      for await (const { file, content } of this.readCandidates(first.sorted())) {
        const lines = content.lines;
        if (!lines) continue;
        let fileMatchCount = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const declaration = classifyLine(line, undefined, file.relativePath);
          const symbolMatch = declaration.definedSymbol ? fuzzyMatch(pattern, declaration.definedSymbol) : null;
          // A greedy whole-line alignment can consume keyword characters
          // before reaching the name (e.g. the 'n' in `function Needle`). Give
          // declared names their own alignment, without promoting initializer
          // or return-type usages on the same declaration line.
          const fuzzyRes = symbolMatch && symbolMatch.score >= 50 && declaration.symbolStart !== undefined
            ? { ...symbolMatch, matchRanges: symbolMatch.matchRanges.map(([a, b]): [number, number] =>
              [a + declaration.symbolStart!, b + declaration.symbolStart!]) }
            : fuzzyMatch(pattern, line);
          if (fuzzyRes && fuzzyRes.score >= 50 && fuzzyRes.matchRanges.length > 0) {
            if (lineFilter && !lineFilter(formatLineForFilter(file.relativePath, i + 1, line, "matches"))) {
              continue;
            }
            fileMatchCount++;
            const { isDefinition, isImport } = classifyLine(line, {
              start: fuzzyRes.matchRanges[0][0], end: fuzzyRes.matchRanges[0][1], ranges: fuzzyRes.matchRanges,
            }, file.relativePath);
            matches.push({
              filePath: file.relativePath,
              lineNumber: i + 1,
              lineContent: line,
              isDefinition,
              isImport,
              matchStart: fuzzyRes.matchRanges[0][0],
              matchEnd: fuzzyRes.matchRanges[0][1],
            });
            if (maxPerFile !== undefined && fileMatchCount >= maxPerFile) {
              break;
            }
            if (matches.length >= 100) {
              scanTruncated = true;
              break;
            }
          }
        }
        if (matches.length >= 100) {
          scanTruncated = true;
          break;
        }
      }
    }

    // Sort matches: definitions first, then usages, then imports
    matches.sort((a, b) => {
      if (a.isDefinition && !b.isDefinition) return -1;
      if (!a.isDefinition && b.isDefinition) return 1;
      if (a.isImport && !b.isImport) return 1;
      if (!a.isImport && b.isImport) return -1;
      return 0;
    });

    const totalMatched = matches.length;
    const paginated = matches.slice(offset, offset + limit);

    return { matches: paginated, totalMatched, filesSearched, ...(scanTruncated ? { truncated: true } : {}) };
  }

  /**
   * Search multiple patterns at once with OR logic
   */
  public async multiGrep(
    patterns: string[],
    options?: {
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
      includeZeroCountFiles?: boolean;
      lineFilters?: readonly LineFilterSpec[];
    }
  ): Promise<{ matches: SearchMatch[]; totalMatched: number; filesSearched: number; truncated?: boolean; fileCounts?: FileCountItem[]; totalFiles?: number }> {
    await this.scan();

    const outputMode = options?.outputMode ?? "matches";
    const lineFilter = compileLineFilters(options?.lineFilters);
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const maxPerFile = options?.maxPerFile;
    const contextBeforeLines = Math.max(0, options?.contextBefore ?? options?.context ?? 0);
    const contextAfterLines = Math.max(0, options?.contextAfter ?? options?.context ?? 0);
    const constraints = this.buildPathAndGlobConstraints(
      options?.path,
      options?.glob,
      options?.paths,
      options?.globs,
      options?.globConstraints,
      options?.excludeHidden,
    );
    const needles = patterns.map((pattern) => {
      const ignoreCase = options?.ignoreCase ?? (pattern.toLowerCase() === pattern);
      return { pattern, ignoreCase, needle: ignoreCase ? pattern.toLowerCase() : pattern };
    });

    const candidateFiles: IndexedFile[] = [];
    for (const file of this.files.values()) {
      if (BINARY_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase())) continue;
      if (
        matchesConstraints(file.relativePath, constraints, file.gitStatus) &&
        matchesDepthRange(file.relativePath, undefined, options?.maxDepth, constraints.includePaths)
      ) {
        candidateFiles.push(file);
      }
    }
    const ranked = rankFirstBatch(candidateFiles, (a, b) => b.frecencyScore - a.frecencyScore);

    const matches: SearchMatch[] = [];
    const fileCountsMap = outputMode === "count" ? new Map<string, FileCountItem>() : undefined;
    let totalCountMatches = 0;
    let filesSearched = 0;
    let scanTruncated = false;

    for await (const { file, content } of this.readCandidates(ranked)) {
      if (content.searched) filesSearched++;
      const lines = content.lines;
      if (!lines) continue;
      let fileMatched = false;
      let fileMatchCount = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let folded: string | undefined;
        let matchedThisLine = false;
        for (const { pattern, ignoreCase, needle } of needles) {
          const haystack = ignoreCase ? (folded ??= line.toLowerCase()) : line;
          const idx = haystack.indexOf(needle);
          if (idx !== -1) {
            if (outputMode === "filesWithoutMatch") {
              matchedThisLine = true;
              fileMatched = true;
              break;
            }
            if (lineFilter && !lineFilter(formatLineForFilter(file.relativePath, i + 1, line, outputMode))) {
              continue;
            }
            matchedThisLine = true;

            fileMatchCount++;
            const { isDefinition, isImport } = classifyLine(line, { start: idx, end: idx + pattern.length }, file.relativePath);

            if (fileCountsMap) {
              totalCountMatches++;
              const existing = fileCountsMap.get(file.relativePath);
              if (existing) {
                existing.count++;
                if (isDefinition) existing.isDefinition = true;
              } else {
                fileCountsMap.set(file.relativePath, { filePath: file.relativePath, count: 1, isDefinition });
              }
              break;
            }

            let contextBefore: string[] | undefined;
            let contextAfter: string[] | undefined;
            if (outputMode === "matches" && (contextBeforeLines > 0 || contextAfterLines > 0)) {
              if (contextBeforeLines > 0) {
                const startBefore = Math.max(0, i - contextBeforeLines);
                contextBefore = lines.slice(startBefore, i);
              }
              if (contextAfterLines > 0) {
                const endAfter = Math.min(lines.length, i + 1 + contextAfterLines);
                contextAfter = lines.slice(i + 1, endAfter);
              }
            }

            matches.push({
              filePath: file.relativePath,
              lineNumber: i + 1,
              lineContent: line,
              isDefinition,
              isImport,
              matchStart: idx,
              matchEnd: idx + pattern.length,
              contextBefore,
              contextAfter,
              pattern,
            });
            break; // Matched at least one pattern for this line
          }
        }

        if (matchedThisLine && (outputMode === "filesWithoutMatch" || outputMode === "files")) {
          break;
        }
        if (matchedThisLine && maxPerFile !== undefined && fileMatchCount >= maxPerFile) {
          break;
        }
        if (outputMode === "matches" && matches.length >= 250) {
          scanTruncated = true;
          break;
        }
      }
      if (outputMode === "filesWithoutMatch" && !fileMatched) {
        if (!lineFilter || lineFilter(file.relativePath)) {
          matches.push({
            filePath: file.relativePath,
            lineNumber: 1,
            lineContent: "",
            isDefinition: false,
            isImport: false,
            matchStart: 0,
            matchEnd: 0,
          });
        }
      } else if (fileCountsMap && options?.includeZeroCountFiles && fileMatchCount === 0) {
        fileCountsMap.set(file.relativePath, { filePath: file.relativePath, count: 0, isDefinition: false });
      }
      if (outputMode === "matches" && matches.length >= 250) {
        scanTruncated = true;
        break;
      }
    }

    if (fileCountsMap) {
      const sorted = [...fileCountsMap.values()].sort((a, b) => {
        if (a.isDefinition && !b.isDefinition) return -1;
        if (!a.isDefinition && b.isDefinition) return 1;
        return b.count - a.count;
      });
      return {
        matches: [],
        totalMatched: totalCountMatches,
        filesSearched,
        fileCounts: sorted.slice(offset, offset + limit),
        totalFiles: sorted.length,
      };
    }

    matches.sort((a, b) => {
      if (a.isDefinition && !b.isDefinition) return -1;
      if (!a.isDefinition && b.isDefinition) return 1;
      if (a.isImport && !b.isImport) return 1;
      if (!a.isImport && b.isImport) return -1;
      return 0;
    });

    const totalMatched = matches.length;
    return {
      matches: matches.slice(offset, offset + limit),
      totalMatched,
      filesSearched,
      ...(scanTruncated ? { truncated: true } : {}),
    };
  }
}
