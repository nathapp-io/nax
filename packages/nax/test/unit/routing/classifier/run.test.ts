import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDefined, fakeTimers, makeFakeClock, makeNaxConfig, makePRD, makeStory } from "@test/helpers";
import { _catalogDeps } from "@/agents/catalog";
import type { Complexity, FloorFlag, ModelTier, NaxConfig } from "@/config";
import { Logger } from "@/logger";
import type { ClassifierDecision, ClassifierDecisionSettings, PRD, UserStory } from "@/prd";
import { loadPRD, savePRD } from "@/prd";
import { classifyPendingStories } from "@/routing/classifier";
import type { StoryClassification } from "@/routing/classifier/client";
import type { StoryAnswers } from "@/routing/classifier/decide";
import { decisionSettings } from "@/routing/classifier/settings";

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
    floorFlags?: FloorFlag[];
    minConfidence?: number;
    fallbackLevel?: 1 | 2 | 3;
    thresholds?: { level2At: number; level3At: number };
    complexityRouting?: Partial<Record<Complexity, ModelTier>>;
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
    autoMode: { complexityRouting: opts.complexityRouting ?? {}, escalation: { enabled: true, tierOrder } },
    routing: {
      agents: { profiles: [] },
      classifier: {
        mode: opts.mode ?? "shadow",
        ...(opts.model ? { model: opts.model } : {}),
        timeoutMs: 1000,
        minConfidence: opts.minConfidence ?? 0.5,
        fallbackLevel: opts.fallbackLevel ?? 2,
        floorFlags: opts.floorFlags ?? ["novel_algorithm"],
        thresholds: opts.thresholds ?? { level2At: 1, level3At: 2 },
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
    const run = (floorFlags: FloorFlag[]) =>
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

  test("existing decision made under the current settings, and escalated stories, are skipped", async () => {
    const settings: ClassifierDecisionSettings = {
      thresholds: { level2At: 1, level3At: 2 },
      floorFlags: ["novel_algorithm"],
      minConfidence: 0.5,
      fallbackLevel: 2,
      models: ["m"],
    };
    const decision: ClassifierDecision = { mode: "shadow", level: 3, complexity: "complex", decidedAt: "x", settings };
    const s1 = routed({ id: "A", classifierDecision: decision });
    const s2 = routed({
      id: "B",
      classifierDecision: { ...decision, settings: { ...settings, fallbackLevel: 1 } },
      escalations: [{ fromTier: "fast", toTier: "balanced", reason: "r", timestamp: "t" }],
    });
    const prd = makePRD({ userStories: [s1, s2] });
    const classify = mock(async () => answered());
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(classify).not.toHaveBeenCalled();
    expect(out.userStories[0].classifierDecision).toEqual(decision);
    expect(out.userStories[1].classifierDecision?.settings?.fallbackLevel).toBe(1);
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

  test('apply mode records mode "apply" and logs no warn', async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    const l = logger();
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ mode: "apply", model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: l.log,
    });
    expect(l.warn).not.toHaveBeenCalled();
    for (const s of out.userStories) expect(s.classifierDecision?.mode).toBe("apply");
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
      plannedTier: "balanced",
      plannedProfileId: "p1",
      agreesWithPlan: true,
    });
    expect(out.userStories[0].routing).toEqual(story.routing);
  });

  describe("agreesWithPlan compares tiers, not complexity labels", () => {
    const plain = (routing: Partial<NonNullable<UserStory["routing"]>>) =>
      makeStory({ routing: { complexity: "medium", testStrategy: "test-after", reasoning: "r", ...routing } });
    const run = async (
      story: UserStory,
      difficulty: number,
      complexityRouting?: Partial<Record<Complexity, ModelTier>>,
    ) => {
      const prd = makePRD({ userStories: [story] });
      const l = logger();
      await classifyPendingStories(prd, prd.userStories, cfg({ model: "m", complexityRouting }), {
        classify: async () => answered(0.9, { difficulty }),
        now: () => NOW,
        logger: l.log,
      });
      return l.info.mock.calls[0]?.[2];
    };

    test("a planned medium story on the fast tier agrees with a level-1 (fast) decision", async () => {
      const fields = await run(plain({ modelTier: "fast" }), 0.5);
      expect(fields).toMatchObject({
        level: 1,
        plannedComplexity: "medium",
        plannedTier: "fast",
        agreesWithPlan: true,
      });
    });

    test("with no modelTier on the story, the planned tier comes from complexityRouting", async () => {
      const fields = await run(plain({}), 0.5, { medium: "fast" });
      expect(fields).toMatchObject({ plannedTier: "fast", agreesWithPlan: true });
    });

    test("expert routed to powerful agrees with a level-3 decision", async () => {
      const fields = await run(plain({ complexity: "expert" }), 2.8, { expert: "powerful" });
      expect(fields).toMatchObject({ level: 3, plannedTier: "powerful", agreesWithPlan: true });
    });

    test("different tiers disagree", async () => {
      const fields = await run(plain({ modelTier: "fast" }), 2.8);
      expect(fields).toMatchObject({ level: 3, plannedTier: "fast", agreesWithPlan: false });
    });

    test("an unknown planned tier and no profile does not agree", async () => {
      const fields = await run(plain({}), 0.5);
      expect(fields).toMatchObject({ plannedTier: undefined, agreesWithPlan: false });
    });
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

const SETTINGS_BASE: ClassifierDecisionSettings = {
  thresholds: { level2At: 1, level3At: 2 },
  floorFlags: ["novel_algorithm"],
  minConfidence: 0.5,
  fallbackLevel: 2,
  models: ["m"],
};

/** Classify one story under `first`, then run again under `second`; returns both decisions and the calls made. */
async function twoRuns(first: NaxConfig, second: NaxConfig, first_answer: StoryClassification, strip = false) {
  const prd = makePRD({ userStories: [routed({ id: "A" })] });
  const one = await classifyPendingStories(prd, prd.userStories, first, {
    classify: async () => first_answer,
    now: () => NOW,
    logger: logger().log,
  });
  const decided = one.userStories[0].classifierDecision;
  const stored = strip && decided ? { ...decided, settings: undefined } : decided;
  const input = { ...one, userStories: [{ ...one.userStories[0], classifierDecision: stored }] };
  const calls: string[] = [];
  const later = new Date("2026-12-22T00:00:00.000Z");
  const two = await classifyPendingStories(input, input.userStories, second, {
    classify: async (s) => {
      calls.push(s.id);
      return answered(0.9, { difficulty: 2.5 }, "m");
    },
    now: () => later,
    logger: logger().log,
  });
  return { before: decided, after: two.userStories[0].classifierDecision, calls, later, same: two === input };
}

describe("decisions after a config change", () => {
  test("a decision records the settings that shaped its level", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: logger().log,
    });
    expect(out.userStories[0].classifierDecision?.settings).toEqual(SETTINGS_BASE);
  });

  test("unchanged settings: the decision stays and nothing is asked", async () => {
    const r = await twoRuns(cfg({ model: "m" }), cfg({ model: "m" }), answered());
    expect(r.calls).toEqual([]);
    expect(r.same).toBe(true);
  });

  test("changed floorFlags: the level is recomputed from stored answers with no model call", async () => {
    const easy = answered(0.9, { difficulty: 0.3, security_critical: 0.9 });
    const r = await twoRuns(cfg({ model: "m" }), cfg({ model: "m", floorFlags: ["security_critical"] }), easy);
    expect(r.before).toMatchObject({ level: 1 });
    expect(r.after).toMatchObject({
      level: 2,
      complexity: "medium",
      override: "floor",
      model: "m",
      confidence: 0.9,
      decidedAt: r.later.toISOString(),
      settings: { ...SETTINGS_BASE, floorFlags: ["security_critical"] },
    });
    expect(r.after?.answers).toEqual(r.before?.answers);
    expect(r.calls).toEqual([]);
  });

  test('a decision re-derived in apply mode records mode "apply"', async () => {
    const r = await twoRuns(
      cfg({ model: "m" }),
      cfg({ mode: "apply", model: "m", thresholds: { level2At: 0.5, level3At: 1.2 } }),
      answered(0.9, { difficulty: 1.5 }),
    );
    expect(r.before?.mode).toBe("shadow");
    expect(r.after).toMatchObject({ mode: "apply", level: 3 });
    expect(r.calls).toEqual([]);
  });

  test("changed thresholds recompute the level and the rung", async () => {
    const r = await twoRuns(
      cfg({ model: "m" }),
      cfg({ model: "m", thresholds: { level2At: 0.5, level3At: 1.2 } }),
      answered(0.9, { difficulty: 1.5 }),
    );
    expect(r.before).toMatchObject({ level: 2, rung: { tier: "balanced" } });
    expect(r.after).toMatchObject({ level: 3, complexity: "complex", rung: { tier: "powerful" } });
    expect(r.calls).toEqual([]);
  });

  test("a raised minConfidence turns a stored answer into a low-confidence fallback, with no call", async () => {
    const r = await twoRuns(
      cfg({ model: "m" }),
      cfg({ model: "m", minConfidence: 0.95 }),
      answered(0.9, { difficulty: 2.8 }),
    );
    expect(r.after).toMatchObject({ level: 2, fallback: "low-confidence", confidence: 0.9 });
    expect(r.calls).toEqual([]);
  });

  test("a changed model list re-asks the model", async () => {
    const r = await twoRuns(cfg({ model: "m" }), cfg({ model: ["m", "n"] }), answered(0.9, { difficulty: 0.3 }));
    expect(r.calls).toEqual(["A"]);
    expect(r.after).toMatchObject({ level: 3, settings: { ...SETTINGS_BASE, models: ["m", "n"] } });
  });

  test("changed level settings with no stored answers re-ask the model", async () => {
    const r = await twoRuns(cfg({ model: "m" }), cfg({ model: "m", fallbackLevel: 3 }), {
      status: "unavailable",
      error: "timeout",
      latencyMs: 1,
    });
    expect(r.before).toMatchObject({ fallback: "timeout" });
    expect(r.calls).toEqual(["A"]);
    expect(r.after).toMatchObject({ level: 3 });
  });

  test("a decision from before settings were recorded is recomputed from its answers", async () => {
    const r = await twoRuns(cfg({ model: "m" }), cfg({ model: "m" }), answered(0.9, { difficulty: 0.3 }), true);
    expect(r.calls).toEqual([]);
    expect(r.after?.settings).toEqual(SETTINGS_BASE);
    expect(r.after).toMatchObject({ level: 1, confidence: 0.9 });
  });

  test("a decision from before settings were recorded and without answers is re-asked", async () => {
    const r = await twoRuns(
      cfg({ model: "m" }),
      cfg({ model: "m" }),
      { status: "unavailable", error: "timeout", latencyMs: 1 },
      true,
    );
    expect(r.calls).toEqual(["A"]);
    expect(r.after?.settings).toEqual(SETTINGS_BASE);
  });

  test("an escalated story keeps its stale decision", async () => {
    const prd = makePRD({ userStories: [routed({ id: "A" })] });
    const one = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: logger().log,
    });
    const escalated = makePRD({
      userStories: [
        {
          ...one.userStories[0],
          escalations: [{ fromTier: "fast", toTier: "balanced", reason: "r", timestamp: "t" }],
        },
      ],
    });
    const out = await classifyPendingStories(escalated, escalated.userStories, cfg({ model: "m", fallbackLevel: 3 }), {
      classify: async () => answered(),
      logger: logger().log,
    });
    expect(out).toBe(escalated);
  });
});

describe("classifier usage and cost", () => {
  const usage = { inputTokens: 100, outputTokens: 10 };
  const rates = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };

  test("usage is recorded on the decision and logged; cost is priced from the answering model", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const l = logger();
    const priced: string[] = [];
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: ["p/one", "p/two/x"] }), {
      classify: async () => ({ ...answered(0.9, {}, "p/two/x"), usage }),
      pricing: async (provider, model) => {
        priced.push(`${provider}|${model}`);
        return rates;
      },
      now: () => NOW,
      logger: l.log,
    });
    const d = out.userStories[0].classifierDecision;
    expect(d?.usage).toEqual(usage);
    expect(d?.costUsd).toBeCloseTo(0.00012, 10);
    expect(priced).toEqual(["p|two/x"]);
    expect(l.info.mock.calls[0]?.[2]).toMatchObject({ usage, costUsd: d?.costUsd });
  });

  test("no pricing available: usage is kept, cost is absent", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "p/m" }), {
      classify: async () => ({ ...answered(), usage }),
      pricing: async () => undefined,
      now: () => NOW,
      logger: logger().log,
    });
    const d = out.userStories[0].classifierDecision;
    expect(d?.usage).toEqual(usage);
    expect(d).not.toHaveProperty("costUsd");
  });

  test("a throwing pricing lookup never fails the run", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "p/m" }), {
      classify: async () => ({ ...answered(), usage }),
      pricing: async () => {
        throw new Error("catalog down");
      },
      now: () => NOW,
      logger: logger().log,
    });
    expect(out.userStories[0].classifierDecision?.usage).toEqual(usage);
  });

  test("a story with no reported usage records neither field", async () => {
    const prd = makePRD({ userStories: [routed()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "p/m" }), {
      classify: async () => answered(),
      now: () => NOW,
      logger: logger().log,
    });
    const d = out.userStories[0].classifierDecision;
    expect(d).not.toHaveProperty("usage");
    expect(d).not.toHaveProperty("costUsd");
  });

  test("a recomputed decision keeps the usage and cost of the call that produced its answers", async () => {
    const prd = makePRD({ userStories: [routed({ id: "A" })] });
    const one = await classifyPendingStories(prd, prd.userStories, cfg({ model: "p/m" }), {
      classify: async () => ({ ...answered(0.9, { difficulty: 0.3 }, "p/m"), usage }),
      pricing: async () => rates,
      now: () => NOW,
      logger: logger().log,
    });
    const two = await classifyPendingStories(one, one.userStories, cfg({ model: "p/m", fallbackLevel: 3 }), {
      classify: async () => {
        throw new Error("must not be called");
      },
      pricing: async () => undefined,
      now: () => NOW,
      logger: logger().log,
    });
    expect(two.userStories[0].classifierDecision).toMatchObject({ usage, costUsd: expect.any(Number) });
  });
});

describe("step deadline", () => {
  /** timeoutMs 1000 x 1 model x 2 + 30s margin */
  const DEADLINE_MS = 32_000;
  const stories = (n: number) => Array.from({ length: n }, (_, i) => makeStory({ id: `S${i}` }));

  test("stories not finished at the deadline get no decision; finished ones keep theirs", async () => {
    const clock = makeFakeClock();
    const prd = makePRD({ userStories: stories(6) });
    const l = logger();
    const classify = (s: UserStory): Promise<StoryClassification> =>
      s.id === "S0" || s.id === "S1" ? Promise.resolve(answered()) : new Promise(() => {});
    let done = false;
    const run = classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify,
      timers: fakeTimers(clock),
      now: () => NOW,
      logger: l.log,
    }).then((out) => {
      done = true;
      return out;
    });
    await clock.advance(DEADLINE_MS - 1);
    expect(done).toBe(false);
    await clock.advance(1);
    const out = await run;
    expect(out.userStories.map((s) => s.classifierDecision !== undefined)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(l.warn.mock.calls.some((c) => String(c[1]).includes("deadline"))).toBe(true);
  });

  test("the deadline timer is cleared when classification finishes in time", async () => {
    const clock = makeFakeClock();
    const prd = makePRD({ userStories: stories(3) });
    await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      timers: fakeTimers(clock),
      now: () => NOW,
      logger: logger().log,
    });
    expect(clock.pending()).toBe(0);
  });

  test("the deadline grows with the configured model list", async () => {
    const clock = makeFakeClock();
    const prd = makePRD({ userStories: stories(1) });
    let done = false;
    const run = classifyPendingStories(prd, prd.userStories, cfg({ model: ["a/1", "a/2"] }), {
      classify: () => new Promise(() => {}),
      timers: fakeTimers(clock),
      now: () => NOW,
      logger: logger().log,
    }).then(() => {
      done = true;
    });
    await clock.advance(DEADLINE_MS);
    expect(done).toBe(false);
    await clock.advance(2000);
    await run;
    expect(done).toBe(true);
  });
});

describe("classifier default pricing source", () => {
  test("without deps.pricing, cost comes from the classifier catalog, not the chat catalog", async () => {
    const original = { ..._catalogDeps };
    const priced: string[] = [];
    let chatCatalogLoads = 0;
    _catalogDeps.classifierModel = async (provider, id) => {
      priced.push(`${provider}|${id}`);
      return { pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
    };
    _catalogDeps.loadProviders = async () => {
      chatCatalogLoads++;
      return [];
    };
    try {
      const prd = makePRD({ userStories: [routed()] });
      const out = await classifyPendingStories(
        prd,
        prd.userStories,
        cfg({ model: "openrouter/~typesafe/jev-latest" }),
        {
          classify: async () => ({
            ...answered(0.9, {}, "openrouter/~typesafe/jev-latest"),
            usage: { inputTokens: 100, outputTokens: 10 },
          }),
          now: () => NOW,
          logger: logger().log,
        },
      );
      expect(out.userStories[0].classifierDecision?.costUsd).toBeCloseTo(0.00012, 10);
      expect(priced).toEqual(["openrouter|~typesafe/jev-latest"]);
      expect(chatCatalogLoads).toBe(0);
    } finally {
      Object.assign(_catalogDeps, original);
    }
  });
});

describe("classifier onAsked", () => {
  test("reports only stories sent to the model, not kept or recomputed ones", async () => {
    const config = cfg({ model: "m" });
    assertDefined(config.routing.classifier, "classifier config");
    const settings = decisionSettings(config.routing.classifier);
    const kept = routed({
      id: "US-001",
      classifierDecision: {
        mode: "shadow",
        level: 1,
        complexity: "simple",
        settings,
        decidedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const fresh = routed({ id: "US-002" });
    const prd = makePRD({ userStories: [kept, fresh] });
    const asked: string[] = [];
    await classifyPendingStories(prd, prd.userStories, config, {
      classify: async () => ({ ...answered(), usage: { inputTokens: 1, outputTokens: 1 } }),
      pricing: async () => undefined,
      onAsked: (story, d) => void asked.push(`${story.id}:${d.usage?.inputTokens}`),
      now: () => NOW,
      logger: logger().log,
    });
    expect(asked).toEqual(["US-002:1"]);
  });
});
