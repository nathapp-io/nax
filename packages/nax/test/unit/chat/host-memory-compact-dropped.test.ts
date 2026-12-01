/**
 * US-005 — the chat compact path reports truncation and dropped merges. `compactProjectMemory`
 * is stubbed with each outcome; the factory's `compactMemory` (the function the tool calls) is
 * driven with an already-given approval, so no card is involved.
 */
import { describe, expect, test } from "bun:test";
import { makeFakeMemoryHost, makeLogger, makeNaxConfig, withDepsRestore } from "@test/helpers";
import { _hostMemoryCompactDeps, createHostMemoryCompact } from "@/chat/host-memory-compact";
import type { MemoryCompactDroppedMerge, MemoryCompactOutcome, MemoryCompactPreview, MemoryHost } from "@/memory";

const never = async (): Promise<never> => {
  throw new Error("not read");
};

const MEMORY: MemoryHost = {
  ...makeFakeMemoryHost("only capabilities are read"),
  compactionCandidates: never,
  applyCompaction: never,
};

function previewWith(dropped: readonly MemoryCompactDroppedMerge[]): MemoryCompactPreview {
  return {
    plan: { retire: [], merge: [] },
    dropped,
    fillBefore: 0.85,
    notesBefore: 3,
    notesAfter: 2,
  };
}

function applied(dropped: readonly MemoryCompactDroppedMerge[]): MemoryCompactOutcome {
  return {
    kind: "applied",
    preview: previewWith(dropped),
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

async function lineFor(outcome: MemoryCompactOutcome): Promise<string> {
  _hostMemoryCompactDeps.compactProjectMemory = async () => outcome;
  const factory = createHostMemoryCompact({
    config: makeNaxConfig({ name: "p", memory: { indexBytes: 1000 } }),
    repoRoot: "/repo/x",
    memory: MEMORY,
    asks: { requestHostChoice: never },
    currentModel: () => "balanced",
    sessionId: () => "s",
    logger: makeLogger(),
  });
  return (await factory.compactMemory({ approval: "given" })).line;
}

describe("chat compact — truncation and dropped merges", () => {
  withDepsRestore(_hostMemoryCompactDeps);

  test("AC-8: truncated reports the output limit", async () => {
    expect(await lineFor({ kind: "truncated" })).toBe(
      "[memory] compaction did not apply: the model's reply stopped at its output limit",
    );
  });

  test("AC-9: merges-failed lists every dropped merge", async () => {
    const line = await lineFor({
      kind: "merges-failed",
      dropped: [
        { from: ["b", "c"], into: "bc", reason: "failed: boom" },
        { from: ["d", "e"], into: "de", reason: "the reply was not a note body" },
      ],
    });
    expect(line).toBe(
      "[memory] compaction did not apply: no merge could be written (bc: failed: boom; de: the reply was not a note body)",
    );
  });

  test("AC-10: applied with a dropped merge keeps one line, skipped before the undo", async () => {
    const line = await lineFor(applied([{ from: ["b", "c"], into: "bc", reason: "failed: a\nb" }]));
    expect(line).toBe(
      "Compacted memory: retired 2, merged 3 into 1 (85% -> 41%). Skipped 1 merge(s): bc (failed: a b). Undo: nax memory undo ID-1",
    );
    expect(line).not.toContain("\n");
  });

  test("applied with nothing dropped has no Skipped text", async () => {
    expect(await lineFor(applied([]))).toBe(
      "Compacted memory: retired 2, merged 3 into 1 (85% -> 41%). Undo: nax memory undo ID-1",
    );
  });
});
