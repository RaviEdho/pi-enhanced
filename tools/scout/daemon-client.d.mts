export interface ScoutDaemonExecRequest {
  type: "exec";
  command: string;
  cwd: string;
}

export interface ScoutDaemonWarmRequest {
  type: "warm";
  cwd: string;
}

export interface ScoutDaemonPingRequest {
  type: "ping";
}

export interface ScoutDaemonShutdownRequest {
  type: "shutdown";
}

export type ScoutDaemonRequest =
  | ScoutDaemonExecRequest
  | ScoutDaemonWarmRequest
  | ScoutDaemonPingRequest
  | ScoutDaemonShutdownRequest;

export interface ScoutDaemonResponse {
  ok: boolean;
  output?: string;
  exitCode?: number;
  fallback?: boolean;
  pid?: number;
}

export function resolveScoutSocketPath(): string;
export function resolveScoutDaemonEntry(): string;
export function spawnScoutDaemon(options?: { cwd?: string; daemonEntry?: string }): void;
export function queryScoutDaemon(
  request: ScoutDaemonRequest,
  options?: { socketPath?: string; timeoutMs?: number }
): Promise<ScoutDaemonResponse | null>;
