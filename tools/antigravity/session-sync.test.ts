import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { LocalTurnSnapshot, ReplayedTurn } from "./session-sync.js";
import type { SessionNewResult, SessionUpdate } from "./types.js";

const { createJiti } = (await import("jiti" as string)) as {
  createJiti: (url: string) => { import: <T>(id: string) => Promise<T> };
};
const jiti = createJiti(import.meta.url);

const {
  clearExternalTurnStats,
  getExternalTurnStats,
  getTotalExternalTurnStats,
  markExternalUnmeasuredTurns,
  recordExternalTurn,
} = await jiti.import<typeof import("../../ux/usage/external-stats.js")>("../../ux/usage/external-stats.ts");

const {
  collectReplayedSession,
  diffReplayedTurns,
  extractLocalSessionTurns,
} = await jiti.import<typeof import("./session-sync.js")>("./session-sync.ts");

describe("antigravity session-sync", () => {
  it("reconstructs multi-turn replay including settled tool_call, thoughts, images, and metadata", () => {
    const result: SessionNewResult = {
      sessionId: "11111111-1111-1111-1111-111111111111",
      modes: { currentModeId: "plan" },
      configOptions: [
        { id: "model", currentValue: "gemini-4-hydrogen" },
        { id: "thought_level", currentValue: "high" },
      ],
      _meta: { antigravity: { tier: { id: "pro-tier", name: "Pro" } } },
    };

    const updates: SessionUpdate[] = [
      { sessionUpdate: "session_info_update", title: "Synced Title" },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello " } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "world" } },
      { sessionUpdate: "user_message_chunk", content: { type: "image" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi there!" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Read file" } },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        name: "read_file",
        title: "File a.txt",
        kind: "read",
        status: "completed",
        rawInput: { Path: "/tmp/a.txt" },
        rawOutput: "hello-file",
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        name: "run_command",
        title: "echo ok",
        kind: "execute",
        status: "pending",
        args: { CommandLine: "echo ok" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_2",
        status: "completed",
        rawOutput: { output: "ok", exit_code: 0 },
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      { sessionUpdate: "usage_update", used: 12345, size: 1_000_000 },
    ];

    const loaded = collectReplayedSession(result.sessionId!, result, updates);
    assert.equal(loaded.model, "gemini-4-hydrogen");
    assert.equal(loaded.effort, "high");
    assert.equal(loaded.mode, "plan");
    assert.equal(loaded.tier?.id, "pro-tier");
    assert.equal(loaded.title, "Synced Title");
    assert.deepEqual(loaded.context, { used: 12345, size: 1_000_000 });
    assert.equal(loaded.turns.length, 2);

    assert.equal(loaded.turns[0]!.prompt, "Hello world");
    assert.equal(loaded.turns[0]!.imageCount, 1);
    assert.equal(loaded.turns[0]!.thought, "Thinking...");
    assert.equal(loaded.turns[0]!.text, "Hi there!");

    assert.equal(loaded.turns[1]!.prompt, "Read file");
    assert.equal(loaded.turns[1]!.text, "Done.");
    assert.equal(loaded.turns[1]!.tools.length, 2);
    assert.equal(loaded.turns[1]!.tools[0]!.name, "read_file");
    assert.deepEqual(loaded.turns[1]!.tools[0]!.args, { Path: "/tmp/a.txt" });
    assert.equal(loaded.turns[1]!.tools[0]!.output, "hello-file");
    assert.equal(loaded.turns[1]!.tools[1]!.status, "completed");
    assert.equal(loaded.turns[1]!.tools[1]!.exitCode, 0);
    assert.equal(loaded.turns[1]!.tools[1]!.output, "ok");
  });

  it("extracts only local turns for the active session segment, skipping errors and compactions", () => {
    const sidA = "11111111-1111-1111-1111-111111111111";
    const sidB = "22222222-2222-2222-2222-222222222222";
    const branch = [
      { type: "custom", customType: "antigravity-session", data: { sessionId: sidA } },
      { type: "custom", customType: "antigravity-turn", data: { sessionId: sidA, prompt: "old", text: "old" } },
      { type: "custom", customType: "antigravity-session", data: { sessionId: sidB } },
      { type: "custom", customType: "antigravity-turn", data: { sessionId: sidB, prompt: "t1", text: "r1" } },
      { type: "custom", customType: "antigravity-turn", data: { sessionId: sidB, prompt: "err", text: "", error: "boom" } },
      { type: "custom", customType: "antigravity-turn", data: { sessionId: sidB, prompt: "/compact", text: "ok", compaction: {} } },
      { type: "custom", customType: "antigravity-turn", data: { sessionId: sidB, prompt: "t2", text: "r2" } },
    ] as unknown as SessionEntry[];

    assert.deepEqual(extractLocalSessionTurns(branch, sidB), [
      { prompt: "t1", text: "r1" },
      { prompt: "t2", text: "r2" },
    ]);
  });

  it("diffs empty, up-to-date, prefix-extended, tail-anchored, and diverged transcripts", () => {
    const turn = (prompt: string, text: string): ReplayedTurn => ({ prompt, text, tools: [] });
    const local = (prompt: string, text: string): LocalTurnSnapshot => ({ prompt, text });

    const cases: Array<{
      name: string;
      localTurns: LocalTurnSnapshot[];
      replayedTurns: ReplayedTurn[];
      expectedKind: "up-to-date" | "append" | "diverged";
      expectedMissingPrompts?: string[];
    }> = [
      {
        name: "empty local appends all",
        localTurns: [],
        replayedTurns: [turn("p1", "a1"), turn("p2", "a2")],
        expectedKind: "append",
        expectedMissingPrompts: ["p1", "p2"],
      },
      {
        name: "exact prefix match up-to-date",
        localTurns: [local("p1", "a1"), local("p2", "a2")],
        replayedTurns: [turn("p1", "a1"), turn("p2", "a2")],
        expectedKind: "up-to-date",
      },
      {
        name: "exact prefix match appends missing tail",
        localTurns: [local("p1", "a1"), local("p2", "a2")],
        replayedTurns: [turn("p1", "a1"), turn("p2", "a2"), turn("p3", "a3"), turn("p4", "a4")],
        expectedKind: "append",
        expectedMissingPrompts: ["p3", "p4"],
      },
      {
        name: "unique tail anchor recovers after compacted prefix",
        localTurns: [local("old", "old-a"), local("p2", "a2")],
        replayedTurns: [turn("compacted", "summary"), turn("p2", "a2"), turn("p3", "a3")],
        expectedKind: "append",
        expectedMissingPrompts: ["p3"],
      },
      {
        name: "ambiguous repeated tail reports diverged instead of duplicating",
        localTurns: [local("old", "old-a"), local("continue", "ok")],
        replayedTurns: [turn("continue", "ok"), turn("continue", "ok"), turn("p3", "a3")],
        expectedKind: "diverged",
      },
      {
        name: "diverged branch reports diverged",
        localTurns: [local("p1", "a1"), local("p2-local", "a2-local")],
        replayedTurns: [turn("p1", "a1"), turn("p2-other", "a2-other")],
        expectedKind: "diverged",
      },
    ];

    for (const tc of cases) {
      const diff = diffReplayedTurns(tc.localTurns, tc.replayedTurns);
      assert.equal(diff.kind, tc.expectedKind, tc.name);
      if (tc.expectedMissingPrompts) {
        assert.equal(diff.kind, "append");
        assert.deepEqual(
          diff.missing.map((t) => t.prompt),
          tc.expectedMissingPrompts,
          tc.name
        );
      }
    }
  });

  it("tracks unmeasured synced turns in external stats without fabricating counters", () => {
    const provider = "google-antigravity-sync-test";
    clearExternalTurnStats(provider);
    try {
      markExternalUnmeasuredTurns(provider);
      const onlyUnmeasured = getExternalTurnStats(provider);
      assert.equal(onlyUnmeasured?.turns, 0);
      assert.equal(onlyUnmeasured?.costUsd, 0);
      assert.equal(onlyUnmeasured?.hasUnmeasuredTurns, true);
      assert.equal(getTotalExternalTurnStats()?.hasUnmeasuredTurns, true);

      recordExternalTurn(provider, { inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
      const combined = getTotalExternalTurnStats();
      assert.equal(combined?.inputTokens, 100);
      assert.equal(combined?.outputTokens, 50);
      assert.equal(combined?.costUsd, 0.01);
      assert.equal(combined?.hasUnmeasuredTurns, true);
    } finally {
      clearExternalTurnStats(provider);
    }
  });
});
