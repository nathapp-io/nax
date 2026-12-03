/**
 * US-011 (memory-compaction) — the compaction operation and its structural plan parser.
 *
 * The parser is deliberately structural: it answers "is this reply the shape a plan has?" and
 * nothing else. Whether a named slug is a candidate, whether a merge's sources share one type
 * and whether a target slug is free needs the mirror, and that is `validateMemoryCompactionPlan`
 * (US-002). Every malformed reply comes back as `null`, never as a throw, because the caller
 * (`compactProjectMemory`, US-014) turns `null` into the `unparseable` outcome.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { MemoryNote } from "@nathapp/nax-agent";
import { makeNaxConfig, makeTestRuntime, opSelector } from "@test/helpers";
import { memoryCompactConfigSelector } from "@/config";
import type { MemoryCompactInput, MemoryCompactSelection } from "@/operations";
import { memoryCompactOp } from "@/operations";
import { buildMemoryCompactPrompt } from "@/prompts";
import type { NaxRuntime } from "@/runtime";

const runtimes: NaxRuntime[] = [];
afterEach(async () => {
  await Promise.allSettled(runtimes.map((runtime) => runtime.close()));
  runtimes.length = 0;
});

function buildCtx() {
  const runtime = makeTestRuntime();
  runtimes.push(runtime);
  const packageView = runtime.packages.repo();
  return { packageView, config: packageView.select(memoryCompactConfigSelector) };
}

const note: MemoryNote = {
  id: "note-1",
  slug: "a-note",
  type: "project",
  scope: "project",
  description: "a fact",
  source: "nax-chat",
  updatedAt: "2026-01-01T00:00:00Z",
  status: "active",
  body: "the body",
};

const input: MemoryCompactInput = {
  notes: [
    note,
    { ...note, id: "note-b", slug: "b" },
    { ...note, id: "note-c", slug: "c" },
    { ...note, id: "note-old", slug: "old-note" },
  ],
  features: [{ name: "memory-compaction", passed: 11, total: 21 }],
  branches: ["main"],
  commits: ["feat: something"],
  fillPercent: 84,
  targetPercent: 80,
};

describe("memoryCompactOp", () => {
  test("AC-9: has kind complete and name memory-compact", () => {
    expect(memoryCompactOp.kind).toBe("complete");
    expect(memoryCompactOp.name).toBe("memory-compact");
  });

  test("AC-10: has stage plan", () => {
    expect(memoryCompactOp.stage).toBe("plan");
  });

  test("AC-11: config is memoryCompactConfigSelector, which selects the memory block", () => {
    const config = makeNaxConfig();
    expect(memoryCompactOp.config).toBe(memoryCompactConfigSelector);
    expect(opSelector(memoryCompactOp.config).select(config)).toEqual({ memory: config.memory });
  });

  test("AC-12: model(input) returns input.model when it is set", () => {
    const model = memoryCompactOp.model;
    if (typeof model !== "function") throw new Error("Expected a model resolver");
    const pinned = { agent: "native", model: "openai/gpt-5" } as const;
    expect(model({ ...input, model: pinned }, buildCtx())).toEqual(pinned);
  });

  test("AC-13: model(input) returns balanced when input.model is absent", () => {
    const model = memoryCompactOp.model;
    if (typeof model !== "function") throw new Error("Expected a model resolver");
    expect(model(input, buildCtx())).toBe("balanced");
  });

  test("AC-14: build(input) puts buildMemoryCompactPrompt(input) in its task section", () => {
    const built = memoryCompactOp.build(input, buildCtx());
    expect(built.task.content).toBe(buildMemoryCompactPrompt(input));
  });

  const selectionText = "RETIRE old-note | shipped\nMERGE b, c -> bc | one line";
  const selection: MemoryCompactSelection = {
    retire: [{ slug: "old-note", reason: "shipped" }],
    merge: [{ from: ["b", "c"], into: { slug: "bc", type: "project", description: "one line" } }],
    skipped: [],
  };

  test("AC-3: parse answers truncated for a valid selection when the stop reason is length", () => {
    expect(memoryCompactOp.parse(selectionText, input, buildCtx(), { stopReason: "length" })).toEqual({
      kind: "truncated",
    });
  });

  test("AC-1: parse answers the selection when the stop reason is stop", () => {
    expect(memoryCompactOp.parse(selectionText, input, buildCtx(), { stopReason: "stop" })).toEqual({
      kind: "reply",
      value: selection,
    });
    expect(memoryCompactOp.parse("RETIRE old-note | done", input, buildCtx())).toEqual({
      kind: "reply",
      value: { retire: [{ slug: "old-note", reason: "done" }], merge: [], skipped: [] },
    });
  });

  test("AC-2: parse keeps the first 4000 characters of a reply with no action line", () => {
    const text = "x".repeat(5000);
    expect(memoryCompactOp.parse(text, input, buildCtx())).toEqual({ kind: "unparseable", reply: text.slice(0, 4000) });
  });

  test("AC-16: memoryCompactOp, the selection parser and the merge op are importable from @/operations", async () => {
    const barrel = await import("@/operations");
    expect(barrel.memoryCompactOp.name).toBe("memory-compact");
    expect("parseMemoryCompactSelection" in barrel).toBe(false);
    expect(typeof barrel.readMemoryCompactSelectionLines).toBe("function");
    expect(barrel.memoryCompactMergeOp.name).toBe("memory-compact-merge");
    expect("parseMemoryCompactionPlan" in barrel).toBe(false);
  });
});
