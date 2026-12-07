import os from "node:os";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  MAX_DIRECTORY_DEPTH,
  disposeScoutIndex,
  executeFind,
  executeGrep,
  findPatterns,
  loadFileIndexer,
  shouldDelegateToExternal,
} from "./engine.js";
import { isScoutActive } from "./register.js";

export {
  disposeScoutIndex,
  executeFind,
  executeGrep,
  loadFileIndexer,
  shouldDelegateToExternal,
};

export const findToolSchema = Type.Object({
  pattern: Type.Optional(Type.String({ description: "One fuzzy path query; use patterns for alternatives. Supports !exclude, *.ext, and file-only git:modified." })),
  patterns: Type.Optional(Type.Array(Type.String(), {
    description: "Fuzzy path queries matched with OR logic in one pass. Each query can have its own constraints; a path is returned once.",
  })),
  path: Type.Optional(Type.String({ description: "Directory or subpath to search (supports ~)" })),
  type: Type.Optional(Type.Union([Type.Literal("file"), Type.Literal("directory")], {
    description: "Return files (default) or directories. Omit pattern(s) to list entries of the chosen type.",
  })),
  depth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_DIRECTORY_DEPTH, description: "Directory mode only: max depth below path (default: 1, direct children only)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of results to return (default: 30)" })),
  cursor: Type.Optional(Type.String({ description: "Pagination cursor for fetching the next page of the same search" })),
});

export const grepToolSchema = Type.Object({
  pattern: Type.Optional(
    Type.String({ description: "Search pattern (literal text or regex). For multiple terms, you can also use 'patterns'." })
  ),
  patterns: Type.Optional(
    Type.Array(Type.String({ description: "Search pattern (literal text)" }), {
      description: "Array of patterns to search simultaneously with OR logic in one single pass",
    })
  ),
  path: Type.Optional(Type.String({ description: "Directory or file path constraint (e.g. 'src/', '!test/')" })),
  glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: smart case)" })),
  literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" })),
  context: Type.Optional(Type.Number({ description: "Number of context lines before and after match (default: 0)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 35)" })),
  cursor: Type.Optional(Type.String({ description: "Pagination cursor for fetching the next page" })),
});

export const multiGrepToolSchema = Type.Object({
  patterns: Type.Array(Type.String({ description: "Search pattern (literal text)" }), {
    description: "Array of patterns to search simultaneously with OR logic",
  }),
  path: Type.Optional(Type.String({ description: "Directory or path constraint" })),
  glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
  context: Type.Optional(Type.Number({ description: "Number of context lines (default: 0)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of matches (default: 40)" })),
});

function shortenPath(p: string): string {
  const home = os.homedir();
  if (p.startsWith(home)) {
    return `~${p.slice(home.length)}`;
  }
  return p;
}

export function createFindToolDefinition(name = "find"): ToolDefinition<typeof findToolSchema> {
  return {
    name,
    label: name,
    description:
      "Fuzzy path finder for files or directories. File results prioritize recently used and changed files. Use patterns for OR matching or type: 'directory' to find project folders without scanning files.",
    parameters: findToolSchema,
    promptGuidelines: [
      `Use ${name} instead of shell searches. Use type: 'directory' (default depth 1) to list folders, and patterns: [...] to match any of several fuzzy path queries. File searches support constraints like 'git:modified', '*.ts', '!test/'.`,
    ],
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isScoutActive()) {
        return {
          content: [{ type: "text", text: "Scout search tools are currently disabled for this session ('scout.enabled': false). Please use shell commands (find/grep/ls) instead." }],
          details: undefined,
          isError: true,
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const res = await executeFind(params, cwd);
      return {
        content: [{ type: "text", text: res.output }],
        details: res.details,
      };
    },
    renderCall(args, theme, context) {
      const patternText = args ? findPatterns(args).join(" | ") || "*" : "*";
      const rawPath = args?.path?.trim();

      let text = theme.fg("toolTitle", theme.bold(name)) + " " + theme.fg("accent", patternText);
      if (rawPath) {
        text += theme.fg("toolOutput", ` in ${shortenPath(rawPath)}`);
      }
      if (args?.type === "directory") {
        text += theme.fg("toolOutput", ` (directories, depth ${args.depth ?? 1})`);
      }
      if (args?.limit !== undefined) {
        text += theme.fg("toolOutput", ` (limit ${args.limit})`);
      }
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
  };
}

export function createGrepToolDefinition(name = "grep"): ToolDefinition<typeof grepToolSchema> {
  return {
    name,
    label: name,
    description:
      "Fast in-memory content search (replaces rg, ripgrep, ag, grep). Supports single pattern or multiple patterns with OR logic ('patterns: [...]'). Definition-first prioritization, smart case, and typo fallback. Compresses matching lines to save LLM tokens. Surfaces definitions before usages.",
    parameters: grepToolSchema,
    promptGuidelines: [
      `Use ${name} to search code contents instead of running bash (rg, ripgrep, grep, ag). Accepts single 'pattern' or multiple 'patterns' (searched simultaneously with OR logic in one single pass). Returns compressed, definition-first results to minimize context size. Tolerates typos and automatically matches case.`,
    ],
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isScoutActive()) {
        return {
          content: [{ type: "text", text: "Scout search tools are currently disabled for this session ('scout.enabled': false). Please use shell commands (find/grep/ls) instead." }],
          details: undefined,
          isError: true,
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const res = await executeGrep(params, cwd);
      return {
        content: [{ type: "text", text: res.output }],
        details: res.details,
      };
    },
    renderCall(args, theme, context) {
      const patterns = Array.isArray(args?.patterns) ? args.patterns.filter(Boolean) : [];
      const pattern = args?.pattern?.trim();
      let patternSummary = "";
      if (patterns.length > 0) {
        if (pattern && !patterns.includes(pattern)) {
          patterns.unshift(pattern);
        }
        patternSummary =
          patterns.slice(0, 3).map((p: string) => `/${p}/`).join(" | ") +
          (patterns.length > 3 ? ` (+${patterns.length - 3} more)` : "");
      } else if (pattern) {
        patternSummary = `/${pattern}/`;
      } else {
        patternSummary = `//`;
      }

      const rawPath = args?.path?.trim();
      let text = theme.fg("toolTitle", theme.bold(name)) + " " + theme.fg("accent", patternSummary);
      if (rawPath) {
        text += theme.fg("toolOutput", ` in ${shortenPath(rawPath)}`);
      }
      if (args?.glob) {
        text += theme.fg("toolOutput", ` (${args.glob})`);
      }
      if (args?.limit !== undefined) {
        text += theme.fg("toolOutput", ` limit ${args.limit}`);
      }
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
  };
}

export function createMultiGrepToolDefinition(name = "multi_grep"): ToolDefinition<typeof multiGrepToolSchema> {
  return {
    name,
    label: name,
    description:
      "Search multiple patterns simultaneously with OR logic in one single pass (delegates to grep).",
    parameters: multiGrepToolSchema,
    promptGuidelines: [
      `Use ${name} when searching for multiple keywords or identifiers simultaneously.`,
    ],
    renderCall(args, theme, context) {
      const patterns = Array.isArray(args?.patterns) ? args.patterns : [];
      const summary =
        patterns.slice(0, 3).map((p: string) => `/${p}/`).join(" | ") +
        (patterns.length > 3 ? ` (+${patterns.length - 3} more)` : "");
      const rawPath = args?.path?.trim();
      let text = theme.fg("toolTitle", theme.bold(name)) + " " + theme.fg("accent", summary || `//`);
      if (rawPath) {
        text += theme.fg("toolOutput", ` in ${shortenPath(rawPath)}`);
      }
      if (args?.glob) {
        text += theme.fg("toolOutput", ` (${args.glob})`);
      }
      if (args?.limit !== undefined) {
        text += theme.fg("toolOutput", ` limit ${args.limit}`);
      }
      const textComponent =
        (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
      textComponent.setText(text);
      return textComponent;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isScoutActive()) {
        return {
          content: [{ type: "text", text: "Scout search tools are currently disabled for this session ('scout.enabled': false). Please use shell commands (find/grep/ls) instead." }],
          details: undefined,
          isError: true,
        };
      }
      const cwd = ctx?.cwd || process.cwd();
      const res = await executeGrep(params, cwd);
      return {
        content: [{ type: "text", text: res.output }],
        details: res.details,
      };
    },
  };
}
