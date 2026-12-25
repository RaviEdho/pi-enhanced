export { registerContextCommand } from "./register.ts";
export { analyzeContext } from "./analyzer.ts";
export { handleContextCommand } from "./command.ts";
export { ContextViewerComponent } from "./component.ts";
export {
  buildContextLines,
  formatContextSummary,
  planCells,
  formatTokensCompact,
  percentString,
  GRID_COLS,
  GRID_ROWS,
  GRID_CELLS,
  GRID_GUTTER,
  CELL_FILLED,
  CELL_FILLED_MESSAGES,
  CELL_FREE,
  CELL_BUFFER,
} from "./format.ts";
export type {
  CategoryBreakdown,
  CompactionInfo,
  ContextAnalysis,
  ContextCategory,
  ContextItem,
  LastTurnMetrics,
  GridCategory,
  CellSpec,
} from "./types.ts";
