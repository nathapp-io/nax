import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeNaxConfig, makePRD, makeStory } from "@test/helpers";
import type { NaxConfig } from "@/config";
import { Logger } from "@/logger";
import type { PRD, UserStory } from "@/prd";
import { loadPRD, savePRD } from "@/prd";
import { classifyPendingStories } from "@/routing/classifier";
import type { StoryClassification } from "@/routing/classifier/client";
import type { StoryAnswers } from "@/routing/classifier/decide";

const NOW = new Date("2026-12-21T00:00:00.000Z");
const answers: StoryAnswers = {
  difficulty: 1.5,
  config_or_rename: 0,
  new_subsystem: 0,
  security_critical: 0,
  novel_algorithm: 0,
  convention_heavy: 0,
};
const answered = (confidence = 0.9, a: Partial<StoryAnswers> = {}, model = "m"): StoryClassification => ({
  status: "answered",
  model,
  answers: { ...answers, ...a },
  confidence,
  latencyMs: 5,
});

function cfg(
  opts: {
    mode?: "off" | "shadow" | "apply";
    model?: string | string[];
    empty?: boolean;
    floorFlags?: Array<"security_critical" | "novel_algorithm">;
  } = {},
): NaxConfig {
  const tierOrder = opts.empty
    ? []
    : [
        { tier: "fast", agent: "claude", attempts: 1 },
        { tier: "balanced", agent: "claude", attempts: 1 },
        { tier: "powerful", agent: "claude", attempts: 1 },
      ];
  return makeNaxConfig({
    agent: { default: "claude" },
    autoMode: { complexityRouting: {}, escalation: { enabled: true, tierOrder } },
    routing: {
      agents: { profiles: [] },
      classifier: {
        mode: opts.mode ?? "shadow",
        ...(opts.model ? { model: opts.model } : {}),
        timeoutMs: 1000,
        minConfidence: 0.5,
        fallbackLevel: 2,
        floorFlags: opts.floorFlags ?? ["novel_algorithm"],
        thresholds: { level2At: 1, level3At: 2 },
      },
    },
  });
}

function logger() {
  const info = mock((..._a: unknown[]) => {});
  const warn = mock((..._a: unknown[]) => {});
  // Object.create returns `any`: a Logger-shaped stub without a cast.
  const log: Logger = Object.assign(Object.create(Logger.prototype), { info, warn, debug() {}, error() {} });
  return { info, warn, log };
}

const routed = (over: Partial<UserStory> = {}) =>
  makeStory({
    routing: {
      complexity: "medium",
      testStrategy: "test-after",
      reasoning: "r",
      modelTier: "balanced",
      agentProfileId: "p1",
      profileModelTier: "balanced",
    },
    ...over,
  });

describe("classifyPendingStories", () => {
  test("mode off returns the same object and never classifies", async () => {
    const prd = makePRD();
    const classify = mock(async () => answered());
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ mode: "off" }), { classify });
    expect(out).toBe(prd);
    expect(classify).not.toHaveBeenCalled();
  });

  test("answered story gets a decision and input is not mutated", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const before = structuredClone(prd);
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: logger().log,
    });
    expect(prd).toEqual(before);
    const d = out.userStories[0].classifierDecision;
    expect(d).toMatchObject({
      mode: "shadow",
      model: "m",
      level: 2,
      complexity: "medium",
      rung: { tier: "balanced", agent: "claude" },
      confidence: 0.9,
      decidedAt: NOW.toISOString(),
    });
    expect(d?.fallback).toBeUndefined();
  });

  test("with a fallback list the decision records the model that answered", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: ["p/one", "p/two"] }), {
      classify: async () => answered(0.9, {}, "p/two"),
      now: () => NOW,
      logger: logger().log,
    });
    expect(out.userStories[0].classifierDecision?.model).toBe("p/two");
  });

  test("with a fallback list an unavailable decision records the primary model", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: ["p/one", "p/two"] }), {
      classify: async () => ({ status: "unavailable", error: "provider", latencyMs: 1 }),
      now: () => NOW,
      logger: logger().log,
    });
    expect(out.userStories[0].classifierDecision).toMatchObject({ model: "p/one", fallback: "provider" });
  });

  test("the decision log names the model that answered and the models that failed", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const l = logger();
    await classifyPendingStories(prd, prd.userStories, cfg({ model: ["p/one", "p/two"] }), {
      classify: async () => ({ ...answered(0.9, {}, "p/two"), failed: [{ model: "p/one", error: "timeout" }] }),
      now: () => NOW,
      logger: l.log,
    });
    expect(l.info.mock.calls[0]?.[2]).toMatchObject({
      model: "p/two",
      failedModels: [{ model: "p/one", error: "timeout" }],
    });
  });

  test("routing.classifier.floorFlags decides which flags lift an easy story off level 1", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const easySecurity = async () => answered(0.9, { difficulty: 0.3, security_critical: 0.9 });
    const run = (floorFlags: Array<"security_critical" | "novel_algorithm">) =>
      classifyPendingStories(prd, prd.userStories, cfg({ model: "m", floorFlags }), {
        classify: easySecurity,
        now: () => NOW,
        logger: logger().log,
      });
    expect((await run(["novel_algorithm"])).userStories[0].classifierDecision).toMatchObject({ level: 1 });
    expect((await run(["security_critical"])).userStories[0].classifierDecision).toMatchObject({
      level: 2,
      override: "floor",
    });
  });

  test("existing decision and escalated stories are skipped", async () => {
    const decision = { mode: "shadow", level: 3, complexity: "complex", decidedAt: "x" } as const;
    const s1 = routed({ id: "A", classifierDecision: decision });
    const s2 = routed({
      id: "B",
      escalations: [{ fromTier: "fast", toTier: "balanced", reason: "r", timestamp: "t" }],
    });
    const prd = makePRD({ userStories: [s1, s2] });
    const classify = mock(async () => answered());
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(classify).not.toHaveBeenCalled();
    expect(out.userStories[0].classifierDecision).toEqual(decision);
    expect(out.userStories[1].classifierDecision).toBeUndefined();
  });

  test("a timeout falls back to the fallback level and later stories still run", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    let n = 0;
    const classify = async (): Promise<StoryClassification> =>
      n++ === 0 ? { status: "unavailable", error: "timeout", latencyMs: 1 } : answered(0.9, { difficulty: 2.5 });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(out.userStories[0].classifierDecision).toMatchObject({ level: 2, fallback: "timeout" });
    expect(out.userStories[1].classifierDecision).toMatchObject({ level: 3 });
    expect(out.userStories[1].classifierDecision?.fallback).toBeUndefined();
  });

  test("apply mode warns once and records shadow decisions", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    const l = logger();
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ mode: "apply", model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: l.log,
    });
    const applyWarns = l.warn.mock.calls.filter((c) => String(c[1]).includes("not implemented yet"));
    expect(applyWarns).toHaveLength(1);
    expect(String(applyWarns[0][1])).toContain('"apply" is not implemented yet; running in shadow');
    for (const s of out.userStories) expect(s.classifierDecision?.mode).toBe("shadow");
  });

  test("at most 4 classify calls are in flight and output order matches input", async () => {
    const stories = Array.from({ length: 10 }, (_, i) => makeStory({ id: `S${i}` }));
    const prd = makePRD({ userStories: stories });
    const before = structuredClone(prd);
    let inFlight = 0;
    let peak = 0;
    const classify = async (s: UserStory): Promise<StoryClassification> => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Earlier stories finish later, so completion order differs from input order.
      await new Promise((r) => setTimeout(r, 20 - Number(s.id.slice(1)) * 2));
      inFlight--;
      return answered(0.9, { difficulty: Number(s.id.slice(1)) % 2 === 0 ? 0.5 : 2.5 });
    };
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(peak).toBe(4);
    expect(out.userStories.map((s) => s.id)).toEqual(stories.map((s) => s.id));
    expect(out.userStories.map((s) => s.classifierDecision?.level)).toEqual(
      stories.map((_, i) => (i % 2 === 0 ? 1 : 3)),
    );
    expect(prd).toEqual(before);
  });

  test("a rejecting classify isolates to its own story", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    const classify = async (s: UserStory): Promise<StoryClassification> => {
      if (s.id === "A") throw new Error("boom");
      return answered();
    };
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(out.userStories[0].classifierDecision?.fallback).toBe("error");
    expect(out.userStories[1].classifierDecision?.fallback).toBeUndefined();
  });

  test("low confidence uses fallback level and keeps answers", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(0.3, { difficulty: 2.8 }),
      now: () => NOW,
    });
    const d = out.userStories[0].classifierDecision;
    expect(d).toMatchObject({ level: 2, fallback: "low-confidence", confidence: 0.3 });
    expect(d?.answers?.difficulty).toBe(2.8);
  });

  test("no model: one warn, every story falls back to no-model", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    const l = logger();
    const out = await classifyPendingStories(prd, prd.userStories, cfg(), { now: () => NOW, logger: l.log });
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(String(l.warn.mock.calls[0][1])).toContain("routing.classifier.model is not set");
    for (const s of out.userStories) expect(s.classifierDecision?.fallback).toBe("no-model");
  });

  test("empty ladder omits rung and records empty-ladder", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m", empty: true }), {
      classify: async () => answered(),
      now: () => NOW,
    });
    const d = out.userStories[0].classifierDecision;
    expect(d?.fallback).toBe("empty-ladder");
    expect(d && "rung" in d).toBe(false);
  });

  test("classifier fallback wins over empty-ladder", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m", empty: true }), {
      classify: async () => ({ status: "unavailable", error: "provider", latencyMs: 1 }),
      now: () => NOW,
    });
    expect(out.userStories[0].classifierDecision?.fallback).toBe("provider");
  });

  test("logs planned fields and agreesWithPlan; planned routing is untouched", async () => {
    const story = routed();
    const prd = makePRD({ userStories: [story] });
    const l = logger();
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: l.log,
    });
    const [stage, msg, fields] = l.info.mock.calls[0] as [string, string, Record<string, unknown>];
    expect([stage, msg]).toEqual(["routing", "Classifier decision"]);
    expect(fields).toMatchObject({
      storyId: "US-001",
      level: 2,
      plannedComplexity: "medium",
      plannedProfileId: "p1",
      agreesWithPlan: true,
    });
    expect(out.userStories[0].routing).toEqual(story.routing);
  });

  test("expert planned complexity counts as level 3", async () => {
    const base = { routing: { complexity: "medium" as const, testStrategy: "test-after" as const, reasoning: "r" } };
    const prd = makePRD({
      userStories: [routed({ routing: { ...base.routing, complexity: "expert" } })],
    });
    const l = logger();
    await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(0.9, { difficulty: 2.8 }),
      now: () => NOW,
      logger: l.log,
    });
    expect(l.info.mock.calls[0]?.[2]).toMatchObject({ agreesWithPlan: true });
  });

  test("a story with no routing keeps routing undefined", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
    });
    expect(out.userStories[0].routing).toBeUndefined();
    expect(out.userStories[0].classifierDecision).toBeDefined();
  });

  test("classifierDecision survives savePRD and loadPRD", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nax-cls-"));
    try {
      const prd: PRD = makePRD({ userStories: [routed()] });
      const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
        classify: async () => answered(),
        now: () => NOW,
      });
      const path = join(dir, "prd.json");
      await savePRD(out, path);
      const loaded = await loadPRD(path);
      expect(loaded.userStories[0].classifierDecision).toEqual(out.userStories[0].classifierDecision);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
