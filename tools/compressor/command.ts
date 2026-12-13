const GIT_SHOW_VALUE_FLAGS = new Set([
  "-U", "--unified", "-S", "-G", "-L", "--format", "--pretty", "--abbrev",
  "--diff-filter", "--find-renames", "--find-copies", "--output", "--encoding",
  "--notes", "--date", "-X", "--strategy-option",
]);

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
    executable = rest.shift() ?? "";
  } else if (["npm", "pnpm", "yarn", "bun"].includes(executable) && ["exec", "x"].includes(rest[0])) {
    rest.shift();
    if (rest[0] === "--") rest.shift();
    executable = rest.shift() ?? "";
  } else if (executable === "uv" && rest[0] === "run") {
    rest.shift();
    executable = rest.shift() ?? "";
  }
  if (/^python(?:3(?:\.\d+)?)?$/.test(executable) && rest[0] === "-m") {
    rest.shift();
    executable = rest.shift() ?? "";
  }
  return { executable, args: rest };
}

function stripGitGlobalFlags(words: string[]): string[] | undefined {
  const rest = [...words];
  while (rest[0]?.startsWith("-")) {
    const flag = rest.shift()!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(flag)) {
      if (rest.shift() === undefined) return;
    } else if (!/^(?:-C.+|-c.+=|--(?:git-dir|work-tree|namespace)=|--(?:no-pager|literal-pathspecs)$)/.test(flag)) {
      return;
    }
  }
  return rest;
}

/**
 * Returns true when a command is a `git show` targeting a blob selector
 * (`<rev>:<path>`, `:0:<path>`, `<ref>^{blob}`/`^{object}`/`^{}`). Such commands
 * must pass through byte-for-byte without ANSI/CR cleanup or dedup.
 */
export function isGitShowBlobCommand(source: string): boolean {
  const words = tokenizeSimpleShellCommand(source, true);
  if (!words) return false;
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

/** Conservative dispatch only: never treat arguments or shell source as commands. */
export function getFilterCommand(source: string): string | undefined {
  const tokenized = tokenizeSimpleShellCommand(source);
  if (!tokenized) return;
  const parsed = stripLeadingCommandWrappers(tokenized);
  if (!parsed) return;
  let { executable, args: words } = parsed;
  // The canonical command contains only safe tokens. Quoted prose cannot inject
  // parser keywords, and unknown wrappers/subcommands simply pass through.
  const supported = new Set([
    "git", "cargo", "go", "vitest", "jest", "pytest", "npm", "pnpm", "yarn", "bun", "deno",
    "rake", "rspec", "tsc", "eslint", "biome", "ruff", "oxlint", "rubocop", "golangci-lint",
    "markdownlint", "yamllint", "hadolint", "sqlfluff", "pip", "pip3", "poetry", "uv", "brew",
    "terraform", "tofu", "pre-commit", "df", "curl", "wget", "ls", "tree", "find", "docker", "podman",
  ]);
  if (!supported.has(executable) || words.some((w) => /^(?:--help|-h|--version)$/.test(w))) return;
  if (executable === "pip3") executable = "pip";
  if (executable === "cargo" && words[0]?.startsWith("+") && words[0].length > 1) {
    // Rustup recognizes +toolchain only as the first argument to cargo.
    words.shift();
  }
  if (executable === "git") {
    const gitArgs = stripGitGlobalFlags(words);
    if (!gitArgs) return;
    words = gitArgs;
    // Machine-readable/alternate formats must not enter human-output parsers.
    if (words.some((w) => /^(?:--(?:word-diff|porcelain|format|pretty|name-only|name-status|numstat|raw|shortstat)|-z|-s|--short)(?:=|$)/.test(w))) return;
    if (words[0] === "show") {
      for (let i = 1; i < words.length; i++) {
        const arg = words[i]!;
        if (arg === "--") break;
        if (GIT_SHOW_VALUE_FLAGS.has(arg)) {
          i++;
          continue;
        }
        if (isGitShowBlobArg(arg)) return;
      }
    }
    if (words[0] === "log") {
      for (let i = 1; i < words.length; i++) {
        const arg = words[i]!;
        if (arg === "--") break;
        if (/^(?:-p|-u|--patch|--stat|--graph|--dirstat)(?:=|$)/.test(arg)) return;
      }
    }
  }
  if (executable === "ruff" && words[0] !== "check") return;
  if (["docker", "podman"].includes(executable) && words.some((w) => /^(?:--format|--quiet|-q)(?:=|$)/.test(w))) return;
  // Only the executable and subcommand are eligible to match dispatch regexes.
  // Remaining arguments are opaque, preventing e.g. `npm run jest-helper` or
  // `git log --grep='git status'` from selecting a different parser.
  const subcommand = words.shift();
  if (
    (["npm", "pnpm", "yarn", "bun"].includes(executable) && subcommand === "run" && words[0] === "test") ||
    (executable === "deno" && subcommand === "task" && words[0] === "test")
  ) {
    return `${executable} test`;
  }
  return [executable, /^[A-Za-z][A-Za-z0-9-]*$/.test(subcommand ?? "") ? subcommand : ""].filter(Boolean).join(" ");
}
