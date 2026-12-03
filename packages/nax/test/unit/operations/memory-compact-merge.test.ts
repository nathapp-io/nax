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
  test.each([
    ["AC-1", '# Title\n- keeps "quotes" and C:\\paths', '# Title\n- keeps "quotes" and C:\\paths'],
    ["AC-2", "  \n# T\n- a\n\n", "# T\n- a"],
    ["AC-3", "```markdown\n# T\n- a\n```", "# T\n- a"],
    ["spaced info", "``` markdown\nhello\n```", "hello"],
    ["AC-4", "~~~\n# T\n~~~", "# T"],
    ["AC-5", "```ts\na\n```\ntext\n```sh\nb\n```", "```ts\na\n```\ntext\n```sh\nb\n```"],
    ["AC-6", "intro\n```ts\na\n```", "intro\n```ts\na\n```"],
    ["AC-16 json", '{"body":"x"}', '{"body":"x"}'],
    ["AC-16 prose", "Here you go:\n# T", "Here you go:\n# T"],
  ])("%s: returns the body", (_name, text, expected) => {
    expect(parseMemoryCompactMergeBody(text)).toBe(expected);
  });

  test.each([["   \n "], ["```\n\n```"], ["``` markdown\n\n```"]])("AC-7/8: returns null for %j", (text) => {
    expect(parseMemoryCompactMergeBody(text)).toBeNull();
  });
});

describe("memoryCompactMergeOp", () => {
  const input = { sources: [], into };

  test("AC-10: a length stop reason is truncated whatever the text holds", () => {
    expect(memoryCompactMergeOp.parse("merged text", input, buildCtx(), { stopReason: "length" })).toEqual({
      kind: "truncated",
    });
  });

  test("AC-9: a reply without a stop reason is a reply", () => {
    expect(memoryCompactMergeOp.parse("merged text", input, buildCtx())).toEqual({
      kind: "reply",
      value: "merged text",
    });
  });

  test("plain text is a body; blank output is unparseable", () => {
    expect(memoryCompactMergeOp.parse("nope", input, buildCtx())).toEqual({ kind: "reply", value: "nope" });
    expect(memoryCompactMergeOp.parse("  \n", input, buildCtx())).toEqual({ kind: "unparseable" });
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
