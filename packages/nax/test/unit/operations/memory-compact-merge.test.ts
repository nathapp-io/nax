import { afterEach, describe, expect, test } from "bun:test";
import { makeTestRuntime } from "@test/helpers";
import { memoryCompactConfigSelector } from "@/config";
import { memoryCompactMergeOp, parseMemoryCompactMergeBody } from "@/operations";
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

const into = { slug: "bc", type: "project", description: "one line" } as const;

describe("parseMemoryCompactMergeBody", () => {
  test("AC-5: returns the body", () => {
    expect(parseMemoryCompactMergeBody('{"body":"merged text"}')).toBe("merged text");
  });

  test.each([['{"body":""}'], ['{"text":"x"}'], ['{"body":"   "}'], ["not json"], ['{"body":3}']])(
    "AC-6/7/8: returns null for %s",
    (text) => {
      expect(parseMemoryCompactMergeBody(text)).toBeNull();
    },
  );
});

describe("memoryCompactMergeOp", () => {
  const input = { sources: [], into };

  test("AC-9: a length stop reason is truncated whatever the text holds", () => {
    expect(memoryCompactMergeOp.parse('{"body":"x"}', input, buildCtx(), { stopReason: "length" })).toEqual({
      kind: "truncated",
    });
  });

  test("AC-10: a readable reply without a stop reason is a reply", () => {
    expect(memoryCompactMergeOp.parse('{"body":"x"}', input, buildCtx())).toEqual({ kind: "reply", value: "x" });
  });

  test("unreadable text is unparseable", () => {
    expect(memoryCompactMergeOp.parse("nope", input, buildCtx())).toEqual({ kind: "unparseable" });
  });

  test("AC-11: name, stage and default model", () => {
    expect(memoryCompactMergeOp.name).toBe("memory-compact-merge");
    expect(memoryCompactMergeOp.stage).toBe("plan");
    const model = memoryCompactMergeOp.model;
    if (typeof model !== "function") throw new Error("Expected a model resolver");
    expect(model(input, buildCtx())).toBe("balanced");
  });

  test("AC-12: input.model wins", () => {
    const model = memoryCompactMergeOp.model;
    if (typeof model !== "function") throw new Error("Expected a model resolver");
    const pinned = { agent: "native", model: "openrouter/x" } as const;
    expect(model({ ...input, model: pinned }, buildCtx())).toEqual(pinned);
  });
});
