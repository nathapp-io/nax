import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  makeAgentAdapter,
  makeAgentRegistry,
  makeMockAgentManager,
  makeNaxConfig,
  makeTestRuntime,
} from "@test/helpers";
import { AgentManager } from "@/agents/manager";
import type { CompleteResult } from "@/agents/types";
import { type DEFAULT_CONFIG, pickSelector } from "@/config";
import { type CompleteOperation, type CompleteReplyMeta, callOp } from "@/operations";
import type { NaxRuntime } from "@/runtime";

let runtime: NaxRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
});

const sel = pickSelector("stop-reason-op-test", "routing");
type Cfg = Pick<typeof DEFAULT_CONFIG, "routing">;

function makeOp(
  parse: CompleteOperation<{ text: string }, string, Cfg>["parse"],
): CompleteOperation<{ text: string }, string, Cfg> {
  return {
    kind: "complete",
    name: "stop-reason-test",
    stage: "run",
    config: sel,
    build: (input) => ({
      role: { id: "role", content: "You echo text.", overridable: false },
      task: { id: "task", content: input.text, overridable: false },
    }),
    parse,
  };
}

async function dispatch(
  op: CompleteOperation<{ text: string }, string, Cfg>,
  result: Partial<CompleteResult>,
): Promise<string> {
  const full: CompleteResult = {
    output: "x",
    tokenUsage: { inputTokens: 0, outputTokens: 0 },
    estimatedCostUsd: 0,
    ...result,
  };
  const agentManager = makeMockAgentManager({
    completeAsWithFallbackFn: async () => ({ result: full, fallbacks: [], dispatchesCompleted: 1 }),
  });
  runtime = makeTestRuntime({ agentManager });
  return callOp({ runtime, packageView: runtime.packages.repo(), packageDir: "/tmp", agentName: "claude" }, op, {
    text: "hi",
  });
}

describe("callOp complete-kind — reply metadata", () => {
  test("AC-1: parse receives { stopReason } when the result carries one", async () => {
    const parse = mock((output: string, _i: unknown, _c: unknown, _r?: CompleteReplyMeta) => output);
    await dispatch(makeOp(parse), { output: "x", stopReason: "length" });
    expect(parse.mock.calls[0]?.[3]).toEqual({ stopReason: "length" });
  });

  test("AC-2: parse receives exactly {} when the result has no stopReason", async () => {
    const parse = mock((output: string, _i: unknown, _c: unknown, _r?: CompleteReplyMeta) => output);
    await dispatch(makeOp(parse), { output: "x" });
    const reply = parse.mock.calls[0]?.[3];
    expect(reply).toEqual({});
    expect(Object.keys(reply ?? { k: 1 })).toEqual([]);
  });

  test("AC-5: a three-argument parse that trims still works with stopReason present", async () => {
    const out = await dispatch(
      makeOp((output) => output.trim()),
      { output: " x ", stopReason: "length" },
    );
    expect(out).toBe("x");
  });
});

describe("completeWithFallback — empty output stays a fail-stale retry before parse", () => {
  test("AC-4: empty length-stopped reply retries same agent, then succeeds", async () => {
    const replies: Array<Partial<CompleteResult>> = [
      { output: "", stopReason: "length" },
      { output: "x", stopReason: "stop" },
    ];
    const adapter = makeAgentAdapter({
      complete: mock(async () => ({
        tokenUsage: { inputTokens: 0, outputTokens: 0 },
        estimatedCostUsd: 0,
        output: "",
        ...(replies.shift() ?? {}),
      })),
    });
    const manager = new AgentManager(makeNaxConfig(), makeAgentRegistry({ getAgent: () => adapter }));
    const outcome = await manager.completeWithFallback("prompt", {
      modelDef: { provider: "anthropic", model: "claude-sonnet-4-6", env: {} },
      workdir: "/tmp/test",
      resolvedPermissions: { mode: "approve-reads" as const, bashApproval: "raw" },
    });
    const stale = outcome.fallbacks.find((f) => f.outcome === "fail-stale");
    expect(stale?.category).toBe("availability");
    expect(stale?.priorAgent).toBe(stale?.newAgent ?? "missing");
    expect(outcome.result.output).toBe("x");
    expect(outcome.result.stopReason).toBe("stop");
  });
});
