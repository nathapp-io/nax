import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePRD, makeStory } from "@test/helpers";
import type { NaxConfig } from "@/config";
import type { Logger } from "@/logger";
import type { PRD, StoryRouting, UserStory } from "@/prd";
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
const answered = (confidence = 0.9, a: Partial<StoryAnswers> = {}): StoryClassification => ({
  status: "answered",
  answers: { ...answers, ...a },
  confidence,
  latencyMs: 5,
});

function cfg(opts: { mode?: string; model?: string; empty?: boolean; profiles?: unknown[] } = {}): NaxConfig {
  const tierOrder = opts.empty
    ? []
    : [
        { tier: "fast", agent: "claude", attempts: 1 },
        { tier: "balanced", agent: "claude", attempts: 1 },
        { tier: "powerful", agent: "claude", attempts: 1 },
      ];
  return {
    agent: { default: "claude" },
    autoMode: { complexityRouting: {}, escalation: { enabled: true, tierOrder } },
    routing: {
      agents: { profiles: opts.profiles ?? [] },
      classifier: {
        mode: opts.mode ?? "shadow",
        ...(opts.model ? { model: opts.model } : {}),
        timeoutMs: 1000,
        minConfidence: 0.5,
        fallbackLevel: 2,
        thresholds: { level2At: 1, level3At: 2 },
      },
    },
  } as unknown as NaxConfig;
}

function logger() {
  const info = mock((..._a: unknown[]) => {});
  const warn = mock((..._a: unknown[]) => {});
  return { info, warn, log: { info, warn, debug() {}, error() {} } as unknown as Logger };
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
    const d = out.userStories[0].routing?.classifierDecision;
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

  test("existing decision and escalated stories are skipped", async () => {
    const decision = { mode: "shadow", level: 3, complexity: "complex", decidedAt: "x" } as const;
    const s1 = routed({ id: "A", routing: { ...(routed().routing as StoryRouting), classifierDecision: decision } });
    const s2 = routed({
      id: "B",
      escalations: [{ fromTier: "fast", toTier: "balanced", reason: "r", timestamp: "t" }],
    });
    const prd = makePRD({ userStories: [s1, s2] });
    const classify = mock(async () => answered());
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(classify).not.toHaveBeenCalled();
    expect(out.userStories[0].routing?.classifierDecision).toEqual(decision);
    expect(out.userStories[1].routing?.classifierDecision).toBeUndefined();
  });

  test("a timeout falls back to the fallback level and later stories still run", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    let n = 0;
    const classify = async (): Promise<StoryClassification> =>
      n++ === 0 ? { status: "unavailable", error: "timeout", latencyMs: 1 } : answered(0.9, { difficulty: 2.5 });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), { classify, now: () => NOW });
    expect(out.userStories[0].routing?.classifierDecision).toMatchObject({ level: 2, fallback: "timeout" });
    expect(out.userStories[1].routing?.classifierDecision).toMatchObject({ level: 3 });
    expect(out.userStories[1].routing?.classifierDecision?.fallback).toBeUndefined();
  });

  test("low confidence uses fallback level and keeps answers", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(0.3, { difficulty: 2.8 }),
      now: () => NOW,
    });
    const d = out.userStories[0].routing?.classifierDecision;
    expect(d).toMatchObject({ level: 2, fallback: "low-confidence", confidence: 0.3 });
    expect(d?.answers?.difficulty).toBe(2.8);
  });

  test("no model: one warn, every story falls back to no-model", async () => {
    const prd = makePRD({ userStories: [makeStory({ id: "A" }), makeStory({ id: "B" })] });
    const l = logger();
    const out = await classifyPendingStories(prd, prd.userStories, cfg(), { now: () => NOW, logger: l.log });
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(String(l.warn.mock.calls[0][1])).toContain("routing.classifier.model is not set");
    for (const s of out.userStories) expect(s.routing?.classifierDecision?.fallback).toBe("no-model");
  });

  test("empty ladder omits rung and records empty-ladder", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m", empty: true }), {
      classify: async () => answered(),
      now: () => NOW,
    });
    const d = out.userStories[0].routing?.classifierDecision;
    expect(d?.fallback).toBe("empty-ladder");
    expect(d && "rung" in d).toBe(false);
  });

  test("classifier fallback wins over empty-ladder", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m", empty: true }), {
      classify: async () => ({ status: "unavailable", error: "provider", latencyMs: 1 }),
      now: () => NOW,
    });
    expect(out.userStories[0].routing?.classifierDecision?.fallback).toBe("provider");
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
    const { classifierDecision: _d, ...rest } = out.userStories[0].routing as StoryRouting;
    expect(rest).toEqual(story.routing as StoryRouting);
  });

  test("expert planned complexity counts as level 3", async () => {
    const prd = makePRD({
      userStories: [routed({ routing: { ...(routed().routing as StoryRouting), complexity: "expert" } })],
    });
    const l = logger();
    await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(0.9, { difficulty: 2.8 }),
      now: () => NOW,
      logger: l.log,
    });
    expect((l.info.mock.calls[0][2] as Record<string, unknown>).agreesWithPlan).toBe(true);
  });

  test("a story with no routing gets only classifierDecision", async () => {
    const prd = makePRD({ userStories: [makeStory()] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg({ model: "m" }), {
      classify: async () => answered(),
      now: () => NOW,
    });
    expect(Object.keys(out.userStories[0].routing ?? {})).toEqual(["classifierDecision"]);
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
      expect(loaded.userStories[0].routing?.classifierDecision).toEqual(out.userStories[0].routing?.classifierDecision);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
