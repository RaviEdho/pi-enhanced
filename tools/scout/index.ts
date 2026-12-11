export {
  registerScout,
  registerScoutTools,
  registerScoutCommands,
  isScoutActive,
  isScoutToolActive,
  SCOUT_TOOL_SESSION_ENTRY,
  type ScoutSessionState,
} from "./register.js";
export {
  registerSearchInterceptor,
  parseSearchCommand,
  type SearchInterceptorOptions,
  type ParsedSearchCommand,
} from "./interceptor.js";
export { FileIndexer } from "./indexer.js";
export { FrecencyTracker } from "./frecency.js";
export {
  createFindToolDefinition,
  createGrepToolDefinition,
  createMultiGrepToolDefinition,
} from "./tools.js";
