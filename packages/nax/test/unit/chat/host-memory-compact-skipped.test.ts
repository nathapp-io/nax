/**
 * US-004 — the chat compact path reports an unreadable reply and skipped lines, and logs the
 * kept reply once.
 */
import { describe, expect, test } from "bun:test";
import { makeFakeMemoryHost, makeLogger, makeNaxConfig, withDepsRestore } from "@test/helpers";
import { _hostMemoryCompactDeps, createHostMemoryCompact, createMemoryCompactTool } from "@/chat/host-memory-compact";
import type { MemoryCompactOutcome, MemoryCompactPreview, MemoryHost } from "@/memory";

const never = async (): Promise<never> => {
  throw new Error("not read");
};

const MEMORY: MemoryHost = {
  ...makeFakeMemoryHost("only capabilities are read"),
  compactionCandidates: never,
  applyCompaction: never,
};

const LINE = "[memory] compaction did not apply: the model's reply held no RETIRE, MERGE or NONE line";

function applied(skipped: NonNullable<MemoryCompactPreview["skipped"]>): MemoryCompactOutcome {
  return {
    kind: "applied",
    preview: {
      plan: { retire: [], merge: [] },
      dropped: [],
      skipped,
      fillBefore: 0.85,
      notesBefore: 3,
      notesAfter: 2,
    },
    result: {
      id: "ID-1",
      retired: ["a", "b"],
      merged: [{ from: ["c", "d", "e"], into: "c" }],
      notesBefore: 5,
      notesAfter: 1,
    },
    fillAfter: 0.41,
  };
}

async function toolRun(outcome: MemoryCompactOutcome) {
  _hostMemoryCompactDeps.compactProjectMemory = async () => outcome;
  const logger = makeLogger();
  const warn = [] as unknown[][];
  const factory = createHostMemoryCompact({
    config: makeNaxConfig({ name: "p", memory: { indexBytes: 1000 } }),
    repoRoot: "/repo/x",
    memory: MEMORY,
    asks: { requestHostChoice: never },
    currentModel: () => "balanced",
    sessionId: () => "s",
    logger: {
      warn: (...args) => {
        warn.push(args);
        logger.warn(...args);
      },
    },
  });
  const tool = createMemoryCompactTool(async () => factory.compactMemory({ approval: "given" }));
  const result = await tool.run({}, { root: "/w", resolvedPaths: [], maxBytes: 300_000, maxFileBytes: 300_000 });
  return { content: result.content, warn };
}

describe("chat compact — unreadable reply and skipped lines", () => {
  withDepsRestore(_hostMemoryCompactDeps);

  test("AC-13: unparseable with a reply reports the excerpt", async () => {
    const r = await toolRun({ kind: "unparseable", reply: "I  cannot\nhelp" });
    expect(r.content).toBe(`${LINE} (reply began: I cannot help)`);
  });

  test("AC-14: unparseable without a reply reports no parenthesis", async () => {
    const r = await toolRun({ kind: "unparseable" });
    expect(r.content).toBe(LINE);
  });

  test("AC-15: the kept reply is logged once", async () => {
    const r = await toolRun({ kind: "unparseable", reply: "I cannot help" });
    expect(r.warn).toEqual([["chat", "memory compaction reply was unreadable", { reply: "I cannot help" }]]);
  });

  test("AC-16: no reply means no warning", async () => {
    const r = await toolRun({ kind: "unparseable" });
    expect(r.warn).toEqual([]);
  });

  test("AC-17: skipped lines sit after the fill and before the undo, which ends the line", async () => {
    const r = await toolRun(
      applied([
        { line: 1, text: "a", reason: "r" },
        { line: 2, text: "b", reason: "r" },
      ]),
    );
    expect(r.content).toBe(
      "Compacted memory: retired 2, merged 3 into 1 (85% -> 41%). Skipped 2 unreadable line(s). Undo: nax memory undo ID-1",
    );
  });
});
