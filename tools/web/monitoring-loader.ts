import { createLazyLoader } from "../../lazy-load.ts";

export const monitoring = createLazyLoader(() => import("./monitoring.ts"));

export function supportsMonitoring(id: string): id is "brave" | "exa" | "parallel" {
  return id === "brave" || id === "exa" || id === "parallel";
}
