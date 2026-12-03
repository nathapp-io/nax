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
import type { MemoryCompactInput } from "@/operations";
import { memoryCompactOp, parseMemoryCompactSelection } from "@/operations";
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
  notes: [note],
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

  const selectionText = JSON.stringify({
    retire: [{ slug: "old-note", reason: "shipped" }],
    merge: [{ from: ["a", "b"], into: { slug: "ab", type: "project", description: "one line" } }],
  });
  const selection = { ...JSON.parse(selectionText), skipped: [] };

  test("AC-1: parse answers truncated for a valid selection when the stop reason is length", () => {
    expect(memoryCompactOp.parse(selectionText, input, buildCtx(), { stopReason: "length" })).toEqual({
      kind: "truncated",
    });
  });

  test("AC-2: parse answers the selection when the stop reason is stop", () => {
    expect(memoryCompactOp.parse(selectionText, input, buildCtx(), { stopReason: "stop" })).toEqual({
      kind: "reply",
      value: selection,
    });
  });

  test("AC-3: parse answers unparseable, without throwing, for prose and no reply metadata", () => {
    const ctx = buildCtx();
    expect(memoryCompactOp.parse("I cannot help", input, ctx)).toEqual({ kind: "unparseable" });
    expect(memoryCompactOp.parse(JSON.stringify({ retire: "everything" }), input, ctx)).toEqual({
      kind: "unparseable",
    });
  });

  test("AC-16: memoryCompactOp, the selection parser and the merge op are importable from @/operations", async () => {
    const barrel = await import("@/operations");
    expect(barrel.memoryCompactOp.name).toBe("memory-compact");
    expect(typeof barrel.parseMemoryCompactSelection).toBe("function");
    expect(barrel.memoryCompactMergeOp.name).toBe("memory-compact-merge");
    expect("parseMemoryCompactionPlan" in barrel).toBe(false);
  });
});

describe("parseMemoryCompactSelection", () => {
  const into = { slug: "bc", type: "project", description: "one line" } as const;
  const reply = (value: unknown): string => JSON.stringify(value);

  test("US-003 AC-1: reads retire and a body-free merge", () => {
    const text =
      '{"retire":[{"slug":"a","reason":"shipped"}],"merge":[{"from":["b","c"],"into":{"slug":"bc","type":"project","description":"one line"}}]}';
    expect(parseMemoryCompactSelection(text)).toEqual({
      retire: [{ slug: "a", reason: "shipped" }],
      merge: [{ from: ["b", "c"], into }],
      skipped: [],
    });
  });

  test("AC-23/24: the JSON reply keeps answering through parser and op with skipped: []", () => {
    const json = '{"retire":[{"slug":"a","reason":"shipped"}],"merge":[]}';
    const expected = { retire: [{ slug: "a", reason: "shipped" }], merge: [], skipped: [] };
    expect(parseMemoryCompactSelection(json)).toEqual(expected);
    expect(memoryCompactOp.parse(json, input, buildCtx(), { stopReason: "stop" })).toEqual({
      kind: "reply",
      value: expected,
    });
  });

  test("US-003 AC-2: drops an into.body the model added", () => {
    const parsed = parseMemoryCompactSelection(reply({ merge: [{ from: ["b", "c"], into: { ...into, body: "x" } }] }));
    expect(parsed?.merge[0]?.into).toEqual(into);
    expect(Object.keys(parsed?.merge[0]?.into ?? {}).sort()).toEqual(["description", "slug", "type"]);
  });

  test("US-003 AC-3: returns null for into.type feedback", () => {
    expect(
      parseMemoryCompactSelection(reply({ merge: [{ from: ["b", "c"], into: { ...into, type: "feedback" } }] })),
    ).toBeNull();
  });

  test("US-003 AC-4: returns null for non-JSON", () => {
    expect(parseMemoryCompactSelection("not json")).toBeNull();
  });
});
