import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseQueryConstraints } from "./matcher.js";
import type { FindSizeFilter, GlobConstraint, GrepOutputMode, SearchQueryConstraints } from "./types.js";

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
      globConstraints?: GlobConstraint[];
      ignoreCase?: boolean;
      literal?: boolean;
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
      cwd?: string;
    }
  | {
      type: "find";
      pattern?: string;
      patterns?: string[];
      queries?: SearchQueryConstraints[];
      path?: string;
      paths?: string[];
      findType?: "file" | "directory";
      depth?: number;
      minDepth?: number;
      maxDepth?: number;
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

function isShellVarStart(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z_{0-9]/.test(ch));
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
        if (q === '"' && (c === "`" || (c === "$" && (cmd[j + 1] === "(" || isShellVarStart(cmd[j + 1]))))) return null;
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
      } else if (ch === "`" || (ch === "$" && (cmd[i + 1] === "(" || isShellVarStart(cmd[i + 1])))) {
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
    if (ch === "$" && (cmd[i + 1] === "(" || cmd[i + 1] === "'" || isShellVarStart(cmd[i + 1]))) {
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
export function parseSearchCommand(rawCmd: string, baseCwd = process.cwd()): ParsedSearchCommand | null {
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

  let state = parsePrimarySearchWords(unwrappedPrimary.words, baseCwd);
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

  if (!validateCommandPathsExist(state.cmd, baseCwd)) {
    return null;
  }

  return state.cmd;
}

function parsePrimarySearchWords(words: ShellWord[], baseCwd: string): InternalParseResult | null {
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
    return parseGitSearchCommand(args, baseCwd);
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

interface ContextState {
  before?: number;
  after?: number;
}

function setContextState(
  ctx: ContextState,
  kind: "both" | "before" | "after",
  rawValue: string | undefined
): boolean {
  if (!rawValue || !/^\d+$/.test(rawValue)) return false;
  const val = parseInt(rawValue, 10);
  if (isNaN(val) || val < 0) return false;
  if (kind === "both") {
    ctx.before = val;
    ctx.after = val;
  } else if (kind === "before") {
    ctx.before = val;
  } else {
    ctx.after = val;
  }
  return true;
}

function hasBalancedBraces(glob: string): boolean {
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function hasBalancedBrackets(glob: string): boolean {
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function hasValidGlobDelimiters(glob: string): boolean {
  return hasBalancedBraces(glob) && hasBalancedBrackets(glob);
}

function hasUnsupportedRegexConstruct(pattern: string, allowLookaround: boolean): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) return true;
      // Reject Rust/PCRE escapes that JS Annex-B RegExp treats as literals or differs on:
      // `\p{...}`, `\P{...}`, `\cX`, `\a`, `\e`, `\u{...}`, `\x{...}`, and PCRE `\K`, `\A`, `\Z`, `\z`, `\G`, `\Q`, `\E`
      if (
        next === "p" ||
        next === "P" ||
        next === "c" ||
        next === "a" ||
        next === "e" ||
        next === "K" ||
        next === "A" ||
        next === "Z" ||
        next === "z" ||
        next === "G" ||
        next === "Q" ||
        next === "E" ||
        ((next === "u" || next === "x") && pattern[i + 2] === "{")
      ) {
        return true;
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "[" && (pattern[i + 1] === ":" || pattern[i + 1] === "=" || pattern[i + 1] === ".")) {
        // POSIX bracket expression (e.g. `[[:alpha:]]`) is not supported by JS RegExp
        return true;
      }
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      // Handle `[]...]` or `[^]...]` where a leading `]` is literal inside the class
      if (pattern[i + 1] === "^") i++;
      if (pattern[i + 1] === "]") i++;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const next = pattern[i + 2];
      if (!allowLookaround && (next === "=" || next === "!" || (next === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")))) {
        return true;
      }
    }
  }
  return false;
}

function validateGrepRegex(
  pattern: string,
  options: { allowLookaround?: boolean; ignoreCase?: boolean }
): boolean {
  if (!pattern) return false;
  if (/\(\?[imsxU-]+[:)]|\(\?P<|\(\?#|\(\?>|[+*?]\+/.test(pattern)) {
    return false;
  }
  if (hasUnsupportedRegexConstruct(pattern, Boolean(options.allowLookaround))) {
    return false;
  }
  try {
    const compiled = new RegExp(pattern, options.ignoreCase ? "i" : "");
    // Reject unanchored degenerate patterns (`()`, `a|`, `x*`) that match empty string on every line
    if (!/^\^.*\$$/.test(pattern) && compiled.test("")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveCheckPath(rawPath: string, effectiveCwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(effectiveCwd, trimmed);
}

function validateCommandPathsExist(cmd: ParsedSearchCommand, baseCwd: string): boolean {
  const effectiveCwd = cmd.cwd ? resolveCheckPath(cmd.cwd, baseCwd) : baseCwd;
  if (cmd.cwd && !existsSync(effectiveCwd)) {
    return false;
  }
  if (
    cmd.type === "find" &&
    (cmd.pattern?.includes("git:deleted") ||
      cmd.patterns?.some((pt) => pt.includes("git:deleted")) ||
      cmd.queries?.some((q) => q.gitFilter === "deleted"))
  ) {
    return true;
  }
  const rawPaths = cmd.paths?.length ? cmd.paths : cmd.path ? [cmd.path] : [];
  for (const p of rawPaths) {
    if (!p || p.startsWith("!") || p === "." || p === "..") continue;
    if (p.includes("*") || p.includes("?")) continue;
    if (!existsSync(resolveCheckPath(p, effectiveCwd))) {
      return false;
    }
  }
  return true;
}

interface GlobSpec {
  pattern: string;
  ignoreCase: boolean;
}

function parsePositiveInt(raw: string | undefined, max?: number): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const val = parseInt(raw, 10);
  if (!Number.isSafeInteger(val) || val < 1 || (max !== undefined && val > max)) return undefined;
  return val;
}

function parseNonNegativeInt(raw: string | undefined, max?: number): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const val = parseInt(raw, 10);
  if (!Number.isSafeInteger(val) || val < 0 || (max !== undefined && val > max)) return undefined;
  return val;
}

function finalizeGrepPatterns(
  rawPatterns: string[],
  options: {
    literal?: boolean;
    wordRegexp?: boolean;
    lineRegexp?: boolean;
    bre?: boolean;
    ignoreCase?: boolean;
    allowLookaround?: boolean;
    paths: string[];
    globs: ReadonlyArray<string | GlobSpec>;
    contextBefore?: number;
    contextAfter?: number;
    limit?: number;
    maxDepth?: number;
    maxPerFile?: number;
    outputMode?: GrepOutputMode;
    cwd?: string;
  }
): ParsedSearchCommand | null {
  if (rawPatterns.length === 0) return null;
  if (rawPatterns.some((p) => p.length === 0)) return null;
  if (options.paths.some((p) => p === "-")) return null;

  let literal = options.literal;
  let ignoreCase = options.ignoreCase;
  let patterns = [...rawPatterns];

  if (options.bre && !literal) {
    patterns = patterns.map(breToJsRegex);
  }

  // Handle leading inline PCRE flag `(?i)` cleanly; validate remaining regexes for JS RegExp compatibility
  if (!literal) {
    const cleaned: string[] = [];
    for (const p of patterns) {
      let pat = p;
      if (pat.startsWith("(?i)")) {
        ignoreCase = true;
        pat = pat.slice(4);
      }
      if (!validateGrepRegex(pat, { allowLookaround: options.allowLookaround, ignoreCase })) {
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
  const allGlobs: GlobSpec[] = options.globs.map((g) =>
    typeof g === "string" ? { pattern: g, ignoreCase: false } : g
  );
  for (const p of options.paths) {
    if (p.includes("*") || p.includes("?")) {
      allGlobs.push({ pattern: p.replace(/^\.\//, ""), ignoreCase: false });
    } else {
      realPaths.push(p);
    }
  }

  // Combine multiple globs neatly: merge positive `*.ext` globs of equal sensitivity into `*.{ext1,ext2}`
  const normalizedGlobs = normalizeGlobList(allGlobs);
  if (normalizedGlobs.some((g) => !hasValidGlobDelimiters(g.pattern))) {
    return null;
  }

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
  const context =
    options.contextBefore !== undefined && options.contextBefore === options.contextAfter
      ? options.contextBefore
      : undefined;
  const globStrings = normalizedGlobs.map((g) => g.pattern);

  return {
    type: "grep",
    pattern,
    patterns: multiPatterns,
    path: paths?.[0],
    paths: paths && paths.length > 1 ? paths : undefined,
    glob: globStrings[0],
    globs: globStrings.length > 1 ? globStrings : undefined,
    globConstraints: normalizedGlobs.length > 0 ? normalizedGlobs : undefined,
    ignoreCase,
    literal,
    context,
    contextBefore: options.contextBefore,
    contextAfter: options.contextAfter,
    limit: options.limit,
    maxDepth: options.maxDepth,
    maxPerFile: options.maxPerFile,
    outputMode: options.outputMode,
    cwd: options.cwd,
  };
}

function normalizeGlobList(rawGlobs: ReadonlyArray<string | GlobSpec>): GlobSpec[] {
  const positives: GlobSpec[] = [];
  const negatives: GlobSpec[] = [];
  const seen = new Set<string>();

  for (const raw of rawGlobs) {
    const pattern = (typeof raw === "string" ? raw : raw.pattern).trim();
    const ignoreCase = typeof raw === "string" ? false : Boolean(raw.ignoreCase);
    if (!pattern) continue;
    const key = `${ignoreCase ? "i" : "s"}:${pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const spec: GlobSpec = { pattern, ignoreCase };
    if (pattern.startsWith("!")) {
      negatives.push(spec);
    } else {
      positives.push(spec);
    }
  }

  // Merge simple extension globs (`*.ts`, `*.{ts,tsx}`) only within the same case sensitivity
  const sensitiveExts: string[] = [];
  const insensitiveExts: string[] = [];
  const otherPositives: GlobSpec[] = [];
  for (const spec of positives) {
    const single = spec.pattern.match(/^\*\.([a-zA-Z0-9_-]+)$/);
    const brace = spec.pattern.match(/^\*\.\{([a-zA-Z0-9_,-]+)\}$/);
    const targetExts = spec.ignoreCase ? insensitiveExts : sensitiveExts;
    if (single) {
      targetExts.push(single[1]);
    } else if (brace) {
      for (const e of brace[1].split(",")) {
        if (e.trim()) targetExts.push(e.trim());
      }
    } else {
      otherPositives.push(spec);
    }
  }

  const result: GlobSpec[] = [];
  for (const [exts, ignoreCase] of [
    [sensitiveExts, false],
    [insensitiveExts, true],
  ] as const) {
    if (exts.length > 0) {
      const unique = [...new Set(exts)];
      result.push({
        pattern: unique.length === 1 ? `*.${unique[0]}` : `*.{${unique.join(",")}}`,
        ignoreCase,
      });
    }
  }
  result.push(...otherPositives, ...negatives);
  return result;
}

function expandRgType(typeName: string, negated: boolean): GlobSpec {
  const mapped = RG_TYPE_MAP[typeName.toLowerCase()] ?? `*.${typeName}`;
  return { pattern: negated ? `!${mapped}` : mapped, ignoreCase: false };
}

const RG_COSMETIC_NO_ARG = new Set([
  "--line-number",
  "--no-line-number",
  "--with-filename",
  "--pretty",
  "--heading",
  "--no-heading",
  "--column",
  "--no-column",
  "--no-messages",
  "--no-ignore-messages",
  "--line-buffered",
  "--block-buffered",
  "--mmap",
  "--no-mmap",
  "--no-config",
  "--sort-files",
  "--no-context-separator",
  "--max-columns-preview",
  "--no-hidden",
  "--ignore",
]);

const RG_COSMETIC_WITH_ARG = new Set([
  "--color",
  "--colors",
  "--context-separator",
  "--field-context-separator",
  "--field-match-separator",
  "--max-columns",
  "--path-separator",
  "--threads",
  "--sort",
  "--sortr",
  "--hyperlink-format",
]);

function parseRgCommand(args: string[]): ParsedSearchCommand | null {
  let isFilesMode = false;
  const regexPatterns: string[] = [];
  const globEntries: Array<{ pattern: string; kind: "glob" | "iglob" | "type" }> = [];
  let globCaseInsensitive = false;
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  const ctx: ContextState = {};
  let limit: number | undefined;
  let maxDepth: number | undefined;
  let maxPerFile: number | undefined;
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
    if (arg === "--glob-case-insensitive") {
      globCaseInsensitive = true;
      continue;
    }
    if (arg === "--no-glob-case-insensitive") {
      globCaseInsensitive = false;
      continue;
    }

    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--files-without-match") {
      outputMode = "filesWithoutMatch";
      continue;
    }
    if (arg === "--count" || arg === "--count-matches") {
      if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
      continue;
    }

    if (arg === "--max-depth") {
      if (i + 1 >= args.length) return null;
      const val = parsePositiveInt(args[++i], MAX_DIRECTORY_DEPTH);
      if (val === undefined) return null;
      maxDepth = val;
      continue;
    }
    if (arg.startsWith("--max-depth=")) {
      const val = parsePositiveInt(arg.slice(12), MAX_DIRECTORY_DEPTH);
      if (val === undefined) return null;
      maxDepth = val;
      continue;
    }

    if (arg === "--max-count") {
      if (i + 1 >= args.length) return null;
      const val = parsePositiveInt(args[++i]);
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parsePositiveInt(arg.slice(12));
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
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

    if (arg === "--glob") {
      if (i + 1 >= args.length) return null;
      globEntries.push({ pattern: args[++i], kind: "glob" });
      continue;
    }
    if (arg === "--iglob") {
      if (i + 1 >= args.length) return null;
      globEntries.push({ pattern: args[++i], kind: "iglob" });
      continue;
    }
    if (arg.startsWith("--glob=")) {
      globEntries.push({ pattern: arg.slice(7), kind: "glob" });
      continue;
    }
    if (arg.startsWith("--iglob=")) {
      globEntries.push({ pattern: arg.slice(8), kind: "iglob" });
      continue;
    }

    if (arg === "--type") {
      if (i + 1 >= args.length) return null;
      globEntries.push({ pattern: expandRgType(args[++i], false).pattern, kind: "type" });
      continue;
    }
    if (arg.startsWith("--type=")) {
      globEntries.push({ pattern: expandRgType(arg.slice(7), false).pattern, kind: "type" });
      continue;
    }
    if (arg === "--type-not") {
      if (i + 1 >= args.length) return null;
      globEntries.push({ pattern: expandRgType(args[++i], true).pattern, kind: "type" });
      continue;
    }
    if (arg.startsWith("--type-not=")) {
      globEntries.push({ pattern: expandRgType(arg.slice(11), true).pattern, kind: "type" });
      continue;
    }

    if (arg === "--context" || arg === "--after-context" || arg === "--before-context") {
      if (i + 1 >= args.length) return null;
      const kind = arg === "--after-context" ? "after" : arg === "--before-context" ? "before" : "both";
      if (!setContextState(ctx, kind, args[++i])) return null;
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const kind = arg.startsWith("--after-context=")
        ? "after"
        : arg.startsWith("--before-context=")
          ? "before"
          : "both";
      if (!setContextState(ctx, kind, arg.slice(arg.indexOf("=") + 1))) return null;
      continue;
    }

    if (RG_COSMETIC_NO_ARG.has(arg)) {
      continue;
    }
    if (RG_COSMETIC_WITH_ARG.has(arg)) {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (arg.startsWith("--") && eqIdx > 2 && RG_COSMETIC_WITH_ARG.has(arg.slice(0, eqIdx))) {
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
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
          if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
        } else if (c === "n" || c === "N" || c === "H" || c === "p") {
          continue;
        } else if (c === "e") {
          const rest = arg.slice(j + 1);
          if (rest) regexPatterns.push(rest);
          else if (i + 1 < args.length) regexPatterns.push(args[++i]);
          else return null;
          break;
        } else if (c === "g") {
          const rest = arg.slice(j + 1);
          if (rest) globEntries.push({ pattern: rest, kind: "glob" });
          else if (i + 1 < args.length) globEntries.push({ pattern: args[++i], kind: "glob" });
          else return null;
          break;
        } else if (c === "d") {
          const rest = arg.slice(j + 1);
          const rawVal = rest || (i + 1 < args.length ? args[++i] : undefined);
          const val = parsePositiveInt(rawVal, MAX_DIRECTORY_DEPTH);
          if (val === undefined) return null;
          maxDepth = val;
          break;
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const rawVal = rest || (i + 1 < args.length ? args[++i] : undefined);
          const val = parsePositiveInt(rawVal);
          if (val === undefined) return null;
          maxPerFile = val;
          break;
        } else if (c === "t" || c === "T") {
          const rest = arg.slice(j + 1);
          const typeVal = rest || (i + 1 < args.length ? args[++i] : "");
          if (!typeVal) return null;
          globEntries.push({ pattern: expandRgType(typeVal, c === "T").pattern, kind: "type" });
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : undefined);
          const kind = c === "A" ? "after" : c === "B" ? "before" : "both";
          if (!setContextState(ctx, kind, valStr)) return null;
          break;
        } else if (c === "j" || c === "M") {
          if (!arg.slice(j + 1)) {
            if (i + 1 >= args.length) return null;
            i++;
          }
          break;
        } else {
          return null;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  const globs: GlobSpec[] = globEntries.map((entry) => ({
    pattern: entry.pattern,
    ignoreCase: entry.kind === "iglob" || (entry.kind === "glob" && globCaseInsensitive),
  }));

  if (isFilesMode) {
    if (regexPatterns.length > 0 || maxPerFile !== undefined) return null;
    const realPaths: string[] = [];
    const allGlobs: GlobSpec[] = [...globs];
    for (const p of positionals) {
      if (p.includes("*") || p.includes("?")) {
        allGlobs.push({ pattern: p.replace(/^\.\//, ""), ignoreCase: false });
      } else {
        realPaths.push(p);
      }
    }
    const normalizedGlobs = normalizeGlobList(allGlobs);
    if (normalizedGlobs.some((g) => !hasValidGlobDelimiters(g.pattern))) return null;
    const paths = realPaths.length > 0 ? realPaths : undefined;
    const globStrings = normalizedGlobs.map((g) => g.pattern);
    return {
      type: "find",
      path: paths?.[0],
      paths: paths && paths.length > 1 ? paths : undefined,
      pattern: globStrings.length === 1 ? globStrings[0] : undefined,
      patterns: globStrings.length > 1 ? globStrings : undefined,
      queries: normalizedGlobs.length > 0 ? [{ pattern: "", globConstraints: normalizedGlobs }] : undefined,
      maxDepth,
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
    allowLookaround: false,
    paths: positionals,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
    limit,
    maxDepth,
    maxPerFile,
    outputMode,
  });
}

const GREP_COSMETIC_NO_ARG = new Set([
  "--line-number",
  "--with-filename",
  "--no-messages",
  "--line-buffered",
  "--no-group-separator",
  "--color",
  "--colour",
  "--binary-files=without-match",
]);

function parseGrepCommand(
  args: string[],
  defaults: { extended?: boolean; literal?: boolean } = {}
): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: GlobSpec[] = [];
  const excludeDirs: string[] = [];
  let ignoreCase: boolean | undefined;
  let literal = defaults.literal;
  let extended = defaults.extended ?? false;
  const ctx: ContextState = {};
  let limit: number | undefined;
  let maxPerFile: number | undefined;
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
    if (arg === "--no-ignore-case") {
      ignoreCase = false;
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
    if (arg === "--files-without-match") {
      outputMode = "filesWithoutMatch";
      continue;
    }
    if (arg === "--count" || arg === "--count-matches") {
      if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
      continue;
    }
    if (arg === "--max-count") {
      if (i + 1 >= args.length) return null;
      const val = parsePositiveInt(args[++i]);
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parsePositiveInt(arg.slice(12));
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg === "--recursive" || arg === "--dereference-recursive" || arg === "--directories=recurse") {
      continue;
    }
    if (arg === "--directories") {
      if (i + 1 >= args.length || args[++i] !== "recurse") return null;
      continue;
    }
    if (arg === "--binary-files") {
      if (i + 1 >= args.length || args[++i] !== "without-match") return null;
      continue;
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
      globs.push({ pattern: args[++i], ignoreCase: false });
      continue;
    }
    if (arg.startsWith("--include=")) {
      globs.push({ pattern: arg.slice(10), ignoreCase: false });
      continue;
    }
    if (arg === "--exclude") {
      if (i + 1 >= args.length) return null;
      globs.push({ pattern: `!${args[++i]}`, ignoreCase: false });
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      globs.push({ pattern: `!${arg.slice(10)}`, ignoreCase: false });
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
      if (i + 1 >= args.length) return null;
      const kind = arg === "--after-context" ? "after" : arg === "--before-context" ? "before" : "both";
      if (!setContextState(ctx, kind, args[++i])) return null;
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const kind = arg.startsWith("--after-context=")
        ? "after"
        : arg.startsWith("--before-context=")
          ? "before"
          : "both";
      if (!setContextState(ctx, kind, arg.slice(arg.indexOf("=") + 1))) return null;
      continue;
    }

    if (
      GREP_COSMETIC_NO_ARG.has(arg) ||
      arg.startsWith("--color=") ||
      arg.startsWith("--colour=") ||
      arg.startsWith("--group-separator=") ||
      arg.startsWith("--label=")
    ) {
      continue;
    }
    if (arg === "--group-separator" || arg === "--label") {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "F") literal = true;
        else if (c === "E") extended = true;
        else if (c === "G") extended = false;
        else if (c === "w") wordRegexp = true;
        else if (c === "x") lineRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "L") outputMode = "filesWithoutMatch";
        else if (c === "c") {
          if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
        } else if (c === "r" || c === "R" || c === "n" || c === "H" || c === "s" || c === "I") {
          continue;
        } else if (c === "e") {
          const rest = arg.slice(j + 1);
          if (rest) regexPatterns.push(rest);
          else if (i + 1 < args.length) regexPatterns.push(args[++i]);
          else return null;
          break;
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const rawVal = rest || (i + 1 < args.length ? args[++i] : undefined);
          const val = parsePositiveInt(rawVal);
          if (val === undefined) return null;
          maxPerFile = val;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : undefined);
          const kind = c === "A" ? "after" : c === "B" ? "before" : "both";
          if (!setContextState(ctx, kind, valStr)) return null;
          break;
        } else if (c === "d") {
          const rest = arg.slice(j + 1);
          const action = rest || (i + 1 < args.length ? args[++i] : "");
          if (action !== "recurse") return null;
          break;
        } else {
          return null;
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
      if (p) globs.push({ pattern: `!${p}/**`, ignoreCase: false });
    }
  }

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    lineRegexp,
    bre: !extended && !literal,
    ignoreCase,
    allowLookaround: false,
    paths: positionals,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
    limit,
    maxPerFile,
    outputMode,
  });
}

const AG_COSMETIC_NO_ARG = new Set([
  "--nocolor",
  "--color",
  "--heading",
  "--noheading",
  "--column",
  "--numbers",
  "--nonumbers",
  "--group",
  "--nogroup",
]);

function parseAgCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: GlobSpec[] = [];
  let filenameSearchPattern: string | undefined;
  let isFilenameSearch = false;
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  const ctx: ContextState = {};
  let maxPerFile: number | undefined;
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
    if (arg === "--files-without-matches") {
      outputMode = "filesWithoutMatch";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
      continue;
    }
    if (arg === "--max-count") {
      if (i + 1 >= args.length) return null;
      const val = parsePositiveInt(args[++i]);
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parsePositiveInt(arg.slice(12));
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg === "--workers") {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    if (arg.startsWith("--workers=")) {
      continue;
    }
    if (arg === "--context" || arg === "--after" || arg === "--before") {
      if (i + 1 >= args.length) return null;
      const kind = arg === "--after" ? "after" : arg === "--before" ? "before" : "both";
      if (!setContextState(ctx, kind, args[++i])) return null;
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after=") || arg.startsWith("--before=")) {
      const kind = arg.startsWith("--after=") ? "after" : arg.startsWith("--before=") ? "before" : "both";
      if (!setContextState(ctx, kind, arg.slice(arg.indexOf("=") + 1))) return null;
      continue;
    }
    if (arg === "--ignore") {
      if (i + 1 >= args.length) return null;
      globs.push({ pattern: `!${args[++i]}`, ignoreCase: false });
      continue;
    }
    if (arg.startsWith("--ignore=")) {
      globs.push({ pattern: `!${arg.slice(9)}`, ignoreCase: false });
      continue;
    }
    if (AG_COSMETIC_NO_ARG.has(arg)) {
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "i") ignoreCase = true;
        else if (c === "s") ignoreCase = false;
        else if (c === "S") ignoreCase = undefined;
        else if (c === "F" || c === "Q") literal = true;
        else if (c === "w") wordRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "L") outputMode = "filesWithoutMatch";
        else if (c === "c") {
          if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
        } else if (c === "m") {
          const rest = arg.slice(j + 1);
          const rawVal = rest || (i + 1 < args.length ? args[++i] : undefined);
          const val = parsePositiveInt(rawVal);
          if (val === undefined) return null;
          maxPerFile = val;
          break;
        } else if (c === "g") {
          isFilenameSearch = true;
          const rest = arg.slice(j + 1);
          filenameSearchPattern = rest || (i + 1 < args.length ? args[++i] : undefined);
          if (!filenameSearchPattern) return null;
          break;
        } else if (c === "G") {
          const rest = arg.slice(j + 1);
          const pat = rest || (i + 1 < args.length ? args[++i] : "");
          // Convert simple regex extension filter like `\.ts$` to `*.ts`; reject arbitrary regexes
          const extMatch = pat.match(/^\\\.([a-zA-Z0-9_-]+)\$$/);
          if (extMatch) globs.push({ pattern: `*.${extMatch[1]}`, ignoreCase: false });
          else return null;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : undefined);
          const kind = c === "A" ? "after" : c === "B" ? "before" : "both";
          if (!setContextState(ctx, kind, valStr)) return null;
          break;
        } else {
          return null;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (isFilenameSearch) {
    const paths = positionals.length > 0 ? positionals : undefined;
    const normPattern = filenameSearchPattern ? normalizeFindGlobPattern(filenameSearchPattern) : undefined;
    if (normPattern && !hasValidGlobDelimiters(normPattern)) return null;
    return {
      type: "find",
      pattern: normPattern,
      path: paths?.[0],
      paths: paths && paths.length > 1 ? paths : undefined,
    };
  }

  if (positionals.length > 0) regexPatterns.push(positionals.shift()!);

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    ignoreCase,
    allowLookaround: true,
    paths: positionals,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
    maxPerFile,
    outputMode,
  });
}

const ACK_COSMETIC_NO_ARG = new Set([
  "--nocolor",
  "--color",
  "--heading",
  "--noheading",
  "--column",
  "--nocolumn",
  "--group",
  "--nogroup",
  "--with-filename",
]);

function parseAckCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const globs: GlobSpec[] = [];
  let isFilesOnly = false;
  let filenamePat: string | undefined;
  let ignoreCase: boolean | undefined;
  let literal: boolean | undefined;
  let wordRegexp = false;
  const ctx: ContextState = {};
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
    if (arg === "--match") {
      if (i + 1 >= args.length) return null;
      regexPatterns.push(args[++i]);
      continue;
    }
    if (arg.startsWith("--match=")) {
      regexPatterns.push(arg.slice(8));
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
    if (arg === "--files-with-matches") {
      outputMode = "files";
      continue;
    }
    if (arg === "--files-without-matches") {
      outputMode = "filesWithoutMatch";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
      continue;
    }
    if (arg === "--context" || arg === "--after-context" || arg === "--before-context") {
      if (i + 1 >= args.length) return null;
      const kind = arg === "--after-context" ? "after" : arg === "--before-context" ? "before" : "both";
      if (!setContextState(ctx, kind, args[++i])) return null;
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const kind = arg.startsWith("--after-context=")
        ? "after"
        : arg.startsWith("--before-context=")
          ? "before"
          : "both";
      if (!setContextState(ctx, kind, arg.slice(arg.indexOf("=") + 1))) return null;
      continue;
    }
    if (ACK_COSMETIC_NO_ARG.has(arg)) {
      continue;
    }
    if (arg.startsWith("--")) {
      const longType = arg.slice(2);
      if (longType in RG_TYPE_MAP) {
        globs.push(expandRgType(longType, false));
        continue;
      }
      return null;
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
          if (!filenamePat) return null;
          break;
        } else if (c === "l") {
          outputMode = "files";
        } else if (c === "L") {
          outputMode = "filesWithoutMatch";
        } else if (c === "c") {
          if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
        } else if (c === "H") {
          continue;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : undefined);
          const kind = c === "A" ? "after" : c === "B" ? "before" : "both";
          if (!setContextState(ctx, kind, valStr)) return null;
          break;
        } else {
          return null;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (isFilesOnly) {
    const paths = positionals.length > 0 ? positionals : undefined;
    const normPattern = filenamePat ? normalizeFindGlobPattern(filenamePat) : undefined;
    if (normPattern && !hasValidGlobDelimiters(normPattern)) return null;
    return {
      type: "find",
      pattern: normPattern,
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
    allowLookaround: true,
    paths: positionals,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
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

const GIT_GREP_COSMETIC_NO_ARG = new Set([
  "--line-number",
  "--heading",
  "--break",
  "--column",
  "--color",
  "--no-color",
  "--recursive",
]);

function parseGitSearchCommand(args: string[], baseCwd: string): InternalParseResult | null {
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
  let wordRegexp = false;
  let lineRegexp = false;
  const ctx: ContextState = {};
  let limit: number | undefined;
  let maxPerFile: number | undefined;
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
    if (arg === "--files-without-match") {
      outputMode = "filesWithoutMatch";
      continue;
    }
    if (arg === "--count") {
      if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
      continue;
    }
    if (arg === "--max-count") {
      if (j + 1 >= grepArgs.length) return null;
      const val = parsePositiveInt(grepArgs[++j]);
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg.startsWith("--max-count=")) {
      const val = parsePositiveInt(arg.slice(12));
      if (val === undefined) return null;
      maxPerFile = val;
      continue;
    }
    if (arg === "--context" || arg === "--after-context" || arg === "--before-context") {
      if (j + 1 >= grepArgs.length) return null;
      const kind = arg === "--after-context" ? "after" : arg === "--before-context" ? "before" : "both";
      if (!setContextState(ctx, kind, grepArgs[++j])) return null;
      continue;
    }
    if (arg.startsWith("--context=") || arg.startsWith("--after-context=") || arg.startsWith("--before-context=")) {
      const kind = arg.startsWith("--after-context=")
        ? "after"
        : arg.startsWith("--before-context=")
          ? "before"
          : "both";
      if (!setContextState(ctx, kind, arg.slice(arg.indexOf("=") + 1))) return null;
      continue;
    }
    if (arg === "--threads") {
      if (j + 1 >= grepArgs.length) return null;
      j++;
      continue;
    }
    if (GIT_GREP_COSMETIC_NO_ARG.has(arg) || arg.startsWith("--color=") || arg.startsWith("--threads=")) {
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
    }

    if (/^-\d+$/.test(arg)) {
      if (!setContextState(ctx, "both", arg.slice(1))) return null;
      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k++) {
        const c = arg[k];
        if (c === "i") ignoreCase = true;
        else if (c === "F") literal = true;
        else if (c === "E") extended = true;
        else if (c === "G") extended = false;
        else if (c === "w") wordRegexp = true;
        else if (c === "x") lineRegexp = true;
        else if (c === "l") outputMode = "files";
        else if (c === "L") outputMode = "filesWithoutMatch";
        else if (c === "c") {
          if (outputMode !== "files" && outputMode !== "filesWithoutMatch") outputMode = "count";
        } else if (c === "r" || c === "n" || c === "H" || c === "I") {
          continue;
        } else if (c === "m") {
          const rest = arg.slice(k + 1);
          const rawVal = rest || (j + 1 < grepArgs.length ? grepArgs[++j] : undefined);
          const val = parsePositiveInt(rawVal);
          if (val === undefined) return null;
          maxPerFile = val;
          break;
        } else if (c === "e") {
          const rest = arg.slice(k + 1);
          if (rest) regexPatterns.push(rest);
          else if (j + 1 < grepArgs.length) regexPatterns.push(grepArgs[++j]);
          else return null;
          break;
        } else if (c === "C" || c === "A" || c === "B") {
          const rest = arg.slice(k + 1);
          const valStr = rest || (j + 1 < grepArgs.length ? grepArgs[++j] : undefined);
          const kind = c === "A" ? "after" : c === "B" ? "before" : "both";
          if (!setContextState(ctx, kind, valStr)) return null;
          break;
        } else {
          return null;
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
  const globs: GlobSpec[] = [];
  const baseCheckCwd = cwd ? path.resolve(baseCwd, cwd) : baseCwd;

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
      globs.push({ pattern: p.startsWith("*.") ? p : p.replace(/^\.\//, ""), ignoreCase: false });
    } else {
      paths.push(p);
    }
  }

  const cmd = finalizeGrepPatterns(regexPatterns, {
    literal,
    wordRegexp,
    lineRegexp,
    bre: !extended && !literal,
    ignoreCase,
    allowLookaround: false,
    paths,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
    limit,
    maxPerFile,
    outputMode,
    cwd,
  });
  return cmd ? { cmd } : null;
}

function normalizeFindGlobPattern(rawPattern: string): string {
  let p = rawPattern.trim().replace(/^["']|["']$/g, "");
  if (!p) return "";
  // Exact extension filter e.g. *.ts, *.test.ts, or *.{ts,tsx}
  if (/^\*\.[a-zA-Z0-9_.-]+$/.test(p) || /^\*\.\{[a-zA-Z0-9_,-]+\}$/.test(p)) {
    return p;
  }
  // Preserve leading `*` when there are no other wildcards or path separators (e.g. `*Makefile`, `*.test.ts`)
  if (p.startsWith("*") && !/[*?[\]{}/]/.test(p.slice(1))) {
    return p;
  }
  // Normalize `./src/*` or `*/node_modules/*` path globs to `src/**` / `node_modules/**`
  if (p.startsWith("./")) p = p.slice(2);
  if (p.startsWith("*/")) p = p.slice(2);
  if (p.endsWith("/*")) {
    return `${p.slice(0, -1)}**`.replace(/^\/+/, "");
  }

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
  "-perm",
  "-user",
  "-group",
  "-newer",
  "-anewer",
  "-cnewer",
  "-links",
  "-inum",
  "-regex",
  "-iregex",
]);

const FIND_SIZE_UNITS: Record<string, number> = {
  b: 512,
  c: 1,
  w: 2,
  k: 1024,
  M: 1024 * 1024,
  G: 1024 * 1024 * 1024,
};

function parseFindSizeArg(raw: string): FindSizeFilter | null {
  const m = raw.match(/^([+-]?)(\d+)([bcwkMG]?)$/);
  if (!m) return null;
  const value = parseInt(m[2], 10);
  if (!Number.isSafeInteger(value)) return null;
  const unitBytes = FIND_SIZE_UNITS[m[3] || "b"];
  if (!unitBytes) return null;
  const op: FindSizeFilter["op"] = m[1] === "+" ? "gt" : m[1] === "-" ? "lt" : "eq";
  return { op, value, unitBytes };
}

function negateFindSizeFilter(filter: FindSizeFilter): FindSizeFilter {
  switch (filter.op) {
    case "eq": return { ...filter, op: "ne" };
    case "ne": return { ...filter, op: "eq" };
    case "gt": return { ...filter, op: "le" };
    case "le": return { ...filter, op: "gt" };
    case "lt": return { ...filter, op: "ge" };
    case "ge": return { ...filter, op: "lt" };
  }
}

function normalizeFindPredicateGlob(rawPattern: string, isPathPred: boolean): string {
  let p = rawPattern.trim().replace(/^["']|["']$/g, "");
  if (!p) return "";
  if (isPathPred) {
    if (p.startsWith("./")) p = p.slice(2);
    if (p.startsWith("*/")) p = p.slice(2);
    if (p.endsWith("/*")) {
      p = `${p.slice(0, -1)}**`;
    }
    p = p.replace(/^\/+/, "");
  }
  return p;
}

const MAX_FIND_DNF_BRANCHES = 32;

type FindAstNode =
  | {
      kind: "pred";
      globs: GlobConstraint[];
      sizeFilters?: FindSizeFilter[];
      emptyOnly?: boolean;
      findType?: "file" | "directory";
      minDepth?: number;
      maxDepth?: number;
      printZero?: boolean;
      isPrune?: boolean;
    }
  | { kind: "not"; child: FindAstNode }
  | { kind: "and"; left: FindAstNode; right: FindAstNode }
  | { kind: "or"; parts: FindAstNode[] }
  | { kind: "true" };

interface FindDnfBranch {
  globs: GlobConstraint[];
  sizeFilters?: FindSizeFilter[];
  emptyOnly?: boolean;
  findType?: "file" | "directory";
  minDepth?: number;
  maxDepth?: number;
  printZero: boolean;
}

function findNodeHasPrune(node: FindAstNode): boolean {
  switch (node.kind) {
    case "pred":
      return Boolean(node.isPrune);
    case "not":
      return findNodeHasPrune(node.child);
    case "and":
      return findNodeHasPrune(node.left) || findNodeHasPrune(node.right);
    case "or":
      return node.parts.some(findNodeHasPrune);
    case "true":
      return false;
  }
}

function stripPruneFromAndNode(node: FindAstNode): { clean: FindAstNode; foundPrune: boolean } {
  if (node.kind === "pred") {
    if (node.isPrune) {
      return { clean: { kind: "true" }, foundPrune: true };
    }
    return { clean: node, foundPrune: false };
  }
  if (node.kind === "and") {
    const l = stripPruneFromAndNode(node.left);
    const r = stripPruneFromAndNode(node.right);
    if (!l.foundPrune && !r.foundPrune) {
      return { clean: node, foundPrune: false };
    }
    if (l.clean.kind === "true") return { clean: r.clean, foundPrune: true };
    if (r.clean.kind === "true") return { clean: l.clean, foundPrune: true };
    return {
      clean: { kind: "and", left: l.clean, right: r.clean },
      foundPrune: true,
    };
  }
  return { clean: node, foundPrune: false };
}

function expandPruneDirNode(node: FindAstNode): FindAstNode {
  if (node.kind === "pred") {
    if (
      node.globs.length === 1 &&
      !node.globs[0].pattern.startsWith("!") &&
      !node.globs[0].pattern.includes("/") &&
      !node.globs[0].pattern.endsWith("/**")
    ) {
      const g = node.globs[0];
      return {
        kind: "or",
        parts: [
          { kind: "pred", globs: [{ pattern: `${g.pattern}/**`, ignoreCase: g.ignoreCase }] },
          { kind: "pred", globs: [g] },
        ],
      };
    }
    return node;
  }
  if (node.kind === "and") {
    return { kind: "and", left: expandPruneDirNode(node.left), right: expandPruneDirNode(node.right) };
  }
  if (node.kind === "or") {
    return { kind: "or", parts: node.parts.map(expandPruneDirNode) };
  }
  return node;
}

function combineFindBranches(a: FindDnfBranch, b: FindDnfBranch): FindDnfBranch | null {
  if (a.findType && b.findType && a.findType !== b.findType) {
    return null;
  }
  if (a.emptyOnly !== undefined && b.emptyOnly !== undefined && a.emptyOnly !== b.emptyOnly) {
    return null;
  }
  const globs = [...a.globs];
  for (const g of b.globs) {
    if (!globs.some((existing) => existing.pattern === g.pattern && Boolean(existing.ignoreCase) === Boolean(g.ignoreCase))) {
      globs.push(g);
    }
  }
  const sizeFilters = [...(a.sizeFilters ?? []), ...(b.sizeFilters ?? [])];
  const minDepth =
    a.minDepth !== undefined && b.minDepth !== undefined
      ? Math.max(a.minDepth, b.minDepth)
      : (a.minDepth ?? b.minDepth);
  const maxDepth =
    a.maxDepth !== undefined && b.maxDepth !== undefined
      ? Math.min(a.maxDepth, b.maxDepth)
      : (a.maxDepth ?? b.maxDepth);
  return {
    globs,
    sizeFilters: sizeFilters.length > 0 ? sizeFilters : undefined,
    emptyOnly: a.emptyOnly ?? b.emptyOnly,
    findType: a.findType ?? b.findType,
    minDepth,
    maxDepth,
    printZero: a.printZero || b.printZero,
  };
}

function andFindBranchLists(left: FindDnfBranch[], right: FindDnfBranch[]): FindDnfBranch[] | null {
  if (left.length * right.length > MAX_FIND_DNF_BRANCHES) return null;
  const out: FindDnfBranch[] = [];
  for (const l of left) {
    for (const r of right) {
      const combined = combineFindBranches(l, r);
      if (!combined) return null;
      out.push(combined);
      if (out.length > MAX_FIND_DNF_BRANCHES) return null;
    }
  }
  return out;
}

function evalFindNode(node: FindAstNode): FindDnfBranch[] | null {
  switch (node.kind) {
    case "true":
      return [{ globs: [], printZero: false }];
    case "pred":
      if (node.isPrune) return null;
      return [
        {
          globs: node.globs,
          sizeFilters: node.sizeFilters,
          emptyOnly: node.emptyOnly,
          findType: node.findType,
          minDepth: node.minDepth,
          maxDepth: node.maxDepth,
          printZero: Boolean(node.printZero),
        },
      ];
    case "not": {
      const child = node.child;
      if (child.kind === "not") return evalFindNode(child.child);
      if (child.kind === "and") {
        return evalFindNode({
          kind: "or",
          parts: [
            { kind: "not", child: child.left },
            { kind: "not", child: child.right },
          ],
        });
      }
      if (child.kind === "or") {
        if (child.parts.length === 0) return null;
        let acc: FindAstNode = { kind: "not", child: child.parts[0] };
        for (let i = 1; i < child.parts.length; i++) {
          acc = { kind: "and", left: acc, right: { kind: "not", child: child.parts[i] } };
        }
        return evalFindNode(acc);
      }
      if (child.kind === "pred") {
        if (
          child.findType !== undefined ||
          child.minDepth !== undefined ||
          child.maxDepth !== undefined ||
          child.isPrune ||
          child.printZero
        ) {
          return null;
        }
        const constraintKinds =
          (child.globs.length > 0 ? 1 : 0) +
          ((child.sizeFilters?.length ?? 0) > 0 ? 1 : 0) +
          (child.emptyOnly !== undefined ? 1 : 0);
        if (constraintKinds !== 1) return null;

        if (child.emptyOnly !== undefined) {
          return [{ globs: [], emptyOnly: !child.emptyOnly, printZero: false }];
        }
        if (child.sizeFilters?.length === 1) {
          return [{ globs: [], sizeFilters: [negateFindSizeFilter(child.sizeFilters[0])], printZero: false }];
        }
        if (child.globs.length === 1) {
          const g = child.globs[0];
          const negated = g.pattern.startsWith("!") ? g.pattern.slice(1) : `!${g.pattern}`;
          return [{ globs: [{ pattern: negated, ignoreCase: g.ignoreCase }], printZero: false }];
        }
        return null;
      }
      return null;
    }
    case "and": {
      const left = evalFindNode(node.left);
      const right = evalFindNode(node.right);
      if (!left || !right) return null;
      return andFindBranchLists(left, right);
    }
    case "or": {
      if (node.parts.length === 0) return null;
      const prunedExclusions: FindAstNode[] = [];
      const activeParts: FindAstNode[] = [];

      for (let i = 0; i < node.parts.length; i++) {
        const part = node.parts[i];
        if (findNodeHasPrune(part)) {
          // Only `<predicates> -prune -o <rest>` is supported; trailing `-prune` has no `<rest>`.
          if (i === node.parts.length - 1) return null;
          const stripped = stripPruneFromAndNode(part);
          if (!stripped.foundPrune || findNodeHasPrune(stripped.clean)) return null;
          if (stripped.clean.kind !== "true") {
            prunedExclusions.push({ kind: "not", child: expandPruneDirNode(stripped.clean) });
          }
        } else {
          activeParts.push(part);
        }
      }

      if (activeParts.length === 0) return null;

      let exclBranches: FindDnfBranch[] = [{ globs: [], printZero: false }];
      for (const excl of prunedExclusions) {
        const evaluated = evalFindNode(excl);
        if (!evaluated) return null;
        const next = andFindBranchLists(exclBranches, evaluated);
        if (!next) return null;
        exclBranches = next;
      }

      const out: FindDnfBranch[] = [];
      for (const part of activeParts) {
        const branches = evalFindNode(part);
        if (!branches) return null;
        const withExcl = andFindBranchLists(branches, exclBranches);
        if (!withExcl) return null;
        out.push(...withExcl);
        if (out.length > MAX_FIND_DNF_BRANCHES) return null;
      }
      return out;
    }
  }
}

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

  const exprTokens = args.slice(idx);
  let pos = 0;

  const isPrimaryStart = (tok: string | undefined): boolean => {
    if (!tok) return false;
    return tok === "(" || tok === "!" || tok === "-not" || (tok.startsWith("-") && tok !== "-o" && tok !== "-or" && tok !== "-a" && tok !== "-and");
  };

  const parseOr = (): FindAstNode | null => {
    const first = parseAnd();
    if (!first) return null;
    const parts: FindAstNode[] = [first];
    while (pos < exprTokens.length && (exprTokens[pos] === "-o" || exprTokens[pos] === "-or")) {
      pos++;
      const next = parseAnd();
      if (!next) return null;
      parts.push(next);
    }
    return parts.length === 1 ? parts[0] : { kind: "or", parts };
  };

  const parseAnd = (): FindAstNode | null => {
    let left = parseUnary();
    if (!left) return null;
    while (pos < exprTokens.length) {
      const tok = exprTokens[pos];
      if (tok === ")" || tok === "-o" || tok === "-or") break;
      if (tok === "-a" || tok === "-and") {
        pos++;
        const right = parseUnary();
        if (!right) return null;
        left = { kind: "and", left, right };
        continue;
      }
      if (!isPrimaryStart(tok)) return null;
      const right = parseUnary();
      if (!right) return null;
      left = { kind: "and", left, right };
    }
    return left;
  };

  const parseUnary = (): FindAstNode | null => {
    if (pos >= exprTokens.length) return null;
    const tok = exprTokens[pos];
    if (tok === "!" || tok === "-not") {
      pos++;
      const child = parseUnary();
      if (!child) return null;
      return { kind: "not", child };
    }
    return parsePrimary();
  };

  const parsePrimary = (): FindAstNode | null => {
    if (pos >= exprTokens.length) return null;
    const arg = exprTokens[pos];

    if (arg === "(") {
      pos++;
      const inner = parseOr();
      if (!inner || exprTokens[pos] !== ")") return null;
      pos++;
      return inner;
    }

    if (arg === ")" || arg === "-a" || arg === "-and" || arg === "-o" || arg === "-or") {
      return null;
    }

    if (UNSUPPORTED_FIND_FLAGS.has(arg)) {
      return null;
    }

    if (arg === "-print") {
      pos++;
      return { kind: "true" };
    }

    if (arg === "-print0") {
      pos++;
      return { kind: "pred", globs: [], printZero: true };
    }

    if (arg === "-prune") {
      pos++;
      return { kind: "pred", globs: [], isPrune: true };
    }

    if (arg === "-empty") {
      pos++;
      return { kind: "pred", globs: [], emptyOnly: true };
    }

    if (arg === "-size") {
      if (pos + 1 >= exprTokens.length) return null;
      const filter = parseFindSizeArg(exprTokens[pos + 1]);
      if (!filter) return null;
      pos += 2;
      return { kind: "pred", globs: [], sizeFilters: [filter] };
    }

    if (arg === "-type") {
      if (pos + 1 >= exprTokens.length) return null;
      const t = exprTokens[pos + 1];
      pos += 2;
      if (t === "d") return { kind: "pred", globs: [], findType: "directory" };
      if (t === "f") return { kind: "pred", globs: [], findType: "file" };
      return null;
    }

    if (arg === "-mindepth") {
      if (pos + 1 >= exprTokens.length) return null;
      const val = parseNonNegativeInt(exprTokens[pos + 1], MAX_DIRECTORY_DEPTH);
      if (val === undefined) return null;
      pos += 2;
      return { kind: "pred", globs: [], minDepth: val };
    }

    if (arg === "-maxdepth") {
      if (pos + 1 >= exprTokens.length) return null;
      const val = parsePositiveInt(exprTokens[pos + 1], MAX_DIRECTORY_DEPTH);
      if (val === undefined) return null;
      pos += 2;
      return { kind: "pred", globs: [], maxDepth: val };
    }

    if (
      arg === "-name" ||
      arg === "-iname" ||
      arg === "-path" ||
      arg === "-ipath" ||
      arg === "-wholename" ||
      arg === "-iwholename"
    ) {
      if (pos + 1 >= exprTokens.length) return null;
      const rawPat = exprTokens[pos + 1];
      pos += 2;
      if (!hasValidGlobDelimiters(rawPat)) return null;
      const isPathPred = arg === "-path" || arg === "-ipath" || arg === "-wholename" || arg === "-iwholename";
      const norm = normalizeFindPredicateGlob(rawPat, isPathPred);
      if (!norm) return null;
      const ignoreCase = arg.startsWith("-i");
      return { kind: "pred", globs: [{ pattern: norm, ignoreCase }] };
    }

    return null;
  };

  let branches: FindDnfBranch[];
  if (exprTokens.length === 0) {
    branches = [{ globs: [], printZero: false }];
  } else {
    const ast = parseOr();
    if (!ast || pos !== exprTokens.length) {
      return null;
    }
    const evaluated = evalFindNode(ast);
    if (!evaluated || evaluated.length === 0) {
      return null;
    }
    branches = evaluated;
  }

  const findType = branches[0].findType;
  const minDepth = branches[0].minDepth;
  const maxDepth = branches[0].maxDepth;
  for (const b of branches) {
    if (b.findType !== findType) return null;
    if (b.minDepth !== minDepth) return null;
    if (b.maxDepth !== maxDepth) return null;
  }

  // `-size` and `-empty` semantics differ on directories vs files (dir block sizes, hidden files);
  // only adopt when `-type f` is explicit.
  const hasMetadataPredicate = branches.some((b) => (b.sizeFilters?.length ?? 0) > 0 || b.emptyOnly !== undefined);
  if (hasMetadataPredicate && findType !== "file") {
    return null;
  }

  const requiresXargsZero = branches.some((b) => b.printZero);
  const queries: SearchQueryConstraints[] = branches.map((b) => ({
    pattern: "",
    ...(b.globs.length > 0 ? { globConstraints: b.globs } : {}),
    ...(b.sizeFilters?.length ? { sizeFilters: b.sizeFilters } : {}),
    ...(b.emptyOnly !== undefined ? { emptyOnly: b.emptyOnly } : {}),
  }));
  const nonEmptyBranches = branches
    .map((b) => b.globs.map((g) => g.pattern).join(" ").trim())
    .filter(Boolean);
  const hasConstraints = queries.some(
    (q) => (q.globConstraints?.length ?? 0) > 0 || (q.sizeFilters?.length ?? 0) > 0 || q.emptyOnly !== undefined
  );

  const targetPaths = paths.length > 0 ? paths : ["."];

  return {
    cmd: {
      type: "find",
      path: targetPaths[0],
      paths: targetPaths.length > 1 ? targetPaths : undefined,
      pattern: nonEmptyBranches.length === 1 ? nonEmptyBranches[0] : undefined,
      patterns: nonEmptyBranches.length > 1 ? nonEmptyBranches : undefined,
      queries: hasConstraints ? queries : undefined,
      findType,
      depth: findType === "directory" ? maxDepth ?? MAX_DIRECTORY_DEPTH : undefined,
      minDepth,
      maxDepth: findType !== "directory" ? maxDepth : undefined,
    },
    meta: requiresXargsZero ? { requiresXargsZero: true } : undefined,
  };
}

function translateSimpleFdRegex(raw: string): string | null {
  if (!raw) return null;
  const extMatch = raw.match(/^\\\.([a-zA-Z0-9_.-]+)\$$/);
  if (extMatch) {
    return `*.${extMatch[1]}`;
  }
  let p = raw;
  if (p.startsWith("^")) {
    p = p.slice(1);
  }
  p = p.replace(/\.\*/g, " ").trim();
  if (!p || /[\\^$[\]()+*?{}|]/.test(p) || p.startsWith("git:")) {
    return null;
  }
  return p;
}

const FD_COSMETIC_WITH_ARG = new Set(["--color", "--threads"]);

function parseFdCommand(args: string[]): ParsedSearchCommand | null {
  const extensions: string[] = [];
  const excludes: string[] = [];
  const seenTypes = new Set<"file" | "directory">();
  let patternMode: "regex" | "glob" | "literal" | undefined;
  let explicitPattern: string | undefined;
  let maxDepth: number | undefined;
  let limit: number | undefined;
  const positionals: string[] = [];
  let endOfOptions = false;

  const setPatternMode = (next: "regex" | "glob" | "literal"): boolean => {
    if (patternMode && patternMode !== next) return false;
    patternMode = next;
    return true;
  };

  const addType = (t: string): boolean => {
    if (t === "d" || t === "directory") {
      seenTypes.add("directory");
      return true;
    }
    if (t === "f" || t === "file") {
      seenTypes.add("file");
      return true;
    }
    return false;
  };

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

    if (arg === "--glob") {
      if (!setPatternMode("glob")) return null;
      continue;
    }
    if (arg.startsWith("--glob=")) {
      if (!setPatternMode("glob") || explicitPattern !== undefined) return null;
      explicitPattern = arg.slice(7);
      continue;
    }

    if (arg === "--regex") {
      if (!setPatternMode("regex")) return null;
      continue;
    }
    if (arg.startsWith("--regex=")) {
      if (!setPatternMode("regex") || explicitPattern !== undefined) return null;
      explicitPattern = arg.slice(8);
      continue;
    }

    if (arg === "--fixed-strings") {
      if (!setPatternMode("literal")) return null;
      continue;
    }

    if (arg === "--type") {
      if (i + 1 >= args.length || !addType(args[++i])) return null;
      continue;
    }
    if (arg.startsWith("--type=")) {
      if (!addType(arg.slice(7))) return null;
      continue;
    }

    if (arg === "--max-depth") {
      if (i + 1 >= args.length) return null;
      const raw = args[++i];
      const val = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      continue;
    }
    if (arg.startsWith("--max-depth=")) {
      const raw = arg.slice(12);
      const val = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      maxDepth = val;
      continue;
    }

    if (arg === "--max-results") {
      if (i + 1 >= args.length) return null;
      const raw = args[++i];
      const val = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || isNaN(val) || val < 1) return null;
      limit = val;
      continue;
    }
    if (arg.startsWith("--max-results=")) {
      const raw = arg.slice(14);
      const val = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || isNaN(val) || val < 1) return null;
      limit = val;
      continue;
    }

    if (arg === "--strip-cwd-prefix") {
      continue;
    }
    if (FD_COSMETIC_WITH_ARG.has(arg)) {
      if (i + 1 >= args.length) return null;
      i++;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (arg.startsWith("--") && eqIdx > 2 && FD_COSMETIC_WITH_ARG.has(arg.slice(0, eqIdx))) {
      continue;
    }
    if (arg.startsWith("--")) {
      return null;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j];
        if (c === "1") {
          limit = 1;
        } else if (c === "F") {
          if (!setPatternMode("literal")) return null;
        } else if (c === "g") {
          if (!setPatternMode("glob")) return null;
          const rest = arg.slice(j + 1);
          if (rest) {
            if (explicitPattern !== undefined) return null;
            explicitPattern = rest;
            break;
          }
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
          if (!addType(t)) return null;
          break;
        } else if (c === "d") {
          const rest = arg.slice(j + 1);
          const valStr = rest || (i + 1 < args.length ? args[++i] : "");
          const val = parseInt(valStr, 10);
          if (!/^\d+$/.test(valStr) || isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
          maxDepth = val;
          break;
        } else if (c === "c" || c === "j") {
          if (!arg.slice(j + 1)) {
            if (i + 1 >= args.length) return null;
            i++;
          }
          break;
        } else {
          return null;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  if (seenTypes.size > 1) {
    return null;
  }
  const findType = seenTypes.size === 1 ? [...seenTypes][0] : undefined;

  const rawBasePattern = explicitPattern !== undefined ? explicitPattern : positionals.shift();
  const targetPaths = positionals;

  let basePattern: string | undefined;
  let baseGlobSpec: GlobSpec | undefined;
  if (rawBasePattern !== undefined) {
    if (!hasValidGlobDelimiters(rawBasePattern)) return null;
    if (patternMode === "glob") {
      const norm = normalizeFindGlobPattern(rawBasePattern);
      if (!norm) return null;
      basePattern = norm;
      baseGlobSpec = { pattern: norm, ignoreCase: rawBasePattern.toLowerCase() === rawBasePattern };
    } else if (patternMode === "literal") {
      if (/[*?[\]{}!]/.test(rawBasePattern) || rawBasePattern.startsWith("git:")) return null;
      basePattern = rawBasePattern;
    } else {
      const translated = translateSimpleFdRegex(rawBasePattern);
      if (!translated) return null;
      basePattern = translated;
    }
  }

  if (excludes.some((e) => !hasValidGlobDelimiters(e))) return null;
  const exclTokens = excludes
    .map((e) => normalizeFindGlobPattern(e))
    .filter(Boolean)
    .map((e) => (e.startsWith("!") ? e : `!${e}`));

  let pattern: string | undefined;
  let patterns: string[] | undefined;
  let queries: SearchQueryConstraints[] | undefined;

  if (extensions.length > 0) {
    const queryStrings = extensions.map((ext) => {
      const cleanExt = ext.replace(/^\./, "");
      if (!cleanExt || /[*?[\]{}!]/.test(cleanExt)) return "";
      const extConstraint = `*.${cleanExt}`;
      return [basePattern, extConstraint, ...exclTokens].filter(Boolean).join(" ");
    });
    if (queryStrings.some((q) => !q)) return null;
    if (queryStrings.length === 1) pattern = queryStrings[0];
    else patterns = queryStrings;
  } else {
    const q = [basePattern, ...exclTokens].filter(Boolean).join(" ");
    if (q) pattern = q;
  }

  if (baseGlobSpec && !baseGlobSpec.ignoreCase) {
    const extList = extensions.map((ext) => `.${ext.replace(/^\./, "").toLowerCase()}`);
    const exclGlobs: GlobConstraint[] = exclTokens
      .filter((t) => t.includes("*"))
      .map((t) => ({ pattern: t, ignoreCase: false }));
    const exclPaths = exclTokens.filter((t) => !t.includes("*")).map((t) => t.slice(1));
    queries = (extList.length > 0 ? extList : [undefined]).map((ext) => ({
      pattern: "",
      ...(ext ? { extensions: [ext] } : {}),
      ...(exclPaths.length > 0 ? { excludePaths: exclPaths } : {}),
      globConstraints: [baseGlobSpec!, ...exclGlobs],
    }));
  }

  return {
    type: "find",
    pattern,
    patterns,
    queries,
    path: targetPaths[0],
    paths: targetPaths.length > 1 ? targetPaths : undefined,
    findType,
    depth: findType === "directory" ? maxDepth ?? MAX_DIRECTORY_DEPTH : undefined,
    maxDepth: findType !== "directory" ? maxDepth : undefined,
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

function splitSelectStringList(raw: string): string[] | null {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) return null;
  return parts;
}

function parseSelectStringCommand(args: string[]): ParsedSearchCommand | null {
  const regexPatterns: string[] = [];
  const paths: string[] = [];
  const globs: string[] = [];
  let ignoreCase: boolean | undefined = true; // Select-String is case-insensitive by default
  let literal = false;
  const ctx: ContextState = {};
  let outputMode: GrepOutputMode | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();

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
    if (lower === "-pattern") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      regexPatterns.push(...items);
      continue;
    }
    if (lower === "-path" || lower === "-literalpath") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      paths.push(...items);
      continue;
    }
    if (lower === "-include") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      globs.push(...items);
      continue;
    }
    if (lower === "-exclude") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      for (const item of items) globs.push(`!${item}`);
      continue;
    }
    if (lower === "-context") {
      if (i + 1 >= args.length) return null;
      const parts = args[++i].split(",").map((s) => s.trim());
      if (parts.length === 1) {
        if (!setContextState(ctx, "both", parts[0])) return null;
      } else if (parts.length === 2) {
        if (!setContextState(ctx, "before", parts[0]) || !setContextState(ctx, "after", parts[1])) return null;
      } else {
        return null;
      }
      continue;
    }
    if (arg.startsWith("-")) return null;
    positionals.push(arg);
  }

  if (regexPatterns.length === 0 && positionals.length > 0) {
    regexPatterns.push(positionals.shift()!);
  }
  paths.push(...positionals);

  return finalizeGrepPatterns(regexPatterns, {
    literal,
    ignoreCase,
    allowLookaround: true,
    paths,
    globs,
    contextBefore: ctx.before,
    contextAfter: ctx.after,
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
    if (lower === "-path" || lower === "-literalpath") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      paths.push(...items);
      continue;
    }
    if (lower === "-filter" || lower === "-include") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      for (const item of items) {
        if (!hasValidGlobDelimiters(item)) return null;
        patterns.push(normalizeFindGlobPattern(item));
      }
      continue;
    }
    if (lower === "-exclude") {
      if (i + 1 >= args.length) return null;
      const items = splitSelectStringList(args[++i]);
      if (!items) return null;
      for (const item of items) {
        if (!hasValidGlobDelimiters(item)) return null;
        excludes.push(`!${normalizeFindGlobPattern(item)}`);
      }
      continue;
    }
    if (lower === "-depth") {
      if (i + 1 >= args.length) return null;
      const raw = args[++i];
      const val = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || isNaN(val) || val < 1 || val > MAX_DIRECTORY_DEPTH) return null;
      depth = val;
      recurse = true;
      continue;
    }
    if (arg.startsWith("-")) return null;
    positionals.push(arg);
  }

  // Leave plain `gci` / `gci <dir>` (without -Recurse/-Filter/-Include) as normal directory listing
  if (!recurse && patterns.length === 0) {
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
    maxDepth: findType !== "directory" ? depth : undefined,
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
    if (parsed.limit !== undefined || parsed.offset !== undefined) {
      return null;
    }
    if (parsed.type === "grep") {
      // `rg -l | wc -l` and `rg -c | wc -l` count matching files; `--files-without-match | wc -l` counts non-matching files; plain `rg | wc -l` counts matching lines
      const nextMode: GrepOutputMode =
        parsed.outputMode === "filesWithoutMatch"
          ? "filesWithoutMatch"
          : parsed.outputMode === "files" || parsed.outputMode === "count"
            ? "files"
            : "count";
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
  if (findCmd.minDepth !== undefined || grepCmd.maxDepth !== undefined) return null;
  if (findCmd.queries?.some((q) => (q.sizeFilters?.length ?? 0) > 0 || q.emptyOnly !== undefined)) {
    return null;
  }

  const extraGlobs: GlobSpec[] = [...(
    grepCmd.globConstraints
      ? grepCmd.globConstraints.map((g) => ({ pattern: g.pattern, ignoreCase: Boolean(g.ignoreCase) }))
      : (grepCmd.globs ?? (grepCmd.glob ? [grepCmd.glob] : [])).map((pattern) => ({ pattern, ignoreCase: false }))
  )];
  const excludePaths: string[] = [];
  const positiveGlobsFromBranches: GlobSpec[] = [];

  if (findCmd.queries?.length) {
    for (const q of findCmd.queries) {
      const branchPositives: GlobSpec[] = [];
      for (const excl of q.excludePaths ?? []) {
        const tok = `!${excl}`;
        if (!excludePaths.includes(tok)) excludePaths.push(tok);
      }
      for (const g of q.globConstraints ?? []) {
        if (g.pattern.startsWith("!")) {
          extraGlobs.push({ pattern: g.pattern, ignoreCase: Boolean(g.ignoreCase) });
        } else {
          branchPositives.push({ pattern: g.pattern, ignoreCase: Boolean(g.ignoreCase) });
        }
      }
      for (const ext of q.extensions ?? []) {
        branchPositives.push({ pattern: `*${ext}`, ignoreCase: true });
      }
      if (branchPositives.length > 1) {
        return null;
      }
      if (branchPositives.length === 1) {
        positiveGlobsFromBranches.push(branchPositives[0]);
      }
    }
  } else {
    // Convert `find` pattern/patterns into path exclusions (`!dir/`) and globs (`*.ts`, `*term*`)
    const findBranches = findCmd.patterns?.length
      ? findCmd.patterns
      : findCmd.pattern
        ? [findCmd.pattern]
        : [];

    for (const branch of findBranches) {
      const tokens = branch.split(/\s+/).filter(Boolean);
      const branchPositives: string[] = [];
      for (const tok of tokens) {
        if (tok.startsWith("!") && tok.length > 1) {
          const inner = tok.slice(1);
          if (inner.includes("*")) {
            extraGlobs.push({ pattern: tok, ignoreCase: false });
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
        positiveGlobsFromBranches.push({ pattern: asGlob, ignoreCase: false });
      }
    }
  }

  extraGlobs.push(...positiveGlobsFromBranches);
  const normalizedGlobs = normalizeGlobList(extraGlobs);
  const globStrings = normalizedGlobs.map((g) => g.pattern);

  const findPaths = findCmd.paths?.length ? [...findCmd.paths] : findCmd.path ? [findCmd.path] : [];
  const combinedPaths = [...findPaths, ...excludePaths];

  return {
    ...grepCmd,
    path: combinedPaths[0],
    paths: combinedPaths.length > 1 ? combinedPaths : undefined,
    glob: globStrings[0],
    globs: globStrings.length > 1 ? globStrings : undefined,
    globConstraints: normalizedGlobs.length > 0 ? normalizedGlobs : undefined,
    maxDepth: findCmd.maxDepth,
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

  if (findCmd.queries?.length) {
    const mergeQueryWithTerm = (base: SearchQueryConstraints, term: string): SearchQueryConstraints => {
      const parsedTerm = parseQueryConstraints(term);
      const extensions = [...(base.extensions ?? []), ...(parsedTerm.extensions ?? [])];
      const includePaths = [...(base.includePaths ?? []), ...(parsedTerm.includePaths ?? [])];
      const excludePaths = [...(base.excludePaths ?? []), ...(parsedTerm.excludePaths ?? [])];
      const globConstraints = [...(base.globConstraints ?? []), ...(parsedTerm.globConstraints ?? [])];
      const pattern = [base.pattern, parsedTerm.pattern].filter(Boolean).join(" ").trim();
      return {
        ...base,
        pattern,
        extensions: extensions.length > 0 ? extensions : undefined,
        includePaths: includePaths.length > 0 ? includePaths : undefined,
        excludePaths: excludePaths.length > 0 ? excludePaths : undefined,
        globConstraints: globConstraints.length > 0 ? globConstraints : undefined,
        gitFilter: base.gitFilter ?? parsedTerm.gitFilter,
      };
    };

    if (invert) {
      const exclTokens = allTerms.map((t) => (t.startsWith("!") ? t : `!${t}`));
      const nextQueries = findCmd.queries.map((q) =>
        exclTokens.reduce((acc, tok) => mergeQueryWithTerm(acc, tok), q)
      );
      return { ...findCmd, queries: nextQueries };
    }

    const nextQueries: SearchQueryConstraints[] = [];
    for (const q of findCmd.queries) {
      for (const term of allTerms) {
        nextQueries.push(mergeQueryWithTerm(q, term));
      }
    }
    return { ...findCmd, queries: nextQueries };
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
