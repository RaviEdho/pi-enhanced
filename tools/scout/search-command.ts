import { existsSync } from "node:fs";
import path from "node:path";
import type { GrepOutputMode } from "./types.js";

const MAX_DIRECTORY_DEPTH = 15;

export type ParsedSearchCommand =
  | {
      type: "grep";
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
      offset?: number;
      cursor?: string;
      outputMode?: GrepOutputMode;
      countTotalOnly?: boolean;
      cwd?: string;
    }
  | {
      type: "find";
      pattern?: string;
      patterns?: string[];
      path?: string;
      paths?: string[];
      findType?: "file" | "directory";
      depth?: number;
      limit?: number;
      offset?: number;
      cursor?: string;
      countTotalOnly?: boolean;
      cwd?: string;
    };

interface ParseMeta {
  requiresXargsZero?: boolean;
  requiresPipe?: boolean;
}

interface InternalParseResult {
  cmd: ParsedSearchCommand;
  meta?: ParseMeta;
}

export interface SplitResult {
  tokens: string[];
  hasPipesOrRedirection: boolean;
}

type ShellOp = "|" | "&&" | "||" | ";";

interface ShellWord {
  kind: "word";
  value: string;
  quoted: boolean;
}

interface ShellOperator {
  kind: "op";
  value: ShellOp;
}

type ShellToken = ShellWord | ShellOperator;

const RG_TYPE_MAP: Record<string, string> = {
  ts: "*.{ts,tsx}",
  typescript: "*.{ts,tsx}",
  js: "*.{js,jsx,mjs,cjs}",
  javascript: "*.{js,jsx,mjs,cjs}",
  py: "*.py",
  python: "*.py",
  rs: "*.rs",
  rust: "*.rs",
  go: "*.go",
  java: "*.java",
  kt: "*.{kt,kts}",
  kotlin: "*.{kt,kts}",
  rb: "*.rb",
  ruby: "*.rb",
  php: "*.php",
  c: "*.{c,h}",
  cpp: "*.{cpp,cc,cxx,hpp,hh,h}",
  cs: "*.cs",
  csharp: "*.cs",
  swift: "*.swift",
  scala: "*.scala",
  sh: "*.{sh,bash,zsh}",
  bash: "*.{sh,bash}",
  zsh: "*.zsh",
  md: "*.{md,markdown}",
  markdown: "*.{md,markdown}",
  json: "*.json",
  yaml: "*.{yaml,yml}",
  yml: "*.{yaml,yml}",
  toml: "*.toml",
  xml: "*.xml",
  html: "*.{html,htm}",
  css: "*.css",
  scss: "*.{scss,sass}",
  sql: "*.sql",
  proto: "*.proto",
  graphql: "*.{graphql,gql}",
  vue: "*.vue",
  svelte: "*.svelte",
  astro: "*.astro",
  lua: "*.lua",
  zig: "*.zig",
  elixir: "*.{ex,exs}",
  ex: "*.{ex,exs}",
  hs: "*.hs",
  haskell: "*.hs",
  tf: "*.{tf,tfvars}",
  terraform: "*.{tf,tfvars}",
  nix: "*.nix",
  docker: "*Dockerfile*",
  make: "*Makefile*",
  cmake: "*.{cmake,CMakeLists.txt}",
};

/**
 * Split shell command string into tokens, preserving quoted arguments,
 * backslashes in regex patterns, and detecting unquoted shell operators.
 */
export function splitShellTokens(cmd: string): SplitResult {
  const tokens: string[] = [];
  let current = "";
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let hasPipesOrRedirection = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];

    // Inside single quotes: all characters are literal, NO escape processing
    if (inSingleQuote) {
      if (ch === "'") {
        inSingleQuote = false;
      } else {
        current += ch;
      }
      continue;
    }

    // Inside double quotes: only \", \\, \$, \` are escaped; others keep backslash
    if (inDoubleQuote) {
      if (ch === '"') {
        inDoubleQuote = false;
      } else if (ch === "\\") {
        const next = i + 1 < cmd.length ? cmd[i + 1] : "";
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += "\\";
        }
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes: check quote openers
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      continue;
    }

    // Outside quotes: check unquoted shell operators
    if (ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<" || ch === "`" || ch === "\n") {
      hasPipesOrRedirection = true;
      continue;
    }

    // Outside quotes: backslash escape
    if (ch === "\\") {
      const next = i + 1 < cmd.length ? cmd[i + 1] : "";
      if (/\s/.test(next) || next === '"' || next === "'" || next === "\\") {
        current += next;
        i++;
      } else {
        // Keep backslash for regex constructs like \s, \w, \d
        current += "\\";
      }
      continue;
    }

    // Outside quotes: whitespace splits tokens
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return { tokens, hasPipesOrRedirection };
}

/**
 * Lex a shell command into words and operators while safely stripping
 * harmless redirections (`2>/dev/null`, `2>&1`, `</dev/null`) and rejecting
 * command substitutions, subshells, stdout file redirections, and scripts.
 */
function tokenizeShellCommand(cmd: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let current = "";
  let hasToken = false;
  let tokenQuoted = false;
  let inDoubleQuote = false;
  let inSingleQuote = false;

  const flushWord = () => {
    if (hasToken) {
      tokens.push({ kind: "word", value: current, quoted: tokenQuoted });
      current = "";
      hasToken = false;
      tokenQuoted = false;
    }
  };

  const skipSpaces = (idx: number): number => {
    let j = idx;
    while (j < cmd.length && (cmd[j] === " " || cmd[j] === "\t")) j++;
    return j;
  };

  const readSimpleTarget = (startIdx: number): { value: string; nextIdx: number } | null => {
    let j = skipSpaces(startIdx);
    if (j >= cmd.length) return null;
    let val = "";
    let q: "" | "'" | '"' = "";
    while (j < cmd.length) {
      const c = cmd[j];
      if (q) {
        if (c === q) {
          q = "";
          j++;
          continue;
        }
        if (q === '"' && (c === "`" || (c === "$" && cmd[j + 1] === "("))) return null;
        if (q === '"' && c === "\\" && j + 1 < cmd.length) {
          val += cmd[j + 1];
          j += 2;
          continue;
        }
        val += c;
        j++;
      } else {
        if (c === "'" || c === '"') {
          q = c;
          j++;
          continue;
        }
        if (/[\s;|&<>()`$]/.test(c)) break;
        val += c;
        j++;
      }
    }
    if (q || !val) return null;
    return { value: val, nextIdx: j - 1 };
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];

    if (inSingleQuote) {
      if (ch === "'") {
        inSingleQuote = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDoubleQuote) {
      if (ch === '"') {
        inDoubleQuote = false;
      } else if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) {
        return null;
      } else if (ch === "\\") {
        const next = i + 1 < cmd.length ? cmd[i + 1] : "";
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else if (next === "\n") {
          i++;
        } else {
          current += "\\";
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      hasToken = true;
      tokenQuoted = true;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      hasToken = true;
      tokenQuoted = true;
      continue;
    }

    // Backslash escape outside quotes
    if (ch === "\\") {
      const next = i + 1 < cmd.length ? cmd[i + 1] : "";
      if (next === "\n") {
        // Line continuation
        i++;
        continue;
      }
      if (next === "\r" && cmd[i + 2] === "\n") {
        i += 2;
        continue;
      }
      hasToken = true;
      if (
        /\s/.test(next) ||
        next === '"' ||
        next === "'" ||
        next === "\\" ||
        next === ";" ||
        next === "|" ||
        next === "&" ||
        next === "<" ||
        next === ">" ||
        next === "(" ||
        next === ")" ||
        next === "`" ||
        next === "$"
      ) {
        if (next === "(" || next === ")" || next === ";" || next === "|" || next === "&") {
          tokenQuoted = true;
        }
        current += next;
        i++;
      } else {
        current += "\\";
      }
      continue;
    }

    // Reject command substitution, subshells, newlines, and unquoted comments
    if (ch === "`" || ch === "(" || ch === ")" || ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "$" && (cmd[i + 1] === "(" || cmd[i + 1] === "'")) {
      return null;
    }
    if (ch === "#" && !hasToken) {
      return null;
    }

    // Redirections
    if (ch === ">" || ch === "<") {
      // Check if preceded immediately by a single digit fd (e.g. `2>/dev/null`)
      let fd: string | undefined;
      if (hasToken && (current === "1" || current === "2")) {
        fd = current;
        current = "";
        hasToken = false;
        tokenQuoted = false;
      } else {
        flushWord();
      }

      // Process substitution <( or >( or here-doc <<
      if (cmd[i + 1] === "(" || (ch === "<" && cmd[i + 1] === "<")) {
        return null;
      }

      if (ch === "<") {
        if (fd && fd !== "0") return null;
        const target = readSimpleTarget(i + 1);
        if (!target || target.value !== "/dev/null") return null;
        i = target.nextIdx;
        continue;
      }

      // ch === ">"
      let opIdx = i + 1;
      if (cmd[opIdx] === ">") opIdx++;
      else if (cmd[opIdx] === "|") return null;

      if (fd === "2") {
        if (cmd[opIdx] === "&" && cmd[opIdx + 1] === "1") {
          i = opIdx + 1;
          continue;
        }
        const target = readSimpleTarget(opIdx);
        if (!target || target.value !== "/dev/null") return null;
        i = target.nextIdx;
        continue;
      }

      // Reject stdout redirections (`>`, `>>`, `1>`, `&>`)
      return null;
    }

    // Operators: |, ||, &&, ; (reject bare & or &>)
    if (ch === "|") {
      flushWord();
      if (cmd[i + 1] === "|") {
        tokens.push({ kind: "op", value: "||" });
        i++;
      } else {
        tokens.push({ kind: "op", value: "|" });
      }
      continue;
    }
    if (ch === "&") {
      flushWord();
      if (cmd[i + 1] === "&") {
        tokens.push({ kind: "op", value: "&&" });
        i++;
        continue;
      }
      return null;
    }
    if (ch === ";") {
      flushWord();
      tokens.push({ kind: "op", value: ";" });
      continue;
    }

    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }

    hasToken = true;
    current += ch;
  }

  if (inSingleQuote || inDoubleQuote) {
    return null;
  }

  flushWord();

  // Reject unquoted standalone `{` / `}` brace groups
  for (const tok of tokens) {
    if (tok.kind === "word" && !tok.quoted && (tok.value === "{" || tok.value === "}")) {
      return null;
    }
  }

  return tokens;
}

interface CommandSegment {
  words: ShellWord[];
  nextOp?: ShellOp;
}

function splitIntoSegments(tokens: ShellToken[]): CommandSegment[] | null {
  const segments: CommandSegment[] = [];
  let words: ShellWord[] = [];

  for (const tok of tokens) {
    if (tok.kind === "word") {
      words.push(tok);
    } else {
      if (words.length === 0) return null;
      segments.push({ words, nextOp: tok.value });
      words = [];
    }
  }

  if (words.length === 0) {
    // Allow trailing `;` only? Safer to reject trailing operators except empty.
    return null;
  }
  segments.push({ words });
  return segments;
}

interface UnwrappedCommand {
  words: ShellWord[];
  scoutOffset?: number;
  scoutCursor?: string;
}

/**
 * Strip safe environment assignments and command wrappers (`env`, `command`, `nice`, `timeout`),
 * capturing optional `SCOUT_OFFSET` / `SCOUT_CURSOR` pagination assignments.
 */
function unwrapCommandWords(words: ShellWord[]): UnwrappedCommand | null {
  let idx = 0;
  let scoutOffset: number | undefined;
  let scoutCursor: string | undefined;

  const captureEnvAssignment = (assignment: string) => {
    const eq = assignment.indexOf("=");
    if (eq <= 0) return;
    const key = assignment.slice(0, eq);
    const val = assignment.slice(eq + 1);
    if (key === "SCOUT_OFFSET") {
      const n = parseInt(val, 10);
      if (!isNaN(n) && n >= 0) scoutOffset = n;
    } else if (key === "SCOUT_CURSOR" && val.trim()) {
      scoutCursor = val.trim();
    }
  };

  while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx].value)) {
    captureEnvAssignment(words[idx].value);
    idx++;
  }
  if (idx >= words.length) return null;

  let progressed = true;
  while (progressed && idx < words.length) {
    progressed = false;
    const bin = path.basename(words[idx].value).toLowerCase();

    if (bin === "env") {
      idx++;
      while (idx < words.length) {
        const w = words[idx].value;
        if (w === "--") {
          idx++;
          break;
        }
        if (w === "-i" || w === "--ignore-environment" || w === "-0" || w === "--null") {
          idx++;
          continue;
        }
        if ((w === "-u" || w === "--unset") && idx + 1 < words.length) {
          idx += 2;
          continue;
        }
        if (w.startsWith("--unset=")) {
          idx++;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
          captureEnvAssignment(w);
          idx++;
          continue;
        }
        if (w.startsWith("-")) return null;
        break;
      }
      progressed = true;
      continue;
    }

    if (bin === "command") {
      idx++;
      while (idx < words.length && words[idx].value.startsWith("-")) {
        const w = words[idx].value;
        if (w === "--") {
          idx++;
          break;
        }
        // `command -v` / `command -V` inspect existence rather than running search
        return null;
      }
      progressed = true;
      continue;
    }

    if (bin === "nice") {
      idx++;
      if (idx < words.length && (words[idx].value === "-n" || words[idx].value === "--adjustment")) {
        idx += 2;
      } else if (idx < words.length && /^-\d+$/.test(words[idx].value)) {
        idx++;
      } else if (idx < words.length && words[idx].value.startsWith("--adjustment=")) {
        idx++;
      }
      progressed = true;
      continue;
    }

    if (bin === "timeout") {
      idx++;
      while (idx < words.length && words[idx].value.startsWith("-")) {
        const w = words[idx].value;
        if (w === "--") {
          idx++;
          break;
        }
        if (w === "-s" || w === "--signal" || w === "-k" || w === "--kill-after") {
          idx += 2;
          continue;
        }
        if (
          w.startsWith("--signal=") ||
          w.startsWith("--kill-after=") ||
          w === "--preserve-status" ||
          w === "--foreground" ||
          w === "-v" ||
          w === "--verbose"
        ) {
          idx++;
          continue;
        }
        return null;
      }
      // Consume duration argument
      if (idx >= words.length) return null;
      idx++;
      progressed = true;
    }
  }

  return idx < words.length ? { words: words.slice(idx), scoutOffset, scoutCursor } : null;
}

function combineCdPath(prevCwd: string | undefined, nextDir: string): string {
  if (!prevCwd || nextDir === "~" || nextDir.startsWith("~/") || path.isAbsolute(nextDir)) {
    return nextDir;
  }
  return path.posix.join(prevCwd.replace(/\\/g, "/"), nextDir.replace(/\\/g, "/")) || ".";
}

function parseCdSegment(words: ShellWord[]): string | null {
  const args = words.map((w) => w.value);
  if (args[0] !== "cd") return null;
  let target: string | undefined;
  let endOpts = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (!endOpts && a === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && (a === "-L" || a === "-P" || a === "-e")) {
      continue;
    }
    if (!endOpts && a === "-") {
      return null;
    }
    if (!endOpts && a.startsWith("-")) {
      return null;
    }
    if (target !== undefined) return null;
    target = a;
  }
  return target ?? "~";
}

/**
 * Attempt to parse a shell search command (including safe wrappers, `cd <dir> && ...`,
 * `2>/dev/null`, `|| true`, and read-only pipelines like `| head -n 20` or `find ... | grep ...`).
 * Returns null if the command cannot be faithfully executed by Scout.
 */
export function parseSearchCommand(rawCmd: string): ParsedSearchCommand | null {
  const trimmed = rawCmd.trim();
  if (!trimmed) return null;

  const tokens = tokenizeShellCommand(trimmed);
  if (!tokens || tokens.length === 0) return null;

  const segments = splitIntoSegments(tokens);
  if (!segments || segments.length === 0) return null;

  // Strip trailing `|| true`, `|| :`, `; true`, `; :`
  if (segments.length >= 2) {
    const prevOp = segments[segments.length - 2].nextOp;
    const last = segments[segments.length - 1];
    if (
      (prevOp === "||" || prevOp === ";") &&
      last.words.length === 1 &&
      (last.words[0].value === "true" || last.words[0].value === ":")
    ) {
      segments.pop();
      segments[segments.length - 1].nextOp = undefined;
    }
  }

  // Consume leading `cd <dir> && ...` or `cd <dir> ; ...`
  let cwdPrefix: string | undefined;
  while (segments.length >= 2) {
    const first = segments[0];
    if (first.nextOp !== "&&" && first.nextOp !== ";") break;
    const cdDir = parseCdSegment(first.words);
    if (!cdDir) break;
    cwdPrefix = combineCdPath(cwdPrefix, cdDir);
    segments.shift();
  }

  // Remaining segments must form a pure pipeline (only `|`)
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].nextOp !== "|") {
      return null;
    }
  }

  const unwrappedPrimary = unwrapCommandWords(segments[0].words);
  if (!unwrappedPrimary || unwrappedPrimary.words.length === 0) return null;

  let state = parsePrimarySearchWords(unwrappedPrimary.words);
  if (!state) return null;

  if (cwdPrefix) {
    state.cmd.cwd = combineCdPath(cwdPrefix, state.cmd.cwd ?? ".");
    if (state.cmd.cwd === ".") state.cmd.cwd = cwdPrefix;
  }
  if (unwrappedPrimary.scoutOffset !== undefined) {
    state.cmd.offset = unwrappedPrimary.scoutOffset;
  }
  if (unwrappedPrimary.scoutCursor) {
    state.cmd.cursor = unwrappedPrimary.scoutCursor;
  }

  // Apply downstream pipe stages (`| head`, `| tail -n +K`, `| sed -n`, `| wc -l`, `| xargs grep`, `| grep ...`)
  for (let i = 1; i < segments.length; i++) {
    const unwrappedStage = unwrapCommandWords(segments[i].words);
    if (!unwrappedStage || unwrappedStage.words.length === 0) return null;
    state = applyPipeStage(state, unwrappedStage.words);
    if (!state) return null;
  }

  if (state.meta?.requiresXargsZero || state.meta?.requiresPipe) {
    return null;
  }

  return state.cmd;
}

function parsePrimarySearchWords(words: ShellWord[]): InternalParseResult | null {
  const rawBin = words[0].value;
  const bin = path.basename(rawBin).toLowerCase().replace(/\.exe$/, "");
  const args = words.slice(1).map((w) => w.value);

  if (bin === "rg" || bin === "ripgrep") {
    const cmd = parseRgCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "grep" || bin === "egrep" || bin === "fgrep") {
    const cmd = parseGrepCommand(args, {
      extended: bin === "egrep",
      literal: bin === "fgrep",
    });
    return cmd ? { cmd } : null;
  }
  if (bin === "ag") {
    const cmd = parseAgCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "ack" || bin === "ack-grep") {
    const cmd = parseAckCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "git") {
    return parseGitSearchCommand(args);
  }
  if (bin === "find") {
    return parseFindCommand(words.slice(1));
  }
  if (bin === "fd" || bin === "fdfind") {
    const cmd = parseFdCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "tree") {
    const cmd = parseTreeCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "ls") {
    return parseLsCommand(args);
  }
  if (bin === "select-string" || bin === "sls") {
    const cmd = parseSelectStringCommand(args);
    return cmd ? { cmd } : null;
  }
  if (bin === "get-childitem" || bin === "gci") {
    const cmd = parseGetChildItemCommand(args);
    return cmd ? { cmd } : null;
  }

  return null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Convert POSIX Basic Regular Expression (BRE) syntax (used by `grep` without `-E`/`-F`)
 * to JS RegExp syntax.
 */
function breToJsRegex(pattern: string): string {
  let out = "";
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (inClass) {
      out += ch;
      if (ch === "\\" && i + 1 < pattern.length) {
        out += pattern[++i];
      } else if (ch === "]") {
        inClass = false;
      }
      continue;
    }

    if (ch === "[") {
      inClass = true;
      out += ch;
      // Handle `[]...]` or `[^]...]`
      if (i + 1 < pattern.length && pattern[i + 1] === "^") {
        out += pattern[++i];
      }
      if (i + 1 < pattern.length && pattern[i + 1] === "]") {
        out += pattern[++i];
      }
      continue;
    }

    if (ch === "\\") {
      const next = i + 1 < pattern.length ? pattern[i + 1] : "";
      if (!next) {
        out += "\\";
        continue;
      }
      if (next === "|" || next === "(" || next === ")" || next === "+" || next === "?" || next === "{" || next === "}") {
        out += next;
        i++;
      } else {
        out += "\\" + next;
        i++;
      }
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "+" || ch === "?" || ch === "|" || ch === "{" || ch === "}") {
      out += "\\" + ch;
      continue;
    }

    out += ch;
  }

  return out;
}

function finalizeGrepPatterns(
  rawPatterns: string[],
  options: {
    literal?: boolean;
    wordRegexp?: boolean;
    lineRegexp?: boolean;
    bre?: boolean;
    ignoreCase?: boolean;
    paths: string[];
    globs: string[];
    context?: number;
    limit?: number;
    outputMode?: GrepOutputMode;
    cwd?: string;
  }
): ParsedSearchCommand | null {
  if (rawPatterns.length === 0) return null;

  let literal = options.literal;
  let ignoreCase = options.ignoreCase;
  let patterns = [...rawPatterns];

  if (options.bre && !literal) {
    patterns = patterns.map(breToJsRegex);
  }

  // Handle leading inline PCRE flag `(?i)` cleanly; abort on unsupported inline flags or `\K`
  if (!literal) {
    const cleaned: string[] = [];
    for (const p of patterns) {
      let pat = p;
      if (pat.startsWith("(?i)")) {
        ignoreCase = true;
        pat = pat.slice(4);
      }
      if (/\(\?[imsxU-]+[:)]|\\K/.test(pat)) {
        return null;
      }
      cleaned.push(pat);
    }
    patterns = cleaned;
  }

  if (options.wordRegexp || options.lineRegexp) {
    if (literal) {
      patterns = patterns.map(escapeRegExp);
      literal = false;
    }
    if (options.wordRegexp) {
      patterns = patterns.map((p) => `\\b(?:${p})\\b`);
    }
    if (options.lineRegexp) {
      patterns = patterns.map((p) => `^(?:${p})$`);
    }
  }

  // Route wildcard path arguments (e.g. `src/*.ts`, `tools/**/*.ts`) to globs rather than literal includePaths
  const realPaths: string[] = [];
  const allGlobs = [...options.globs];
  for (const p of options.paths) {
    if (p.includes("*") || p.includes("?")) {
      allGlobs.push(p.replace(/^\.\//, ""));
    } else {
      realPaths.push(p);
    }
  }

  // Combine multiple globs neatly: merge positive `*.ext` globs into `*.{ext1,ext2}` when possible
  const normalizedGlobs = normalizeGlobList(allGlobs);

  let pattern: string | undefined;
  let multiPatterns: string[] | undefined;

  if (patterns.length === 1) {
    pattern = patterns[0];
  } else if (literal) {
    multiPatterns = patterns;
  } else {
    pattern = patterns.map((p) => `(?:${p})`).join("|");
  }

  const paths = realPaths.length > 0 ? realPaths : undefined;

  return {
    type: "grep",
    pattern,
    patterns: multiPatterns,
    path: paths?.[0],
    paths: paths && paths.length > 1 ? paths : undefined,
    glob: normalizedGlobs[0],
    globs: normalizedGlobs.length > 1 ? normalizedGlobs : undefined,
    ignoreCase,
    literal,
    context: options.context,
    limit: options.limit,
    outputMode: options.outputMode,
    cwd: options.cwd,
  };
}

function normalizeGlobList(rawGlobs: string[]): string[] {
  const positives: string[] = [];
  const negatives: string[] = [];

  for (const raw of rawGlobs) {
    const g = raw.trim();
    if (!g) continue;
    if (g.startsWith("!")) {
      if (!negatives.includes(g)) negatives.push(g);
    } else if (!positives.includes(g)) {
      positives.push(g);
    }
  }

  // Merge simple extension globs (`*.ts`, `*.{ts,tsx}`) so single-glob callers still get all of them
  const extItems: string[] = [];
  const otherPositives: string[] = [];
  for (const p of positives) {
    const single = p.match(/^\*\.([a-zA-Z0-9_-]+)$/);
    const brace = p.match(/^\*\.\{([a-zA-Z0-9_,-]+)\}$/);
    if (single) {
      extItems.push(single[1]);
    } else if (brace) {
      for (const e of brace[1].split(",")) {
        if (e.trim()) extItems.push(e.trim());
      }
    } else {
      otherPositives.push(p);
    }
  }

  const result: string[] = [];
  if (extItems.length > 0) {
    const unique = [...new Set(extItems)];
    result.push(unique.length === 1 ? `*.${unique[0]}` : `*.{${unique.join(",")}}`);
  }
  result.push(...otherPositives, ...negatives);
  return result;
}

function expandRgType(typeName: string, negated: boolean): string {
  const mapped = RG_TYPE_MAP[typeName.toLowerCase()] ?? `*.${typeName}`;
  return negated ? `!${mapped}` : mapped;
}

function parseRgCommand(args: string[]): ParsedSearchCommand | null {
  let isFilesMode = false;
  const regexPatterns: string[] = [];
  const globs: string[] = [];
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  let context: number | undefined;
  let limit: number | undefined;
  let outputMode: GrepOutputMode | undefined;
  let wordRegexp = false;
  let lineRegexp = false;

  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "--files") {
      isFilesMode = true;
      continue;
    }
    if (arg === "--ignore-case") {
      ignoreCase = true;
      continue;
    }
    if (arg === "--case-sensitive") {
      ignoreCase = false;
      continue;
    }
    if (arg === "--smart-case") {
      ignoreCase = undefined;
      continue;
    }
    if (arg === "--fixed-strings") {
      literal = true;
      continue;
    }
    if (arg === "--word-regexp") {
      wordRegexp = true;
      continue;
    }
    if (arg === "--line-regexp") {
      lineRegexp = true;
      continue;
    }

    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--count" || arg === "--count-matches") {
      if (outputMode !== "files") outputMode = "count";
      continue;
    }

    // Output-shape, match-inverting, or visibility-changing flags
    if (
      arg === "--files-without-match" ||
      arg === "--only-matching" ||
      arg === "--invert-match" ||
      arg === "--quiet" ||
      arg === "--multiline" ||
      arg === "--json" ||
      arg === "--vimgrep" ||
      arg === "--stats" ||
      arg === "--hidden" ||
      arg === "--no-ignore" ||
      arg === "--unrestricted" ||
      arg === "--replace" ||
      arg === "--file" ||
      arg === "-." ||
      arg.startsWith("--replace=") ||
      arg.startsWith("--file=")
    ) {
      return null;
    }

    if (arg === "--regexp") {
      if (i + 1 >= args.length) return null;
      regexPatterns.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--regexp=")) {
      regexPatterns.push(arg.slice(9));
      continue;
    }

    if (arg === "--glob" || arg === "--iglob") {
      if (i + 1 >= args.length) return null;
      globs.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--glob=")) {
      globs.push(arg.slice(7));
      continue;
    }
    if (arg.startsWith("--iglob=")) {
      globs.push(arg.slice(8));
      continue;
    }

    if (arg === "--type") {
      if (i + 1 >= args.length) return null;
      globs.push(expandRgType(args[++i], false));
      continue;
    }
    if (arg.startsWith("--type=")) {
      globs.push(expandRgType(arg.slice(7), false));
      continue;
    }
    if (arg === "--type-not") {
      if (i + 1 >= args.length) return null;
      globs.push(expandRgType(args[++i], true));
      continue;
    }
    if (arg.startsWith("--type-not=")) {
      globs.push(expandRgType(arg.slice(11), true));
      continue;
    }

    if (arg === "--context" || arg === "--after-context" || arg === "--before-context") {
      if (i + 1 < args.length) {
        const val = parseInt(args[++i], 10);
        if (!isNaN(val)) context = Math.max(context ?? 0, val);
      }
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const val = parseInt(arg.slice(arg.indexOf("=") + 1), 10);
      if (!isNaN(val)) context = Math.max(context ?? 0, val);
      continue;
    }

    if (arg === "--max-count") {
      if (i + 1 < args.length) {
        const val = parseInt(args[++i], 10);
        if (!isNaN(val)) limit = val;
      }
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parseInt(arg.slice(12), 10);
      if (!isNaN(val)) limit = val;
      continue;
    }

    // Long flags with arguments that can be safely skipped
    if (
      arg === "--max-depth" ||
      arg === "--encoding" ||
      arg === "--sort" ||
      arg === "--sortr" ||
      arg === "--path-separator" ||
      arg === "--color" ||
      arg === "--colors" ||
      arg === "--max-columns" ||
      arg === "--threads" ||
      arg === "--engine" ||
      arg === "--ignore-file"
    ) {
      if (i + 1 < args.length) i++;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }

    // Short flag or short flag cluster
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "s") ignoreCase = false;
        else if (c === "S") ignoreCase = undefined;
        else if (c === "F") literal = true;
        else if (c === "w") wordRegexp = true;
        else if (c === "x") lineRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "c") {
          if (outputMode !== "files") outputMode = "count";
        } else if (c === "v" || c === "o" || c === "q" || c === "U" || c === "u" || c === "f" || c === "r") {
          return null;
        } else if (c === "e") {
          const rest = arg.slice(j + 1);
          if (rest) regexPatterns.push(rest);
          else if (i + 1 < args.length) regexPatterns.push(args[++i]);
          else return null;
          break;
        } else if (c === "g") {
          const rest = arg.slice(j + 1);
          if (rest) globs.push(rest);
          else if (i + 1 < args.length) globs.push(args[++i]);
          else return null;
          break;
        } else if (c === "t" || c === "T") {
          const rest = arg.slice(j + 1);
          const typeVal = rest || (i + 1 < args.length ? args[++i] : "");
          if (!typeVal) return null;
          globs.push(expandRgType(typeVal, c === "T"));
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) context = Math.max(context ?? 0, val);
          break;
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) limit = val;
          break;
        } else if (c === "d" || c === "E" || c === "j" || c === "M") {
          if (!arg.slice(j + 1) && i + 1 < args.length) i++;
          break;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (isFilesMode) {
    const normalizedGlobs = normalizeGlobList(globs);
    const paths = positionals.length > 0 ? positionals : undefined;
    return {
      type: "find",
      path: paths?.[0],
      paths: paths && paths.length > 1 ? paths : undefined,
      pattern: normalizedGlobs.length === 1 ? normalizedGlobs[0] : undefined,
      patterns: normalizedGlobs.length > 1 ? normalizedGlobs : undefined,
    };
  }

  if (regexPatterns.length === 0 && positionals.length > 0) {
    regexPatterns.push(positionals.shift()!);
  }

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    lineRegexp,
    ignoreCase,
    paths: positionals,
    globs,
    context,
    limit,
    outputMode,
  });
}

function parseGrepCommand(
  args: string[],
  defaults: { extended?: boolean; literal?: boolean } = {}
): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: string[] = [];
  const excludeDirs: string[] = [];
  let ignoreCase: boolean | undefined;
  let literal = defaults.literal;
  let extended = defaults.extended ?? false;
  let perl = false;
  let context: number | undefined;
  let limit: number | undefined;
  let outputMode: GrepOutputMode | undefined;
  let wordRegexp = false;
  let lineRegexp = false;

  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "--extended-regexp") {
      extended = true;
      continue;
    }
    if (arg === "--basic-regexp") {
      extended = false;
      perl = false;
      continue;
    }
    if (arg === "--perl-regexp") {
      perl = true;
      continue;
    }
    if (arg === "--fixed-strings") {
      literal = true;
      continue;
    }
    if (arg === "--ignore-case") {
      ignoreCase = true;
      continue;
    }
    if (arg === "--word-regexp") {
      wordRegexp = true;
      continue;
    }
    if (arg === "--line-regexp") {
      lineRegexp = true;
      continue;
    }
    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--count" || arg === "--count-matches") {
      if (outputMode !== "files") outputMode = "count";
      continue;
    }

    if (
      arg === "--files-without-match" ||
      arg === "--only-matching" ||
      arg === "--invert-match" ||
      arg === "--quiet" ||
      arg === "--silent" ||
      arg === "--null" ||
      arg === "--file" ||
      arg.startsWith("--file=")
    ) {
      return null;
    }

    if (arg === "--regexp") {
      if (i + 1 >= args.length) return null;
      regexPatterns.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--regexp=")) {
      regexPatterns.push(arg.slice(9));
      continue;
    }

    if (arg === "--include") {
      if (i + 1 >= args.length) return null;
      globs.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--include=")) {
      globs.push(arg.slice(10));
      continue;
    }
    if (arg === "--exclude") {
      if (i + 1 >= args.length) return null;
      globs.push(`!${args[++i]}`);
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      globs.push(`!${arg.slice(10)}`);
      continue;
    }
    if (arg === "--exclude-dir") {
      if (i + 1 >= args.length) return null;
      excludeDirs.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--exclude-dir=")) {
      excludeDirs.push(arg.slice(14));
      continue;
    }

    if (arg === "--context" || arg === "--after-context" || arg === "--before-context") {
      if (i + 1 < args.length) {
        const val = parseInt(args[++i], 10);
        if (!isNaN(val)) context = Math.max(context ?? 0, val);
      }
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const val = parseInt(arg.slice(arg.indexOf("=") + 1), 10);
      if (!isNaN(val)) context = Math.max(context ?? 0, val);
      continue;
    }

    if (arg === "--max-count") {
      if (i + 1 < args.length) {
        const val = parseInt(args[++i], 10);
        if (!isNaN(val)) limit = val;
      }
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parseInt(arg.slice(12), 10);
      if (!isNaN(val)) limit = val;
      continue;
    }

    if (arg === "--directories" || arg === "--exclude-from" || arg === "--color" || arg === "--colour") {
      if (i + 1 < args.length) i++;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "F") literal = true;
        else if (c === "E") extended = true;
        else if (c === "P") perl = true;
        else if (c === "G") {
          extended = false;
          perl = false;
        } else if (c === "w") wordRegexp = true;
        else if (c === "x") lineRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "c") {
          if (outputMode !== "files") outputMode = "count";
        } else if (c === "L" || c === "v" || c === "o" || c === "q" || c === "Z" || c === "f") {
          return null;
        } else if (c === "e") {
          const rest = arg.slice(j + 1);
          if (rest) regexPatterns.push(rest);
          else if (i + 1 < args.length) regexPatterns.push(args[++i]);
          else return null;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) context = Math.max(context ?? 0, val);
          break;
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) limit = val;
          break;
        } else if (c === "d") {
          if (!arg.slice(j + 1) && i + 1 < args.length) i++;
          break;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (regexPatterns.length === 0 && positionals.length > 0) {
    regexPatterns.push(positionals.shift()!);
  }

  for (const dir of excludeDirs) {
    const clean = dir.replace(/^\{|\}$/g, "");
    for (const part of clean.split(",")) {
      const p = part.trim().replace(/\/+$/, "");
      if (p) globs.push(`!${p}/**`);
    }
  }

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    lineRegexp,
    bre: !extended && !literal && !perl,
    ignoreCase,
    paths: positionals,
    globs,
    context,
    limit,
    outputMode,
  });
}

function parseAgCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: string[] = [];
  let filenameSearchPattern: string | undefined;
  let isFilenameSearch = false;
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  let context: number | undefined;
  let limit: number | undefined;
  let outputMode: GrepOutputMode | undefined;
  let wordRegexp = false;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "--ignore-case") {
      ignoreCase = true;
      continue;
    }
    if (arg === "--case-sensitive") {
      ignoreCase = false;
      continue;
    }
    if (arg === "--smart-case") {
      ignoreCase = undefined;
      continue;
    }
    if (arg === "--literal") {
      literal = true;
      continue;
    }
    if (arg === "--word-regexp") {
      wordRegexp = true;
      continue;
    }
    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files") outputMode = "count";
      continue;
    }
    if (
      arg === "--files-without-matches" ||
      arg === "--invert-match" ||
      arg === "--only-matching" ||
      arg === "--hidden" ||
      arg === "--unrestricted" ||
      arg === "--skip-vcs-ignores" ||
      arg === "--vimgrep"
    ) {
      return null;
    }
    if (arg === "--max-count" && i + 1 < args.length) {
      const val = parseInt(args[++i], 10);
      if (!isNaN(val)) limit = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parseInt(arg.slice(12), 10);
      if (!isNaN(val)) limit = val;
      continue;
    }
    if ((arg === "--context" || arg === "--after" || arg === "--before") && i + 1 < args.length) {
      const val = parseInt(args[++i], 10);
      if (!isNaN(val)) context = Math.max(context ?? 0, val);
      continue;
    }
    if (arg === "--ignore" && i + 1 < args.length) {
      globs.push(`!${args[++i]}`);
      continue;
    }
    if (arg.startsWith("--ignore=")) {
      globs.push(`!${arg.slice(9)}`);
      continue;
    }
    if (arg.startsWith("--")) continue;

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "s") ignoreCase = false;
        else if (c === "S") ignoreCase = undefined;
        else if (c === "F" || c === "Q") literal = true;
        else if (c === "w") wordRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "c") {
          if (outputMode !== "files") outputMode = "count";
        } else if (c === "L" || c === "v" || c === "o" || c === "u" || c === "U") {
          return null;
        } else if (c === "g") {
          isFilenameSearch = true;
          const rest = arg.slice(j + 1);
          filenameSearchPattern = rest || (i + 1 < args.length ? args[++i] : undefined);
          break;
        } else if (c === "G") {
          const rest = arg.slice(j + 1);
          const pat = rest || (i + 1 < args.length ? args[++i] : "");
          // Convert simple regex extension filter like `\.ts$` to `*.ts`; reject arbitrary regexes
          const extMatch = pat.match(/^\\\.([a-zA-Z0-9_-]+)\$$/);
          if (extMatch) globs.push(`*.${extMatch[1]}`);
          else return null;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) context = Math.max(context ?? 0, val);
          break;
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) limit = val;
          break;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (isFilenameSearch) {
    const paths = positionals.length > 0 ? positionals : undefined;
    return {
      type: "find",
      pattern: filenameSearchPattern ? normalizeFindGlobPattern(filenameSearchPattern) : undefined,
      path: paths?.[0],
      paths: paths && paths.length > 1 ? paths : undefined,
      limit,
    };
  }

  if (positionals.length > 0) regexPatterns.push(positionals.shift()!);

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    ignoreCase,
    paths: positionals,
    globs,
    context,
    limit,
    outputMode,
  });
}

function parseAckCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: string[] = [];
  let isFilesOnly = false;
  let filenamePat: string | undefined;
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  let wordRegexp = false;
  let context: number | undefined;
  let outputMode: GrepOutputMode | undefined;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (arg === "--ignore-case") {
      ignoreCase = true;
      continue;
    }
    if (arg === "--smart-case") {
      ignoreCase = undefined;
      continue;
    }
    if (arg === "--literal") {
      literal = true;
      continue;
    }
    if (arg === "--word-regexp") {
      wordRegexp = true;
      continue;
    }
    if (arg === "--match" && i + 1 < args.length) {
      regexPatterns.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--match=")) {
      regexPatterns.push(arg.slice(8));
      continue;
    }
    if (arg === "--type" && i + 1 < args.length) {
      globs.push(expandRgType(args[++i], false));
      continue;
    }
    if (arg.startsWith("--type=")) {
      globs.push(expandRgType(arg.slice(7), false));
      continue;
    }
    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files") outputMode = "count";
      continue;
    }
    if (
      arg === "--files-without-matches" ||
      arg === "--invert-match" ||
      arg === "--output" ||
      arg.startsWith("--output=")
    ) {
      return null;
    }
    if (arg.startsWith("--")) {
      const longType = arg.slice(2);
      if (longType in RG_TYPE_MAP) {
        globs.push(expandRgType(longType, false));
      }
      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "S") ignoreCase = undefined;
        else if (c === "Q") literal = true;
        else if (c === "w") wordRegexp = true;
        else if (c === "f") isFilesOnly = true;
        else if (c === "g") {
          isFilesOnly = true;
          const rest = arg.slice(j + 1);
          filenamePat = rest || (i + 1 < args.length ? args[++i] : undefined);
          break;
        } else if (c === "l") {
          outputMode = "files";
        } else if (c === "c") {
          if (outputMode !== "files") outputMode = "count";
        } else if (c === "L" || c === "v" || c === "o" || c === "G" || c === "x") {
          return null;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) context = Math.max(context ?? 0, val);
          break;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (isFilesOnly) {
    const paths = positionals.length > 0 ? positionals : undefined;
    return {
      type: "find",
      pattern: filenamePat ? normalizeFindGlobPattern(filenamePat) : undefined,
      path: paths?.[0],
      paths: paths && paths.length > 1 ? paths : undefined,
    };
  }

  if (regexPatterns.length === 0 && positionals.length > 0) {
    regexPatterns.push(positionals.shift()!);
  }

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    ignoreCase,
    paths: positionals,
    globs,
    context,
    outputMode,
  });
}

function parseGitLsFilesCommand(args: string[], cwd?: string): InternalParseResult | null {
  let gitFilter: "modified" | "untracked" | "deleted" | undefined;
  const rawPaths: string[] = [];
  let seenDashDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (seenDashDash) {
      rawPaths.push(arg);
      continue;
    }
    if (arg === "--") {
      seenDashDash = true;
      continue;
    }
    if (arg === "-m" || arg === "--modified") {
      gitFilter = "modified";
      continue;
    }
    if (arg === "-o" || arg === "--others") {
      gitFilter = "untracked";
      continue;
    }
    if (arg === "-d" || arg === "--deleted") {
      gitFilter = "deleted";
      continue;
    }
    if (arg === "-c" || arg === "--cached" || arg === "--exclude-standard" || arg === "--full-name") {
      continue;
    }
    if (arg.startsWith("--exclude-from=") || arg.startsWith("--exclude-per-directory=")) {
      return null;
    }
    if (arg.startsWith("-")) {
      return null;
    }
    rawPaths.push(arg);
  }

  const paths: string[] = [];
  const globs: string[] = [];
  for (const p of rawPaths) {
    if (p.includes("*") || p.includes("?")) {
      globs.push(normalizeFindGlobPattern(p));
    } else {
      paths.push(p);
    }
  }

  const gitToken = gitFilter ? `git:${gitFilter}` : "";
  const patternParts = globs.length > 0
    ? globs.map((g) => [g, gitToken].filter(Boolean).join(" "))
    : gitToken
      ? [gitToken]
      : [];

  return {
    cmd: {
      type: "find",
      path: paths[0],
      paths: paths.length > 1 ? paths : undefined,
      pattern: patternParts.length === 1 ? patternParts[0] : undefined,
      patterns: patternParts.length > 1 ? patternParts : undefined,
      cwd,
    },
    meta: {
      // Bare `git ls-files` without filters/pathspecs passes through unless piped (e.g. `| grep` or `| wc -l`)
      requiresPipe: !gitFilter && paths.length === 0 && globs.length === 0,
    },
  };
}

function parseGitSearchCommand(args: string[]): InternalParseResult | null {
  let cwd: string | undefined;
  let i = 0;

  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i];
    if (flag === "-C") {
      if (i + 1 >= args.length) return null;
      cwd = combineCdPath(cwd, args[++i]);
      i++;
      continue;
    }
    if (flag === "--no-pager" || flag === "--literal-pathspecs") {
      i++;
      continue;
    }
    if (flag === "-c" && i + 1 < args.length) {
      i += 2;
      continue;
    }
    return null;
  }

  const subcommand = args[i]?.toLowerCase();
  if (subcommand === "ls-files") {
    return parseGitLsFilesCommand(args.slice(i + 1), cwd);
  }
  if (subcommand !== "grep") return null;

  const grepArgs = args.slice(i + 1);
  const regexPatterns: string[] = [];
  let ignoreCase: boolean | undefined;
  let literal = false;
  let extended = false;
  let perl = false;
  let wordRegexp = false;
  let lineRegexp = false;
  let context: number | undefined;
  let limit: number | undefined;
  let outputMode: GrepOutputMode | undefined;

  const beforeDashDash: string[] = [];
  const afterDashDash: string[] = [];
  let seenDashDash = false;

  for (let j = 0; j < grepArgs.length; j++) {
    const arg = grepArgs[j];
    if (seenDashDash) {
      afterDashDash.push(arg);
      continue;
    }
    if (arg === "--") {
      seenDashDash = true;
      continue;
    }
    if (arg === "--extended-regexp") {
      extended = true;
      continue;
    }
    if (arg === "--basic-regexp") {
      extended = false;
      perl = false;
      continue;
    }
    if (arg === "--perl-regexp") {
      perl = true;
      continue;
    }
    if (arg === "--fixed-strings") {
      literal = true;
      continue;
    }
    if (arg === "--ignore-case") {
      ignoreCase = true;
      continue;
    }
    if (arg === "--word-regexp") {
      wordRegexp = true;
      continue;
    }
    if (arg === "--line-regexp") {
      lineRegexp = true;
      continue;
    }
    if (arg === "--files-with-matches" || arg === "--name-only") {
      outputMode = "files";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files") outputMode = "count";
      continue;
    }
    if (
      arg === "--cached" ||
      arg === "--and" ||
      arg === "--or" ||
      arg === "--not" ||
      arg === "--invert-match" ||
      arg === "--files-without-match" ||
      arg === "--only-matching" ||
      arg === "--quiet" ||
      arg === "--show-function" ||
      arg === "--function-context" ||
      arg === "--file" ||
      arg.startsWith("--file=")
    ) {
      return null;
    }
    if (arg === "--max-count" && j + 1 < grepArgs.length) {
      const val = parseInt(grepArgs[++j], 10);
      if (!isNaN(val)) limit = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parseInt(arg.slice(12), 10);
      if (!isNaN(val)) limit = val;
      continue;
    }
    if ((arg === "--context" || arg === "--after-context" || arg === "--before-context") && j + 1 < grepArgs.length) {
      const val = parseInt(grepArgs[++j], 10);
      if (!isNaN(val)) context = Math.max(context ?? 0, val);
      continue;
    }
    if (arg.startsWith("--")) continue;

    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k++) {
        const c = arg[k];
        if (c === "i") ignoreCase = true;
        else if (c === "F") literal = true;
        else if (c === "E") extended = true;
        else if (c === "P") perl = true;
        else if (c === "G") {
          extended = false;
          perl = false;
        } else if (c === "w") wordRegexp = true;
        else if (c === "x") lineRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "c") {
          if (outputMode !== "files") outputMode = "count";
        } else if (c === "v" || c === "L" || c === "o" || c === "q" || c === "p" || c === "W" || c === "f") {
          return null;
        } else if (c === "e") {
          const rest = arg.slice(k + 1);
          if (rest) regexPatterns.push(rest);
          else if (j + 1 < grepArgs.length) regexPatterns.push(grepArgs[++j]);
          else return null;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(k + 1);
          const valStr = rest || (j + 1 < grepArgs.length ? grepArgs[++j] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) context = Math.max(context ?? 0, val);
          break;
        } else if (c === "m") {
          const rest = arg.slice(k + 1);
          const valStr = rest || (j + 1 < grepArgs.length ? grepArgs[++j] : "");
          const val = parseInt(valStr, 10);
          if (!isNaN(val)) limit = val;
          break;
        }
      }
      continue;
    }

    beforeDashDash.push(arg);
  }

  if (regexPatterns.length === 0) {
    if (beforeDashDash.length === 0) return null;
    regexPatterns.push(beforeDashDash.shift()!);
  }

  // If any positional remains before `--`, it is a git tree-ish (e.g. HEAD, main)
  if (seenDashDash && beforeDashDash.length > 0) {
    return null;
  }

  const rawPaths = seenDashDash ? afterDashDash : beforeDashDash;
  const paths: string[] = [];
  const globs: string[] = [];
  const baseCheckCwd = cwd ? path.resolve(process.cwd(), cwd) : process.cwd();

  for (const p of rawPaths) {
    if (!seenDashDash) {
      if (/^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)(?:[~^].*)?$/.test(p)) {
        return null;
      }
      if (!p.includes("*") && !p.includes("/") && p !== "." && p !== "..") {
        if (!existsSync(path.resolve(baseCheckCwd, p))) {
          return null;
        }
      }
    }
    if (p.includes("*")) {
      globs.push(p.startsWith("*.") ? p : p.replace(/^\.\//, ""));
    } else {
      paths.push(p);
    }
  }

  const cmd = finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    lineRegexp,
    bre: !extended && !literal && !perl,
    ignoreCase,
    paths,
    globs,
    context,
    limit,
    outputMode,
    cwd,
  });
  return cmd ? { cmd } : null;
}

function normalizeFindGlobPattern(rawPattern: string): string {
  let p = rawPattern.trim().replace(/^["']|["']$/g, "");
  // Exact extension filter e.g. *.ts or *.{ts,tsx}
  if (/^\*\.[a-zA-Z0-9_-]+$/.test(p) || /^\*\.\{[a-zA-Z0-9_,-]+\}$/.test(p)) {
    return p;
  }
  // Strip leading `*/` and trailing `/*` for path filters like `*/node_modules/*`
  if (p.startsWith("*/")) p = p.slice(2);
  if (p.endsWith("/*")) p = p.slice(0, -1);

  const stripped = p.replace(/^\*+|\*+$/g, "");
  // Keep glob intact if internal wildcards remain (e.g. `test_*.ts` or `*foo*bar*`)
  if (stripped && !/[*?[\]]/.test(stripped)) {
    return stripped.replace(/^\/+/, "");
  }
  return p;
}

const UNSUPPORTED_FIND_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-printf",
  "-fprintf",
  "-fprint",
  "-ls",
  "-fls",
  "-mtime",
  "-atime",
  "-ctime",
  "-mmin",
  "-amin",
  "-cmin",
  "-size",
  "-perm",
  "-user",
  "-group",
  "-newer",
  "-anewer",
  "-cnewer",
  "-empty",
  "-links",
  "-inum",
  "-regex",
  "-iregex",
  "-mindepth",
]);

function parseFindCommand(words: ShellWord[]): InternalParseResult | null {
  const args = words.map((w) => w.value);
  const paths: string[] = [];
  let idx = 0;

  // Leading symlink flags (-L, -H, -P)
  while (idx < args.length && (args[idx] === "-L" || args[idx] === "-H" || args[idx] === "-P")) {
    idx++;
  }

  // Starting paths come before any predicate, `!`, or `(`
  while (idx < args.length) {
    const a = args[idx];
    if (a.startsWith("-") || a === "!" || a === "(" || a === ")") break;
    paths.push(a);
    idx++;
  }

  let findType: "file" | "directory" | undefined;
  let maxDepth: number | undefined;
  let requiresXargsZero = false;
  const branches: string[][] = [[]];
  const globalExcludes: string[] = [];
  let nextNegated = false;

  const currentBranch = () => branches[branches.length - 1];

  while (idx < args.length) {
    const arg = args[idx];

    if (UNSUPPORTED_FIND_FLAGS.has(arg)) {
      return null;
    }

    if (arg === "-print0") {
      requiresXargsZero = true;
      idx++;
      continue;
    }

    if (arg === "(" || arg === ")" || arg === "-a" || arg === "-and" || arg === "-print") {
      idx++;
      continue;
    }

    if (arg === "!" || arg === "-not") {
      nextNegated = !nextNegated;
      idx++;
      continue;
    }

    if (arg === "-o" || arg === "-or") {
      nextNegated = false;
      branches.push([]);
      idx++;
      continue;
    }

    if (arg === "-prune") {
      // Support `<predicates> -prune -o <rest>`: convert pruned branch predicates into exclusions
      if (idx + 1 < args.length && (args[idx + 1] === "-o" || args[idx + 1] === "-or")) {
        const pruned = branches.pop() ?? [];
        for (const term of pruned) {
          const excl = term.startsWith("!") ? term : `!${term}`;
          if (!globalExcludes.includes(excl)) globalExcludes.push(excl);
        }
        branches.push([]);
        idx += 2;
        continue;
      }
      return null;
    }

    if (arg === "-type") {
      if (idx + 1 >= args.length || nextNegated) return null;
      const t = args[++idx];
      if (t === "d") findType = "directory";
      else if (t === "f") findType = "file";
      else return null;
      idx++;
      continue;
    }

    if (arg === "-maxdepth") {
      if (idx + 1 >= args.length) return null;
      const val = parseInt(args[++idx], 10);
      if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      idx++;
      continue;
    }

    if (arg === "-name" || arg === "-iname" || arg === "-path" || arg === "-ipath" || arg === "-wholename" || arg === "-iwholename") {
      if (idx + 1 >= args.length) return null;
      const norm = normalizeFindGlobPattern(args[++idx]);
      if (norm) {
        if (nextNegated) {
          const excl = norm.startsWith("!") ? norm : `!${norm}`;
          if (!globalExcludes.includes(excl)) globalExcludes.push(excl);
        } else {
          currentBranch().push(norm);
        }
      }
      nextNegated = false;
      idx++;
      continue;
    }

    if (arg.startsWith("-")) {
      return null;
    }
    idx++;
  }

  // `-maxdepth` on file searches cannot be enforced by Scout's file index
  if (maxDepth !== undefined && findType !== "directory") {
    return null;
  }

  const branchStrings = branches
    .map((b) => [...b, ...globalExcludes].filter(Boolean).join(" ").trim())
    .filter(Boolean);

  const nonEmptyBranches =
    branchStrings.length > 0
      ? branchStrings
      : globalExcludes.length > 0
        ? [globalExcludes.join(" ")]
        : [];

  const targetPaths = paths.length > 0 ? paths : ["."];

  return {
    cmd: {
      type: "find",
      path: targetPaths[0],
      paths: targetPaths.length > 1 ? targetPaths : undefined,
      pattern: nonEmptyBranches.length === 1 ? nonEmptyBranches[0] : undefined,
      patterns: nonEmptyBranches.length > 1 ? nonEmptyBranches : undefined,
      findType,
      depth: findType === "directory" ? maxDepth ?? MAX_DIRECTORY_DEPTH : undefined,
    },
    meta: requiresXargsZero ? { requiresXargsZero: true } : undefined,
  };
}

function parseFdCommand(args: string[]): ParsedSearchCommand | null {
  const extensions: string[] = [];
  const excludes: string[] = [];
  let findType: "file" | "directory" | undefined;
  let maxDepth: number | undefined;
  let limit: number | undefined;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg === "--extension") {
      if (i + 1 >= args.length) return null;
      extensions.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--extension=")) {
      extensions.push(arg.slice(12));
      continue;
    }

    if (arg === "--exclude") {
      if (i + 1 >= args.length) return null;
      excludes.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      excludes.push(arg.slice(10));
      continue;
    }

    if (arg === "--type") {
      if (i + 1 >= args.length) return null;
      const t = args[++i];
      if (t === "d" || t === "directory") findType = "directory";
      else if (t === "f" || t === "file") findType = "file";
      else return null;
      continue;
    }
    if (arg.startsWith("--type=")) {
      const t = arg.slice(7);
      if (t === "d" || t === "directory") findType = "directory";
      else if (t === "f" || t === "file") findType = "file";
      else return null;
      continue;
    }

    if (arg === "--max-depth") {
      if (i + 1 >= args.length) return null;
      const val = parseInt(args[++i], 10);
      if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      continue;
    }
    if (arg.startsWith("--max-depth=")) {
      const val = parseInt(arg.slice(12), 10);
      if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      continue;
    }

    if (arg === "--max-results") {
      if (i + 1 >= args.length) return null;
      const val = parseInt(args[++i], 10);
      if (!isNaN(val) && val > 0) limit = val;
      continue;
    }
    if (arg.startsWith("--max-results=")) {
      const val = parseInt(arg.slice(14), 10);
      if (!isNaN(val) && val > 0) limit = val;
      continue;
    }

    if (
      arg === "--exec" ||
      arg === "--exec-batch" ||
      arg === "--print0" ||
      arg === "--list-details" ||
      arg === "--hidden" ||
      arg === "--no-ignore" ||
      arg === "--no-ignore-vcs" ||
      arg === "--unrestricted" ||
      arg === "--size" ||
      arg.startsWith("--size=") ||
      arg === "--changed-within" ||
      arg.startsWith("--changed-within=") ||
      arg === "--changed-before" ||
      arg.startsWith("--changed-before=") ||
      arg === "--owner" ||
      arg.startsWith("--owner=")
    ) {
      return null;
    }

    if (arg === "--color" || arg === "--ignore-file" || arg === "--path-separator" || arg === "--threads") {
      if (i + 1 < args.length) i++;
      continue;
    }
    if (arg.startsWith("--")) continue;

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "1") {
          limit = 1;
        } else if (c === "x" || c === "X" || c === "0" || c === "l" || c === "H" || c === "I" || c === "u" || c === "S" || c === "o") {
          return null;
        } else if (c === "e") {
          const rest = arg.slice(j + 1);
          const ext = rest || (i + 1 < args.length ? args[++i] : "");
          if (!ext) return null;
          extensions.push(ext);
          break;
        } else if (c === "E") {
          const rest = arg.slice(j + 1);
          const excl = rest || (i + 1 < args.length ? args[++i] : "");
          if (!excl) return null;
          excludes.push(excl);
          break;
        } else if (c === "t") {
          const rest = arg.slice(j + 1);
          const t = rest || (i + 1 < args.length ? args[++i] : "");
          if (t === "d" || t === "directory") findType = "directory";
          else if (t === "f" || t === "file") findType = "file";
          else return null;
          break;
        } else if (c === "d") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
          maxDepth = val;
          break;
        } else if (c === "c" || c === "j") {
          if (!arg.slice(j + 1) && i + 1 < args.length) i++;
          break;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (maxDepth !== undefined && findType !== "directory") {
    return null;
  }

  const basePattern = positionals.shift();
  const targetPaths = positionals;

  const exclTokens = excludes
    .map((e) => normalizeFindGlobPattern(e))
    .filter(Boolean)
    .map((e) => (e.startsWith("!") ? e : `!${e}`));

  let pattern: string | undefined;
  let patterns: string[] | undefined;

  if (extensions.length > 0) {
    const queries = extensions.map((ext) => {
      const extConstraint = `*.${ext.replace(/^\./, "")}`;
      return [basePattern, extConstraint, ...exclTokens].filter(Boolean).join(" ");
    });
    if (queries.length === 1) pattern = queries[0];
    else patterns = queries;
  } else {
    const q = [basePattern, ...exclTokens].filter(Boolean).join(" ");
    if (q) pattern = q;
  }

  return {
    type: "find",
    pattern,
    patterns,
    path: targetPaths[0],
    paths: targetPaths.length > 1 ? targetPaths : undefined,
    findType,
    depth: findType === "directory" ? maxDepth ?? MAX_DIRECTORY_DEPTH : undefined,
    limit,
  };
}

function parseTreeCommand(args: string[]): ParsedSearchCommand | null {
  let dirsOnly = false;
  let maxDepth: number | undefined;
  const includes: string[] = [];
  const excludes: string[] = [];
  const paths: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dirsfirst" || arg === "--noreport" || arg === "--gitignore") continue;
    if (arg === "-L") {
      if (i + 1 >= args.length) return null;
      const val = parseInt(args[++i], 10);
      if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      continue;
    }
    if (arg === "-I") {
      if (i + 1 >= args.length) return null;
      for (const part of args[++i].split("|")) {
        const norm = normalizeFindGlobPattern(part);
        if (norm) excludes.push(norm.startsWith("!") ? norm : `!${norm}`);
      }
      continue;
    }
    if (arg === "-P") {
      if (i + 1 >= args.length) return null;
      for (const part of args[++i].split("|")) {
        const norm = normalizeFindGlobPattern(part);
        if (norm) includes.push(norm);
      }
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "d") dirsOnly = true;
        else if (c === "C" || c === "n" || c === "f" || c === "F") continue;
        else return null;
      }
      continue;
    }
    if (arg.startsWith("--")) return null;
    paths.push(arg);
  }

  // Only intercept `tree -d` (directory discovery); keep mixed ASCII tree output untouched
  if (!dirsOnly) return null;

  const exclSuffix = excludes.join(" ");
  const finalPatterns =
    includes.length > 0
      ? includes.map((p) => [p, exclSuffix].filter(Boolean).join(" "))
      : exclSuffix
        ? [exclSuffix]
        : [];

  return {
    type: "find",
    path: paths[0] || ".",
    paths: paths.length > 1 ? paths : undefined,
    pattern: finalPatterns.length === 1 ? finalPatterns[0] : undefined,
    patterns: finalPatterns.length > 1 ? finalPatterns : undefined,
    findType: "directory",
    depth: maxDepth ?? MAX_DIRECTORY_DEPTH,
  };
}

function parseLsCommand(args: string[]): InternalParseResult | null {
  let recursive = false;
  const paths: string[] = [];

  for (const arg of args) {
    if (arg === "--recursive") {
      recursive = true;
      continue;
    }
    if (arg.startsWith("--")) return null;
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "R") recursive = true;
        else if (c === "1" || c === "F" || c === "p") continue;
        else return null;
      }
      continue;
    }
    paths.push(arg);
  }

  // Only intercept `ls -R` when piped (e.g. `ls -R src | grep foo`); keep plain listings untouched
  if (!recursive) return null;

  return {
    cmd: {
      type: "find",
      path: paths[0] || ".",
      paths: paths.length > 1 ? paths : undefined,
    },
    meta: { requiresPipe: true },
  };
}

function parseSelectStringCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const paths: string[] = [];
  const globs: string[] = [];
  let ignoreCase: boolean | undefined = true; // Select-String is case-insensitive by default
  let literal = false;
  let context: number | undefined;
  let outputMode: GrepOutputMode | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();

    if (
      lower === "-notmatch" ||
      lower === "-quiet" ||
      lower === "-raw" ||
      lower === "-inputobject"
    ) {
      return null;
    }
    if (lower === "-list") {
      outputMode = "files";
      continue;
    }
    if (lower === "-casesensitive") {
      ignoreCase = false;
      continue;
    }
    if (lower === "-simplematch") {
      literal = true;
      continue;
    }
    if (lower === "-allmatches") {
      continue;
    }
    if (lower === "-pattern" && i + 1 < args.length) {
      regexPatterns.push(args[++i]);
      continue;
    }
    if ((lower === "-path" || lower === "-literalpath") && i + 1 < args.length) {
      paths.push(args[++i]);
      continue;
    }
    if (lower === "-include" && i + 1 < args.length) {
      globs.push(args[++i]);
      continue;
    }
    if (lower === "-exclude" && i + 1 < args.length) {
      globs.push(`!${args[++i]}`);
      continue;
    }
    if (lower === "-context" && i + 1 < args.length) {
      const val = parseInt(args[++i], 10);
      if (!isNaN(val)) context = val;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }

  if (regexPatterns.length === 0 && positionals.length > 0) {
    regexPatterns.push(positionals.shift()!);
  }
  paths.push(...positionals);

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    ignoreCase,
    paths,
    globs,
    context,
    outputMode,
  });
}

function parseGetChildItemCommand(args: string[]): ParsedSearchCommand | null {
  let recurse = false;
  let findType: "file" | "directory" | undefined;
  let depth: number | undefined;
  const paths: string[] = [];
  const patterns: string[] = [];
  const excludes: string[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();

    if (lower === "-force" || lower === "-hidden" || lower === "-name") {
      return null;
    }
    if (lower === "-recurse" || lower === "-r" || lower === "-s") {
      recurse = true;
      continue;
    }
    if (lower === "-directory" || lower === "-ad") {
      findType = "directory";
      continue;
    }
    if (lower === "-file" || lower === "-af") {
      findType = "file";
      continue;
    }
    if ((lower === "-path" || lower === "-literalpath") && i + 1 < args.length) {
      paths.push(args[++i]);
      continue;
    }
    if ((lower === "-filter" || lower === "-include") && i + 1 < args.length) {
      patterns.push(normalizeFindGlobPattern(args[++i]));
      continue;
    }
    if (lower === "-exclude" && i + 1 < args.length) {
      excludes.push(`!${normalizeFindGlobPattern(args[++i])}`);
      continue;
    }
    if (lower === "-depth" && i + 1 < args.length) {
      const val = parseInt(args[++i], 10);
      if (isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      depth = val;
      recurse = true;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }

  // Leave plain `gci` / `gci <dir>` (without -Recurse/-Filter/-Include) as normal directory listing
  if (!recurse && patterns.length === 0) {
    return null;
  }
  if (depth !== undefined && findType !== "directory") {
    return null;
  }

  paths.push(...positionals);
  const exclSuffix = excludes.join(" ");
  const finalPatterns = patterns.length > 0
    ? patterns.map((p) => [p, exclSuffix].filter(Boolean).join(" "))
    : exclSuffix ? [exclSuffix] : [];

  return {
    type: "find",
    path: paths[0],
    paths: paths.length > 1 ? paths : undefined,
    pattern: finalPatterns.length === 1 ? finalPatterns[0] : undefined,
    patterns: finalPatterns.length > 1 ? finalPatterns : undefined,
    findType,
    depth: findType === "directory" ? depth ?? MAX_DIRECTORY_DEPTH : undefined,
  };
}

function applyPipeStage(state: InternalParseResult, words: ShellWord[]): InternalParseResult | null {
  const parsed = state.cmd;
  const meta = state.meta;
  const bin = path.basename(words[0].value).toLowerCase().replace(/\.exe$/, "");
  const args = words.slice(1).map((w) => w.value);

  // If `find -print0` was used, only `xargs -0` / `xargs --null` can consume it
  if (meta?.requiresXargsZero && bin !== "xargs") {
    return null;
  }

  if (bin === "cat") {
    for (const a of args) {
      if (a === "--" || a === "-u") continue;
      return null;
    }
    return { cmd: parsed };
  }

  if (bin === "less" || bin === "more") {
    for (const a of args) {
      if (a.startsWith("-")) continue;
      return null;
    }
    return { cmd: parsed };
  }

  if (bin === "uniq") {
    for (const a of args) {
      if (a === "-i" || a === "--ignore-case") continue;
      return null;
    }
    return { cmd: parsed };
  }

  if (bin === "sort") {
    for (const a of args) {
      if (
        a === "-u" ||
        a === "--unique" ||
        a === "-f" ||
        a === "--ignore-case" ||
        a === "-V" ||
        a === "--version-sort" ||
        a === "-d" ||
        a === "-b" ||
        a === "--"
      ) {
        continue;
      }
      return null;
    }
    return { cmd: parsed };
  }

  if (bin === "wc") {
    if (args.length !== 1 || (args[0] !== "-l" && args[0] !== "--lines")) {
      return null;
    }
    if (parsed.type === "grep") {
      // `rg -l | wc -l` and `rg -c | wc -l` count matching files; plain `rg | wc -l` counts matching lines
      const nextMode: GrepOutputMode =
        parsed.outputMode === "files" || parsed.outputMode === "count" ? "files" : "count";
      return {
        cmd: { ...parsed, outputMode: nextMode, countTotalOnly: true },
      };
    }
    return {
      cmd: { ...parsed, countTotalOnly: true },
    };
  }

  if (bin === "head") {
    let n = 10;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-n" || a === "--lines") {
        if (i + 1 >= args.length) return null;
        const raw = args[++i];
        if (raw.startsWith("-")) return null;
        const val = parseInt(raw, 10);
        if (isNaN(val) || val < 1) return null;
        n = val;
        continue;
      }
      if (a.startsWith("--lines=")) {
        const raw = a.slice(8);
        if (raw.startsWith("-")) return null;
        const val = parseInt(raw, 10);
        if (isNaN(val) || val < 1) return null;
        n = val;
        continue;
      }
      if (/^-n\d+$/.test(a)) {
        const val = parseInt(a.slice(2), 10);
        if (isNaN(val) || val < 1) return null;
        n = val;
        continue;
      }
      if (/^-\d+$/.test(a)) {
        const val = parseInt(a.slice(1), 10);
        if (isNaN(val) || val < 1) return null;
        n = val;
        continue;
      }
      return null;
    }
    return {
      cmd: {
        ...parsed,
        limit: parsed.limit !== undefined ? Math.min(parsed.limit, n) : n,
      },
    };
  }

  if (bin === "tail") {
    let startLine: number | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-n" || a === "--lines") {
        if (i + 1 >= args.length) return null;
        const raw = args[++i];
        if (!raw.startsWith("+")) return null;
        const val = parseInt(raw.slice(1), 10);
        if (isNaN(val) || val < 1) return null;
        startLine = val;
        continue;
      }
      if (a.startsWith("--lines=")) {
        const raw = a.slice(8);
        if (!raw.startsWith("+")) return null;
        const val = parseInt(raw.slice(1), 10);
        if (isNaN(val) || val < 1) return null;
        startLine = val;
        continue;
      }
      if (/^-n\+\d+$/.test(a)) {
        const val = parseInt(a.slice(3), 10);
        if (isNaN(val) || val < 1) return null;
        startLine = val;
        continue;
      }
      if (/^\+\d+$/.test(a)) {
        const val = parseInt(a.slice(1), 10);
        if (isNaN(val) || val < 1) return null;
        startLine = val;
        continue;
      }
      return null;
    }
    if (startLine === undefined) return null;
    return {
      cmd: {
        ...parsed,
        offset: (parsed.offset ?? 0) + (startLine - 1),
      },
    };
  }

  if (bin === "sed") {
    let quiet = false;
    let expr: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-n" || a === "--quiet" || a === "--silent") {
        quiet = true;
        continue;
      }
      if (a === "-e") {
        if (i + 1 >= args.length || expr !== undefined) return null;
        expr = args[++i];
        continue;
      }
      if (a.startsWith("-")) return null;
      if (expr !== undefined) return null;
      expr = a;
    }
    if (!quiet || !expr) return null;
    const rangeMatch = expr.match(/^(\d+)(?:,(\d+))?p$/);
    if (!rangeMatch) return null;
    const start = parseInt(rangeMatch[1], 10);
    const end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : start;
    if (isNaN(start) || isNaN(end) || start < 1 || end < start) return null;
    const count = end - start + 1;
    return {
      cmd: {
        ...parsed,
        offset: (parsed.offset ?? 0) + (start - 1),
        limit: parsed.limit !== undefined ? Math.min(parsed.limit, count) : count,
      },
    };
  }

  if (bin === "xargs" && parsed.type === "find") {
    const next = applyFindXargsGrep(parsed, args, Boolean(meta?.requiresXargsZero));
    return next ? { cmd: next } : null;
  }

  // Downstream grep/rg filter on `find` results
  if (
    parsed.type === "find" &&
    (bin === "grep" || bin === "egrep" || bin === "fgrep" || bin === "rg" || bin === "ripgrep" || bin === "ag")
  ) {
    const next = applyFindGrepFilter(parsed, bin, args);
    return next ? { cmd: next } : null;
  }

  return null;
}

function applyFindXargsGrep(
  findCmd: Extract<ParsedSearchCommand, { type: "find" }>,
  args: string[],
  requiresZero: boolean
): ParsedSearchCommand | null {
  if (findCmd.findType === "directory") return null;

  let sawZero = false;
  let placeholder: string | undefined;
  let idx = 0;

  while (idx < args.length && args[idx].startsWith("-")) {
    const a = args[idx];
    if (a === "--") {
      idx++;
      break;
    }
    if (a === "-0" || a === "--null") {
      sawZero = true;
      idx++;
      continue;
    }
    if (a === "-r" || a === "--no-run-if-empty" || a === "-t" || a === "--verbose") {
      idx++;
      continue;
    }
    if ((a === "-P" || a === "-n" || a === "-L" || a === "--max-procs" || a === "--max-args") && idx + 1 < args.length) {
      idx += 2;
      continue;
    }
    if (a === "-I" && idx + 1 < args.length) {
      placeholder = args[idx + 1];
      idx += 2;
      continue;
    }
    if (a.startsWith("-I") && a.length > 2) {
      placeholder = a.slice(2);
      idx++;
      continue;
    }
    if (/^-[PnL]\d+$/.test(a)) {
      idx++;
      continue;
    }
    return null;
  }

  if (requiresZero && !sawZero) return null;
  if (idx >= args.length) return null;

  const innerBin = path.basename(args[idx]).toLowerCase().replace(/\.exe$/, "");
  let innerArgs = args.slice(idx + 1);

  if (placeholder) {
    if (innerArgs[innerArgs.length - 1] === placeholder) {
      innerArgs = innerArgs.slice(0, -1);
    }
    if (innerArgs.includes(placeholder)) return null;
  }

  let grepCmd: ParsedSearchCommand | null = null;
  if (innerBin === "rg" || innerBin === "ripgrep") {
    grepCmd = parseRgCommand(innerArgs);
  } else if (innerBin === "grep" || innerBin === "egrep" || innerBin === "fgrep") {
    grepCmd = parseGrepCommand(innerArgs, {
      extended: innerBin === "egrep",
      literal: innerBin === "fgrep",
    });
  } else if (innerBin === "ag") {
    grepCmd = parseAgCommand(innerArgs);
  } else if (innerBin === "ack" || innerBin === "ack-grep") {
    grepCmd = parseAckCommand(innerArgs);
  }

  if (!grepCmd || grepCmd.type !== "grep") return null;
  if (grepCmd.path || grepCmd.paths?.length) return null;

  // Convert `find` pattern/patterns into path exclusions (`!dir/`) and globs (`*.ts`, `*term*`)
  const findBranches = findCmd.patterns?.length
    ? findCmd.patterns
    : findCmd.pattern
      ? [findCmd.pattern]
      : [];

  const extraGlobs: string[] = [...(grepCmd.globs ?? (grepCmd.glob ? [grepCmd.glob] : []))];
  const excludePaths: string[] = [];
  const positiveGlobsFromBranches: string[] = [];

  for (const branch of findBranches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    const branchPositives: string[] = [];
    for (const tok of tokens) {
      if (tok.startsWith("!") && tok.length > 1) {
        const inner = tok.slice(1);
        if (inner.includes("*")) {
          if (!extraGlobs.includes(tok)) extraGlobs.push(tok);
        } else {
          if (!excludePaths.includes(tok)) excludePaths.push(tok);
        }
      } else if (!tok.startsWith("git:")) {
        branchPositives.push(tok);
      }
    }
    if (branchPositives.length > 1) {
      // Multiple ANDed filename constraints in one OR branch can't be represented as a single OR glob
      return null;
    }
    if (branchPositives.length === 1) {
      const p = branchPositives[0];
      const asGlob = p.includes("*") || p.includes("?") ? p : `*${p}*`;
      positiveGlobsFromBranches.push(asGlob);
    }
  }

  extraGlobs.push(...positiveGlobsFromBranches);
  const normalizedGlobs = normalizeGlobList(extraGlobs);

  const findPaths = findCmd.paths?.length ? [...findCmd.paths] : findCmd.path ? [findCmd.path] : [];
  const combinedPaths = [...findPaths, ...excludePaths];

  return {
    ...grepCmd,
    path: combinedPaths[0],
    paths: combinedPaths.length > 1 ? combinedPaths : undefined,
    glob: normalizedGlobs[0],
    globs: normalizedGlobs.length > 1 ? normalizedGlobs : undefined,
    limit: grepCmd.limit ?? findCmd.limit,
    offset: findCmd.offset ?? grepCmd.offset,
    cursor: findCmd.cursor ?? grepCmd.cursor,
    cwd: findCmd.cwd ?? grepCmd.cwd,
  };
}

function parseSimpleFilterTerms(rawPattern: string, literal: boolean, extended: boolean): string[] | null {
  if (!rawPattern) return null;

  if (literal) {
    return [rawPattern];
  }

  // Normalize common escaped extension pattern like `\.ts$` -> `*.ts`
  const extMatch = rawPattern.match(/^\\\.([a-zA-Z0-9_-]+)\$$/);
  if (extMatch) {
    return [`*.${extMatch[1]}`];
  }

  const sep = extended ? "|" : "\\|";
  const parts = rawPattern.split(sep);
  const terms: string[] = [];

  for (const part of parts) {
    const extPart = part.match(/^\\\.([a-zA-Z0-9_-]+)\$$/);
    if (extPart) {
      terms.push(`*.${extPart[1]}`);
      continue;
    }
    // Unescape escaped dots `\.` if no other regex metacharacters remain
    const unescaped = part.replace(/\\\./g, ".");
    if (/[\\^$[\]()+*?{}|]/.test(unescaped)) {
      return null;
    }
    if (unescaped) terms.push(unescaped);
  }

  return terms.length > 0 ? terms : null;
}

function applyFindGrepFilter(
  findCmd: Extract<ParsedSearchCommand, { type: "find" }>,
  bin: string,
  args: string[]
): ParsedSearchCommand | null {
  let invert = false;
  let literal = bin === "fgrep";
  let extended = bin === "egrep" || bin === "rg" || bin === "ripgrep" || bin === "ag";
  const rawPatterns: string[] = [];
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (endOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (arg === "--invert-match") {
      invert = true;
      continue;
    }
    if (arg === "--fixed-strings") {
      literal = true;
      continue;
    }
    if (arg === "--extended-regexp") {
      extended = true;
      continue;
    }
    if (arg === "--ignore-case") {
      continue;
    }
    if (arg === "--regexp" && i + 1 < args.length) {
      rawPatterns.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--regexp=")) {
      rawPatterns.push(arg.slice(9));
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i" || c === "S" || c === "s") continue;
        if (c === "v") invert = true;
        else if (c === "F") literal = true;
        else if (c === "E") extended = true;
        else if (c === "e") {
          const rest = arg.slice(j + 1);
          if (rest) rawPatterns.push(rest);
          else if (i + 1 < args.length) rawPatterns.push(args[++i]);
          else return null;
          break;
        } else {
          return null;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  if (rawPatterns.length === 0) {
    if (positionals.length !== 1) return null;
    rawPatterns.push(positionals[0]);
  } else if (positionals.length > 0) {
    return null;
  }

  const allTerms: string[] = [];
  for (const raw of rawPatterns) {
    const terms = parseSimpleFilterTerms(raw, literal, extended);
    if (!terms) return null;
    allTerms.push(...terms);
  }

  const existing = findCmd.patterns?.length
    ? [...findCmd.patterns]
    : findCmd.pattern
      ? [findCmd.pattern]
      : [""];

  if (invert) {
    const exclTokens = allTerms.map((t) => (t.startsWith("!") ? t : `!${t}`));
    const exclStr = exclTokens.join(" ");
    const next = existing.map((q) => [q, exclStr].filter(Boolean).join(" ").trim());
    return {
      ...findCmd,
      pattern: next.length === 1 ? next[0] : undefined,
      patterns: next.length > 1 ? next : undefined,
    };
  }

  const combined: string[] = [];
  for (const q of existing) {
    for (const term of allTerms) {
      combined.push([q, term].filter(Boolean).join(" ").trim());
    }
  }

  return {
    ...findCmd,
    pattern: combined.length === 1 ? combined[0] : undefined,
    patterns: combined.length > 1 ? combined : undefined,
  };
}
