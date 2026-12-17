const GIT_SHOW_VALUE_FLAGS = new Set([
  "-U", "--unified", "-S", "-G", "-L", "--format", "--pretty", "--abbrev",
  "--diff-filter", "--find-renames", "--find-copies", "--output", "--encoding",
  "--notes", "--date", "-X", "--strategy-option",
]);

const SUPPORTED_EXECUTABLES = new Set([
  "git", "cargo", "go", "vitest", "jest", "pytest", "npm", "pnpm", "yarn", "bun", "deno", "node",
  "rake", "rspec", "tsc", "eslint", "biome", "ruff", "oxlint", "rubocop", "golangci-lint",
  "markdownlint", "yamllint", "hadolint", "sqlfluff", "pip", "pip3", "poetry", "uv", "brew",
  "terraform", "tofu", "pre-commit", "df", "curl", "wget", "ls", "tree", "find", "docker", "podman",
  "docker-compose",
]);

const NODE_VALUE_FLAGS = new Set([
  "-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader",
  "--experimental-loader", "--conditions", "-C", "--env-file", "--max-old-space-size",
  "--inspect", "--inspect-brk", "--test-name-pattern", "--test-reporter",
  "--test-reporter-destination", "--test-concurrency", "--test-shard", "--test-timeout",
]);

const DISPLAY_PIPE_BINS = new Set(["head", "tail", "cat", "less", "more"]);

type ChainOp = "&&" | "||" | ";";

interface LexedSegment {
  words: string[];
  pipeStages: string[][];
  op?: ChainOp;
}

export interface CommandAnalysis {
  mode: "passthrough" | "single" | "compound";
  filterCommand?: string;
  hasDisplayPipe?: boolean;
  segmentCommands?: string[];
  allSegmentsRecognized?: boolean;
}

function isGitShowBlobArg(arg: string): boolean {
  if (!arg || arg.startsWith("-")) return false;
  if (arg.endsWith("^{blob}") || arg.endsWith("^{object}") || arg.endsWith("^{}")) {
    return true;
  }
  return arg.includes(":") && !arg.startsWith(":/");
}

function tokenizeSimpleShellCommand(source: string, allowGitPeel = false): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) { quote = ""; continue; }
      // Substitutions and PowerShell escapes are deliberately not interpreted.
      if (quote === '"' && /[$`\\]/.test(ch)) return;
      word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") return;
      if (started) words.push(word);
      word = "";
      started = false;
    } else if (allowGitPeel && ch === "{" && word.endsWith("^")) {
      const peel = source.slice(i).match(/^\{(?:blob|object)?\}(?=$|\s)/);
      if (!peel) return;
      word += peel[0];
      i += peel[0].length - 1;
      started = true;
    } else {
      if (/[;&|<>(){}$`\\#]/.test(ch)) return;
      word += ch;
      started = true;
    }
  }
  if (quote) return;
  if (started) words.push(word);
  return words;
}

/**
 * Lex a shell command into `;` / `&&` / `||` / `\n` segments and `|` stages while
 * ignoring harmless redirections (`2>&1`, `1>&2`, `2>/dev/null`, `</dev/null`).
 * Rejects command substitutions, subshells, brace groups, heredocs, and file writes.
 */
function lexCompoundShellSegments(source: string): LexedSegment[] | undefined {
  const segments: LexedSegment[] = [];
  let pipeStages: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  let pendingOp: ChainOp | undefined;

  const flushWord = () => {
    if (started) {
      words.push(word);
      word = "";
      started = false;
    }
  };

  const flushSegment = (nextOp?: ChainOp): boolean => {
    flushWord();
    if (words.length === 0) return false;
    pipeStages.push(words);
    segments.push({ words: pipeStages[0]!, pipeStages, op: pendingOp });
    words = [];
    pipeStages = [];
    pendingOp = nextOp;
    return true;
  };

  const readSimpleTarget = (startIdx: number): { value: string; nextIdx: number } | undefined => {
    let j = startIdx;
    while (j < source.length && (source[j] === " " || source[j] === "\t")) j++;
    if (j >= source.length) return;
    let val = "";
    let q = "";
    while (j < source.length) {
      const c = source[j]!;
      if (q) {
        if (c === q) { q = ""; j++; continue; }
        if (q === '"' && /[$`\\]/.test(c)) return;
        val += c;
        j++;
      } else if (c === "'" || c === '"') {
        q = c;
        j++;
      } else if (/[\s;|&<>()`$]/.test(c)) {
        break;
      } else {
        val += c;
        j++;
      }
    }
    if (q || !val) return;
    return { value: val, nextIdx: j - 1 };
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;

    if (quote) {
      if (ch === quote) { quote = ""; continue; }
      if (quote === '"' && /[$`\\]/.test(ch)) return;
      word += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }

    if (ch === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
      i += source[i + 1] === "\r" ? 2 : 1;
      continue;
    }

    if (ch === "{" && started && word.endsWith("^")) {
      const peel = source.slice(i).match(/^\{(?:blob|object)?\}(?=$|\s|;|&|\|)/);
      if (!peel) return;
      word += peel[0];
      i += peel[0].length - 1;
      continue;
    }

    if (/[(){}$`\\]/.test(ch)) return;
    if (ch === "#" && !started) return;

    if (ch === ">" || ch === "<") {
      let fd: string | undefined;
      if (started && (word === "1" || word === "2" || word === "0")) {
        fd = word;
        word = "";
        started = false;
      } else {
        flushWord();
      }
      if (source[i + 1] === "(" || (ch === "<" && source[i + 1] === "<")) return;
      if (ch === "<") {
        if (fd && fd !== "0") return;
        const target = readSimpleTarget(i + 1);
        if (!target || target.value !== "/dev/null") return;
        i = target.nextIdx;
        continue;
      }
      const opIdx = source[i + 1] === ">" ? i + 2 : i + 1;
      if (source[i + 1] === "|") return;
      if (fd === "2" && source[opIdx] === "&" && source[opIdx + 1] === "1") {
        i = opIdx + 1;
        continue;
      }
      if (fd === "1" && source[opIdx] === "&" && source[opIdx + 1] === "2") {
        i = opIdx + 1;
        continue;
      }
      if (fd === "2") {
        const target = readSimpleTarget(opIdx);
        if (!target || target.value !== "/dev/null") return;
        i = target.nextIdx;
        continue;
      }
      return;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      flushWord();
      if (words.length > 0 || pipeStages.length > 0) {
        if (words.length === 0) return;
        if (!flushSegment(";")) return;
      }
      continue;
    }

    if (ch === ";") {
      if (!flushSegment(";")) return;
      continue;
    }

    if (ch === "&") {
      if (source[i + 1] === "&") {
        if (!flushSegment("&&")) return;
        i++;
        continue;
      }
      return;
    }

    if (ch === "|") {
      flushWord();
      if (source[i + 1] === "|") {
        if (words.length === 0) return;
        pipeStages.push(words);
        segments.push({ words: pipeStages[0]!, pipeStages, op: pendingOp });
        words = [];
        pipeStages = [];
        pendingOp = "||";
        i++;
      } else {
        if (words.length === 0) return;
        pipeStages.push(words);
        words = [];
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }

    word += ch;
    started = true;
  }

  if (quote) return;
  flushWord();
  if (words.length === 0) {
    if (pipeStages.length > 0 || segments.length === 0 || pendingOp === "&&" || pendingOp === "||") return;
    return segments;
  }
  pipeStages.push(words);
  segments.push({ words: pipeStages[0]!, pipeStages, op: pendingOp });
  return segments;
}

function stripLeadingCommandWrappers(words: string[]): { executable: string; args: string[] } | undefined {
  const rest = [...words];
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? "")) rest.shift();
  if (rest[0] === "env") {
    rest.shift();
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? "")) rest.shift();
  }
  if (rest[0] === "command") rest.shift();
  let executable = (rest.shift() ?? "").split("/").pop()!;
  if (executable === "npx" || executable === "bunx") {
    if (rest[0] === "--yes" || rest[0] === "-y") rest.shift();
    executable = (rest.shift() ?? "").split("/").pop()!;
  } else if (["npm", "pnpm", "yarn", "bun"].includes(executable) && ["exec", "x"].includes(rest[0])) {
    rest.shift();
    if (rest[0] === "--") rest.shift();
    executable = (rest.shift() ?? "").split("/").pop()!;
  } else if (executable === "uv" && rest[0] === "run") {
    rest.shift();
    executable = (rest.shift() ?? "").split("/").pop()!;
  }
  if (/^python(?:3(?:\.\d+)?)?$/.test(executable) && rest[0] === "-m") {
    rest.shift();
    executable = (rest.shift() ?? "").split("/").pop()!;
  }
  return { executable, args: rest };
}

function stripGitGlobalFlags(words: string[]): string[] | undefined {
  const rest = [...words];
  while (rest[0]?.startsWith("-")) {
    const flag = rest.shift()!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(flag)) {
      if (rest.shift() === undefined) return;
    } else if (!/^(?:-C.+|-c.+=|--(?:git-dir|work-tree|namespace)=|--(?:no-pager|literal-pathspecs|no-optional-locks)$)/.test(flag)) {
      return;
    }
  }
  return rest;
}

function isGitShowBlobWords(words: string[]): boolean {
  const parsed = stripLeadingCommandWrappers(words);
  if (!parsed || parsed.executable !== "git") return false;
  const gitArgs = stripGitGlobalFlags(parsed.args);
  if (!gitArgs || gitArgs[0] !== "show") return false;
  for (let i = 1; i < gitArgs.length; i++) {
    const arg = gitArgs[i]!;
    if (arg === "--") break;
    if (GIT_SHOW_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (isGitShowBlobArg(arg)) return true;
  }
  return false;
}

/**
 * Returns true when a command is a `git show` targeting a blob selector
 * (`<rev>:<path>`, `:0:<path>`, `<ref>^{blob}`/`^{object}`/`^{}`). Such commands
 * must pass through byte-for-byte without ANSI/CR cleanup or dedup.
 */
export function isGitShowBlobCommand(source: string): boolean {
  const words = tokenizeSimpleShellCommand(source, true);
  if (!words) return false;
  return isGitShowBlobWords(words);
}

/**
 * Returns true if any segment in a compound/piped command is a `git show` blob command.
 */
export function containsGitShowBlobCommand(source: string): boolean {
  if (isGitShowBlobCommand(source)) return true;
  const segments = lexCompoundShellSegments(source);
  if (!segments) return false;
  return segments.some((seg) => seg.pipeStages.some((stage) => isGitShowBlobWords(stage)));
}

function isDisplayPipeStage(words: string[]): boolean {
  const parsed = stripLeadingCommandWrappers(words);
  if (!parsed) return false;
  const bin = parsed.executable.toLowerCase();
  if (!DISPLAY_PIPE_BINS.has(bin)) return false;
  if (bin === "cat") {
    return parsed.args.every((a) => a === "--" || a === "-u");
  }
  if (bin === "less" || bin === "more") {
    return parsed.args.every((a) => a.startsWith("-"));
  }
  // head / tail: allow line-count flags only (no file operands)
  for (let i = 0; i < parsed.args.length; i++) {
    const a = parsed.args[i]!;
    if (a === "-n" || a === "--lines" || a === "-c" || a === "--bytes") {
      if (i + 1 >= parsed.args.length) return false;
      i++;
      continue;
    }
    if (/^(?:-(?:n|c)\d+|-(?:n|c)\+\d+|--(?:lines|bytes)=.+|-\d+|\+\d+)$/.test(a)) {
      continue;
    }
    return false;
  }
  return true;
}

function isCdSegment(words: string[]): boolean {
  if (words[0] !== "cd") return false;
  let sawTarget = false;
  let endOpts = false;
  for (let i = 1; i < words.length; i++) {
    const a = words[i]!;
    if (!endOpts && a === "--") { endOpts = true; continue; }
    if (!endOpts && (a === "-L" || a === "-P" || a === "-e")) continue;
    if (!endOpts && a.startsWith("-")) return false;
    if (sawTarget) return false;
    sawTarget = true;
  }
  return true;
}

function isHarmlessSeparatorSegment(words: string[]): boolean {
  const bin = words[0]?.split("/").pop();
  return bin === "echo" || bin === "printf" || bin === "pwd" || bin === "true" || bin === ":";
}

function resolveCanonicalCommand(words: string[]): string | undefined {
  const parsed = stripLeadingCommandWrappers(words);
  if (!parsed) return;
  let { executable, args } = parsed;
  if (!SUPPORTED_EXECUTABLES.has(executable) || args.some((w) => /^(?:--help|-h|--version)$/.test(w))) return;

  if (executable === "pip3") executable = "pip";
  if (executable === "docker-compose") {
    executable = "docker";
    args = ["compose", ...args];
  }
  if (executable === "node") {
    let hasTestFlag = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") break;
      if (a === "--test") {
        hasTestFlag = true;
        break;
      }
      if (NODE_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (!a.startsWith("-")) break;
    }
    return hasTestFlag ? "node test" : undefined;
  }

  if (executable === "cargo" && args[0]?.startsWith("+") && args[0].length > 1) {
    // Rustup recognizes +toolchain only as the first argument to cargo.
    args.shift();
  }

  if (executable === "git") {
    const gitArgs = stripGitGlobalFlags(args);
    if (!gitArgs) return;
    args = gitArgs;
    // Machine-readable/alternate formats must not enter human-output parsers.
    if (args.some((w) => /^(?:--(?:word-diff|porcelain|format|pretty|name-only|name-status|numstat|raw|shortstat)|-z)(?:=|$)/.test(w))) return;
    if (args[0] !== "status" && args.some((w) => /^(?:-s|--short)(?:=|$)/.test(w))) return;
    if (args[0] === "show") {
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") break;
        if (GIT_SHOW_VALUE_FLAGS.has(arg)) {
          i++;
          continue;
        }
        if (isGitShowBlobArg(arg)) return;
      }
    }
    if (args[0] === "log") {
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") break;
        if (/^(?:-p|-u|--patch|--stat|--graph|--dirstat)(?:=|$)/.test(arg)) return;
      }
    }
  }

  if (executable === "ruff" && args[0] !== "check") return;
  if (["docker", "podman"].includes(executable) && args.some((w) => /^(?:--format|--quiet|-q)(?:=|$)/.test(w))) return;

  const subcommand = args.shift();
  if (
    (["npm", "pnpm", "yarn", "bun"].includes(executable) && subcommand === "run") ||
    (executable === "deno" && subcommand === "task")
  ) {
    while (args[0] === "--" || args[0] === "-s" || args[0] === "--silent") {
      args.shift();
    }
    const script = args[0] ?? "";
    if (script === "test" || script.startsWith("test:")) return `${executable} test`;
    if (script === "typecheck" || script.startsWith("typecheck:") || script === "type-check" || script === "check-types" || script === "tsc") {
      return "tsc";
    }
    if (script === "lint" || script.startsWith("lint:") || script === "eslint") return "eslint";
    if (script === "biome" || script === "oxlint") return script;
    if (script === "build" || script.startsWith("build:")) return `${executable} build`;
  }

  return [executable, /^[A-Za-z][A-Za-z0-9-]*$/.test(subcommand ?? "") ? subcommand : ""].filter(Boolean).join(" ");
}

function analyzeSingleSegment(seg: LexedSegment): { filterCommand?: string; hasDisplayPipe: boolean } | undefined {
  if (seg.pipeStages.length > 1) {
    const tailStages = seg.pipeStages.slice(1);
    if (!tailStages.every(isDisplayPipeStage)) return;
    const filterCommand = resolveCanonicalCommand(seg.words);
    if (!filterCommand) return;
    return { filterCommand, hasDisplayPipe: true };
  }
  const filterCommand = resolveCanonicalCommand(seg.words);
  if (!filterCommand) return;
  return { filterCommand, hasDisplayPipe: false };
}

/**
 * Analyze a shell command for single-command specialized parsing vs safe
 * line-level compound filtering vs byte-exact passthrough.
 */
export function analyzeShellCommand(source: string): CommandAnalysis {
  if (containsGitShowBlobCommand(source)) {
    return { mode: "passthrough" };
  }

  const segments = lexCompoundShellSegments(source);
  if (!segments || segments.length === 0) {
    return { mode: "passthrough" };
  }

  // Strip trailing `|| true`, `|| :`, `; true`, `; :`
  const active = [...segments];
  if (active.length >= 2) {
    const last = active[active.length - 1]!;
    if (
      (last.op === "||" || last.op === ";") &&
      last.pipeStages.length === 1 &&
      last.words.length === 1 &&
      (last.words[0] === "true" || last.words[0] === ":")
    ) {
      active.pop();
    }
  }

  // Strip leading `cd <dir> &&` / `cd <dir> ;`
  while (active.length >= 2 && active[1]!.op !== "||" && active[0]!.pipeStages.length === 1 && isCdSegment(active[0]!.words)) {
    active.shift();
  }

  if (active.length === 1) {
    const single = analyzeSingleSegment(active[0]!);
    if (!single?.filterCommand) return { mode: "passthrough" };
    return {
      mode: "single",
      filterCommand: single.filterCommand,
      hasDisplayPipe: single.hasDisplayPipe,
    };
  }

  const segmentCommands: string[] = [];
  let allSegmentsRecognized = true;
  for (const seg of active) {
    if (seg.pipeStages.length === 1 && (isCdSegment(seg.words) || isHarmlessSeparatorSegment(seg.words))) {
      continue;
    }
    const resolved = analyzeSingleSegment(seg);
    if (resolved?.filterCommand) {
      if (!segmentCommands.includes(resolved.filterCommand)) {
        segmentCommands.push(resolved.filterCommand);
      }
    } else {
      allSegmentsRecognized = false;
    }
  }

  if (segmentCommands.length === 0) {
    return { mode: "passthrough" };
  }

  return { mode: "compound", segmentCommands, allSegmentsRecognized };
}

/** Conservative dispatch only: never treat arguments or shell source as commands. */
export function getFilterCommand(source: string): string | undefined {
  const analysis = analyzeShellCommand(source);
  return analysis.mode === "single" ? analysis.filterCommand : undefined;
}
