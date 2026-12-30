import { describe, expect, test } from "bun:test";
import { makeNaxConfig, makePRD, makeStory } from "@test/helpers";
import type { NaxConfig } from "@/config";
import { classifyPendingStories } from "@/routing/classifier";
import type { StoryClassification } from "@/routing/classifier/client";

const NOW = new Date("2026-12-21T00:00:00.000Z");
const LATER = new Date("2026-12-22T00:00:00.000Z");

/** An easy story by the model's answers: level 1 unless a floor lifts it. */
const easy: StoryClassification = {
  status: "answered",
  model: "m",
  answers: {
    difficulty: 0.3,
    config_or_rename: 0,
    new_subsystem: 0,
    security_critical: 0,
    novel_algorithm: 0,
    convention_heavy: 0,
  },
  confidence: 0.9,
  latencyMs: 5,
};

function cfg(floorAcCount?: number): NaxConfig {
  return makeNaxConfig({
    agent: { default: "claude" },
    autoMode: {
      complexityRouting: {},
      escalation: {
        enabled: true,
        tierOrder: [
          { tier: "fast", agent: "claude", attempts: 1 },
          { tier: "balanced", agent: "claude", attempts: 1 },
          { tier: "powerful", agent: "claude", attempts: 1 },
        ],
      },
    },
    routing: {
      agents: { profiles: [] },
      classifier: {
        mode: "shadow",
        model: "m",
        timeoutMs: 1000,
        minConfidence: 0.5,
        fallbackLevel: 2,
        floorFlags: ["novel_algorithm"],
        ...(floorAcCount !== undefined ? { floorAcCount } : {}),
        thresholds: { level2At: 1, level3At: 2 },
      },
    },
  });
}

const criteria = (n: number) => Array.from({ length: n }, (_, i) => `criterion ${i + 1}`);
const story = (id: string, acs: number) =>
  makeStory({
    id,
    acceptanceCriteria: criteria(acs),
    routing: { complexity: "medium", testStrategy: "test-after", reasoning: "r" },
  });

describe("routing.classifier.floorAcCount", () => {
  test("keeps a story with at least that many acceptance criteria off level 1", async () => {
    const prd = makePRD({ userStories: [story("BIG", 10), story("SMALL", 9)] });
    const run = (floorAcCount?: number) =>
      classifyPendingStories(prd, prd.userStories, cfg(floorAcCount), { classify: async () => easy, now: () => NOW });

    const off = await run();
    expect(off.userStories.map((s) => s.classifierDecision?.level)).toEqual([1, 1]);
    expect(off.userStories[0].classifierDecision?.settings).not.toHaveProperty("floorAcCount");

    const on = await run(10);
    expect(on.userStories[0].classifierDecision).toMatchObject({
      level: 2,
      complexity: "medium",
      override: "ac-floor",
      rung: { tier: "balanced" },
      settings: { floorAcCount: 10 },
    });
    expect(on.userStories[1].classifierDecision).toMatchObject({ level: 1, rung: { tier: "fast" } });
  });

  test("a changed floorAcCount re-derives the level from the stored answers with no model call", async () => {
    const prd = makePRD({ userStories: [story("A", 12)] });
    const first = await classifyPendingStories(prd, prd.userStories, cfg(), {
      classify: async () => easy,
      now: () => NOW,
    });
    expect(first.userStories[0].classifierDecision).toMatchObject({ level: 1 });

    const calls: string[] = [];
    const second = await classifyPendingStories(first, first.userStories, cfg(10), {
      classify: async (s) => {
        calls.push(s.id);
        return easy;
      },
      now: () => LATER,
    });
    expect(calls).toEqual([]);
    expect(second.userStories[0].classifierDecision).toMatchObject({
      level: 2,
      override: "ac-floor",
      decidedAt: LATER.toISOString(),
      settings: { floorAcCount: 10 },
    });
    expect(second.userStories[0].classifierDecision?.answers).toEqual(first.userStories[0].classifierDecision?.answers);

    const third = await classifyPendingStories(second, second.userStories, cfg(10), {
      classify: async (s) => {
        calls.push(s.id);
        return easy;
      },
      now: () => LATER,
    });
    expect(third).toBe(second);
    expect(calls).toEqual([]);

    const unset = await classifyPendingStories(third, third.userStories, cfg(), {
      classify: async (s) => {
        calls.push(s.id);
        return easy;
      },
      now: () => LATER,
    });
    expect(calls).toEqual([]);
    expect(unset.userStories[0].classifierDecision?.level).toBe(1);
    expect(unset.userStories[0].classifierDecision).not.toHaveProperty("override");
  });

  test("a fallback decision records fallbackLevel as it is: the floor acts on confident answers only", async () => {
    const prd = makePRD({ userStories: [story("BIG", 12)] });
    const out = await classifyPendingStories(prd, prd.userStories, cfg(10), {
      classify: async () => ({ ...easy, confidence: 0.1 }),
      now: () => NOW,
    });
    expect(out.userStories[0].classifierDecision).toMatchObject({ level: 2, fallback: "low-confidence" });
    expect(out.userStories[0].classifierDecision).not.toHaveProperty("override");
  });
});
