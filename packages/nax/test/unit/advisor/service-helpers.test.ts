import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { makeMockAgentManager, makeMockRuntime, makeTestRuntime } from "@test/helpers";
import type { AdviceQuestion, AdvisorReply } from "@/advisor";
import { type AdvisorCallContext, decisionDraftFor, describeModel, isCoolingFor } from "@/advisor/service-helpers";

const runtime = makeTestRuntime();
afterAll(async () => {
  await runtime.close();
});
const context: AdvisorCallContext = {
  callCtx: { runtime, packageView: runtime.packages.repo(), packageDir: "/repo", agentName: "native" },
  repoRoot: "/repo",
  outputDir: "/output",
  feature: "f",
  runId: "r",
  specPath: "s",
  workdir: "/repo",
};
const question: AdviceQuestion = {
  id: "Q-1",
  kind: "finish-approval",
  feature: "f",
  askedAtSha: "s",
  summary: "approve?",
  evidence: [],
  options: [{ id: "A", type: "approve", label: "Approve" }],
};

describe("decisionDraftFor inspected files", () => {
  test.each([
    ["AC-6", ["src/a.ts"]],
    ["AC-7", undefined],
    ["empty list", []],
  ] as const)("%s", (_ac, files) => {
    const reply: AdvisorReply = {
      optionId: "A",
      rationale: "clean",
      confidence: "high",
      reversible: true,
      needsHumanConfirm: false,
      ...(files === undefined ? {} : { inspectedFiles: [...files] }),
    };
    const draft = decisionDraftFor(context, question, reply, "powerful", undefined);
    expect(draft).not.toBeNull();
    const decision = draft?.("D-1");
    expect(decision?.action).toEqual({ type: "approve" });
    if (files === undefined) expect(decision).not.toHaveProperty("inspectedFiles");
    else expect(decision).toHaveProperty("inspectedFiles", [...files]);
  });
});

describe("isCoolingFor and describeModel — explicit tier selector (US-001)", () => {
  test("AC-20: asks isUnavailable for the tier of a { agent, tier } model", () => {
    const manager = makeMockAgentManager();
    const spy = spyOn(manager, "isUnavailable").mockReturnValue(false);
    const runtime = makeMockRuntime({ agentManager: manager });
    const tierContext: AdvisorCallContext = {
      ...context,
      callCtx: { runtime, packageView: runtime.packages.repo(), packageDir: "/repo", agentName: "native" },
    };

    expect(isCoolingFor(tierContext)({ agent: "native", tier: "powerful" })).toBe(false);
    expect(spy).toHaveBeenCalledWith("native", "powerful", undefined);
  });

  test("AC-21: describeModel names a { agent, tier } model as agent:tier", () => {
    expect(describeModel({ agent: "native", tier: "powerful" })).toBe("native:powerful");
  });

  test("describeModel keeps the effort, so two efforts of one tier stay apart", () => {
    expect(describeModel({ agent: "native", tier: "powerful", effort: "high" })).toBe("native:powerful[high]");
  });
});
