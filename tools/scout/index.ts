export {
  registerScout,
  registerScoutCommands,
} from "./register.ts";
export {
  registerSearchInterceptor,
  type SearchInterceptorOptions,
} from "./interceptor.ts";
export {
  parseSearchCommand,
  type ParsedSearchCommand,
} from "./search-command.ts";
export { FileIndexer } from "./indexer.ts";
export { FrecencyTracker } from "./frecency.ts";
