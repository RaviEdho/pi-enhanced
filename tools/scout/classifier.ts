/**
 * Fast definition and import classifier for source code lines.
 * Helps prioritize actual code definitions over import boilerplate and usages.
 */

const JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const RUST_EXTENSIONS = new Set([".rs"]);
const GO_EXTENSIONS = new Set([".go"]);

function detectLanguage(filePath?: string): "js" | "rs" | "go" | undefined {
  if (!filePath) return undefined;
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return undefined;
  const ext = filePath.slice(dot).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "js";
  if (RUST_EXTENSIONS.has(ext)) return "rs";
  if (GO_EXTENSIONS.has(ext)) return "go";
  return undefined;
}

const JS_VAR_DECL = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)/;

function skipBalancedGroup(text: string, start: number, open: string, close: string): number | undefined {
  if (text[start] !== open) return undefined;
  let depth = 0;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote !== "`") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return undefined;
}

function readIdentifier(text: string, start: number): { word: string; end: number } | undefined {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  if (i >= text.length || !/[A-Za-z_$]/.test(text[i]!)) return undefined;
  let end = i + 1;
  while (end < text.length && /[A-Za-z0-9_$]/.test(text[end]!)) end++;
  return { word: text.slice(i, end), end };
}

/**
 * Matches JS/TS `const`/`let`/`var` initializers that define a callable or class
 * (`= function`, `= class`, `= async function`, `= x =>`, `= (...) =>`, and
 * multi-line arrow parameter lists like `= async (` or `= <T>(`), while rejecting
 * plain value/call expressions (`= compute(`, `= async(arg) + 1`, `= (a, b) + 1`).
 */
function isJsCallableInitializer(rest: string): boolean {
  let pos = 0;
  const skipWs = () => {
    while (pos < rest.length && /\s/.test(rest[pos]!)) pos++;
  };

  skipWs();
  if (rest[pos] === ":") {
    // Skip TypeScript type annotation until top-level `=` (not `=>`) or `;`.
    pos++;
    while (pos < rest.length && rest[pos] !== ";") {
      const ch = rest[pos]!;
      if (ch === "=") {
        if (rest[pos + 1] === ">") {
          pos += 2;
          continue;
        }
        break;
      }
      if (ch === "(" || ch === "<" || ch === "{" || ch === "[") {
        const close = ch === "(" ? ")" : ch === "<" ? ">" : ch === "{" ? "}" : "]";
        const next = skipBalancedGroup(rest, pos, ch, close);
        if (next === undefined) return false;
        pos = next;
      } else {
        pos++;
      }
    }
  }

  skipWs();
  if (rest[pos] !== "=" || rest[pos + 1] === "=") return false;
  pos++;
  skipWs();

  const ident = readIdentifier(rest, pos);
  if (ident) {
    pos = ident.end;
    if (ident.word === "function" || ident.word === "class") {
      return true;
    }
    if (ident.word === "async") {
      skipWs();
      const nextIdent = readIdentifier(rest, pos);
      if (nextIdent) {
        if (nextIdent.word === "function") return true;
        pos = nextIdent.end;
        skipWs();
        return rest.startsWith("=>", pos);
      }
      // Fall through to generic/parameter arrow check (`= async (` or `= async <T>(...) =>`).
    } else {
      skipWs();
      return rest.startsWith("=>", pos);
    }
  }

  skipWs();
  if (rest[pos] === "<") {
    const next = skipBalancedGroup(rest, pos, "<", ">");
    if (next === undefined) return false;
    pos = next;
    skipWs();
  }

  if (rest[pos] === "(") {
    const open = pos;
    const next = skipBalancedGroup(rest, pos, "(", ")");
    if (next === undefined) {
      // Multi-line arrow parameters: `= async (`, `= (`, `= <T>(`.
      return rest.slice(open + 1).trim().length === 0;
    }
    pos = next;
  } else {
    const param = readIdentifier(rest, pos);
    if (!param) return false;
    pos = param.end;
  }

  skipWs();
  if (rest[pos] === ":") {
    const arrow = rest.indexOf("=>", pos + 1);
    if (arrow === -1) return false;
    pos = arrow;
  }

  return rest.startsWith("=>", pos);
}

// Patterns indicating a definition
const DEF_PATTERNS = [
  // TypeScript / JavaScript
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/,
  /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^export\s+\*\s+as\s+([A-Za-z0-9_$]+)/,
  /^(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z0-9_$]+)/,
  /^(?:export\s+)?interface\s+([A-Za-z0-9_$]+)/,
  /^(?:export\s+)?type\s+([A-Za-z0-9_$]+)\s*=/,
  /^(?:export\s+)?enum\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:(?:public|private|protected|static|readonly|async)\s+)*(?:(?:get|set)\s+)?([A-Za-z0-9_$]+)\s*\([^)]*\)\s*[:{]/,

  // Python
  /^(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  /^class\s+([A-Za-z0-9_]+)(?:\s*\([^)]*\))?\s*:/,

  // Rust
  /^(?:pub(?:\([^)]+\))?\s+)?(?:(?:async|unsafe|const|default|extern(?:\s+"[^"]*")?)\s+)*fn\s+(r#[A-Za-z0-9_]+|[A-Za-z0-9_]+)/,
  /^(?:pub(?:\([^)]+\))?\s+)?(?:(?:unsafe|auto|const)\s+)*(?:struct|enum|trait|union|mod|type)\s+(r#[A-Za-z0-9_]+|[A-Za-z0-9_]+)/,
  /^(?:pub(?:\([^)]+\))?\s+const|(?:pub(?:\([^)]+\))?\s+)?static(?:\s+mut)?)\s+([A-Za-z0-9_]+)\s*:/,
  /^macro_rules!\s+([A-Za-z0-9_]+)/,

  // Go
  /^func\s+(?:\([^)]+\)\s+)?([A-Za-z0-9_]+)\s*\(/,
  /^type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)/,

  // C / C++ / Java / C#
  /^(?:public|private|protected|internal)?\s*(?:static\s+)?(?:class|struct|interface|enum)\s+([A-Za-z0-9_]+)/,
  /^#define\s+([A-Za-z0-9_]+)/,
];

const RUST_CONST_DEF = /^const\s+([A-Za-z0-9_]+)\s*:/;
const GO_VAR_DEF = /^(?:const|var)\s+([A-Za-z0-9_]+)\s*=/;

const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "catch",
  "switch",
  "with",
  "return",
  "throw",
  "else",
  "finally",
]);

// Patterns indicating imports or inclusions
const IMPORT_PATTERNS = [
  /^(?:import|from)\s+/,
  /^#include\s+/,
  /^use\s+/,
  /^\s*require\s*\(/,
  /^(?:const|let|var)\s+.*=\s*require\s*\(/,
];

export interface LineClassification {
  isDefinition: boolean;
  isImport: boolean;
  definedSymbol?: string;
  symbolStart?: number;
  symbolEnd?: number;
}

export interface ClassificationMatch {
  start: number;
  end: number;
  /** Fuzzy matches must lie entirely inside the declared symbol. */
  ranges?: Array<[number, number]>;
}

function buildDefinitionResult(
  symbol: string,
  matchPrefix: string,
  baseOffset: number,
  matched?: ClassificationMatch,
): LineClassification {
  const start = baseOffset + matchPrefix.lastIndexOf(symbol);
  const end = start + symbol.length;
  const isDefinition = !matched || (matched.ranges
    ? matched.ranges.length > 0 && matched.ranges.every(([a, b]) => a >= start && b <= end && b > a)
    : matched.end > matched.start && matched.start < end && matched.end > start);
  return { isDefinition, isImport: false, definedSymbol: symbol, symbolStart: start, symbolEnd: end };
}

export function classifyLine(line: string, matched?: ClassificationMatch, filePath?: string): LineClassification {
  const leading = line.length - line.trimStart().length;
  const attributes = line.trimStart().match(/^(?:#\[[^\]]*\]\s*)+/)?.[0].length ?? 0;
  const trimmed = line.trimStart().slice(attributes).trimEnd();
  const baseOffset = leading + attributes;
  if (
    !trimmed ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    (trimmed.startsWith("#") && !trimmed.startsWith("#include") && !trimmed.startsWith("#define"))
  ) {
    return { isDefinition: false, isImport: false };
  }

  // Check imports first
  for (const pat of IMPORT_PATTERNS) {
    if (pat.test(trimmed)) {
      return { isDefinition: false, isImport: true };
    }
  }

  const language = detectLanguage(filePath);

  if (language === "rs") {
    const rustConst = trimmed.match(RUST_CONST_DEF);
    if (rustConst?.[1]) {
      return buildDefinitionResult(rustConst[1], rustConst[0], baseOffset, matched);
    }
  } else if (language === "go") {
    const goVar = trimmed.match(GO_VAR_DEF);
    if (goVar?.[1]) {
      return buildDefinitionResult(goVar[1], goVar[0], baseOffset, matched);
    }
  } else {
    const jsVar = trimmed.match(JS_VAR_DECL);
    if (jsVar?.[1]) {
      if (isJsCallableInitializer(trimmed.slice(jsVar[0].length))) {
        return buildDefinitionResult(jsVar[1], jsVar[0], baseOffset, matched);
      }
      return { isDefinition: false, isImport: false };
    }
  }

  // Check definitions
  for (const pat of DEF_PATTERNS) {
    const match = trimmed.match(pat);
    if (match) {
      const symbol = match[1];
      if (symbol && CONTROL_KEYWORDS.has(symbol)) {
        continue;
      }
      return buildDefinitionResult(symbol, match[0], baseOffset, matched);
    }
  }

  return { isDefinition: false, isImport: false };
}
