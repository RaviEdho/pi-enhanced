export function createControlIpc(options: {
  controlPath: string;
  scheduledJobs: {
    listAll(): unknown[];
    cancelById(id: string): { id: string; running: boolean };
  };
  logger?: (message: string) => void;
}): Promise<{ port: number; close(): void }>;
