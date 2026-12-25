import type { SubagentResult, SubagentRunOptions } from "./types.ts";

// Background and synchronous callers must await the same fully initialized runner.
let runnerModulePromise: Promise<typeof import("./runner.ts")> | undefined;

/** Keep isolated-session setup out of the parent session's startup graph. */
export async function runSubagent(options: SubagentRunOptions): Promise<SubagentResult> {
  const { runSubagent: run } = await (runnerModulePromise ??= import("./runner.ts").catch((error) => {
    runnerModulePromise = undefined;
    throw error;
  }));
  return run(options);
}
