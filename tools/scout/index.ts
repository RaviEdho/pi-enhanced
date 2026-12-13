export {
  registerScout,
  registerScoutCommands,
} from "./register.js";
export {
  registerSearchInterceptor,
  parseSearchCommand,
  type SearchInterceptorOptions,
  type ParsedSearchCommand,
} from "./interceptor.js";
export { FileIndexer } from "./indexer.js";
export { FrecencyTracker } from "./frecency.js";
