import { randomBytes } from "node:crypto";

interface CursorState {
  type: "find" | "grep";
  query: string;
  nextOffset: number;
  options: Record<string, any>;
  cwd: string;
  createdAt: number;
}

export class CursorStore {
  private static instance: CursorStore | null = null;
  private cursors = new Map<string, CursorState>();

  public static getInstance(): CursorStore {
    if (!CursorStore.instance) {
      CursorStore.instance = new CursorStore();
    }
    return CursorStore.instance;
  }

  public store(
    type: "find" | "grep",
    query: string,
    nextOffset: number,
    options: Record<string, any>,
    cwd = ""
  ): string {
    let id = `s_c${randomBytes(6).toString("hex")}`;
    while (this.cursors.has(id)) {
      id = `s_c${randomBytes(6).toString("hex")}`;
    }
    this.cursors.set(id, {
      type,
      query,
      nextOffset,
      options,
      cwd,
      createdAt: Date.now(),
    });

    // Keep size bounded to last 100 cursors
    if (this.cursors.size > 100) {
      const first = this.cursors.keys().next().value;
      if (first) this.cursors.delete(first);
    }

    return id;
  }

  public get(id: string): CursorState | undefined {
    return this.cursors.get(id);
  }
}
