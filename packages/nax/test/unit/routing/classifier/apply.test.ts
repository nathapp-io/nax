import { describe, expect, test } from "bun:test";
import { makeNaxConfig, makeStory } from "@test/helpers";
import type { NaxConfig } from "@/config";
import type { ClassifierDecision, UserStory } from "@/prd";
import { classifierStartingRung } from "@/routing/classifier/apply";
import { decisionSettings } from "@/routing/classifier/settings";

type Classifier = NonNullable<NaxConfig["routing"]["classifier"]>;

function cfg(overrides: Partial<Classifier> = {}): NaxConfig {
  return makeNaxConfig({
    routing: { agents: { profiles: [] }, classifier: { mode: "apply", model: "m-a", ...overrides } },
  });
}

function classifierOf(config: NaxConfig): Classifier {
  const cc = config.routing.classifier;
  if (cc === undefined) throw new Error("classifier config missing");
  return cc;
}

function decision(config: NaxConfig, overrides: Partial<ClassifierDecision> = {}): ClassifierDecision {
  return {
    mode: "apply",
    model: "m-a",
    level: 2,
    complexity: "medium",
    rung: { tier: "balanced", agent: "claude" },
    settings: decisionSettings(classifierOf(config)),
    decidedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const storyWith = (d: ClassifierDecision, extra: Partial<UserStory> = {}): UserStory =>
  makeStory({ classifierDecision: d, ...extra });

describe("classifierStartingRung", () => {
  test("returns the decision's rung in apply mode", () => {
    const config = cfg();
    expect(classifierStartingRung(storyWith(decision(config)), config)).toEqual({ tier: "balanced", agent: "claude" });
  });

  test("a shadow-mode decision under an apply config still returns its rung", () => {
    const config = cfg();
    const story = storyWith(decision(config, { mode: "shadow" }));
    expect(classifierStartingRung(story, config)).toEqual({ tier: "balanced", agent: "claude" });
  });

  test("shadow and off modes return undefined", () => {
    for (const mode of ["shadow", "off"] as const) {
      const config = cfg({ mode });
      expect(classifierStartingRung(storyWith(decision(config)), config)).toBeUndefined();
    }
  });

  test("a story without a decision returns undefined", () => {
    expect(classifierStartingRung(makeStory(), cfg())).toBeUndefined();
  });

  test.each(["no-model", "timeout", "low-confidence", "empty-ladder", "provider"] as const)(
    "fallback %s returns undefined",
    (fallback) => {
      const config = cfg();
      expect(classifierStartingRung(storyWith(decision(config, { fallback })), config)).toBeUndefined();
    },
  );

  test("a decision without a rung returns undefined", () => {
    const config = cfg();
    expect(classifierStartingRung(storyWith(decision(config, { rung: undefined })), config)).toBeUndefined();
  });

  test("a decision without settings returns undefined", () => {
    const config = cfg();
    expect(classifierStartingRung(storyWith(decision(config, { settings: undefined })), config)).toBeUndefined();
  });

  const changes: Array<[string, Partial<Classifier>]> = [
    ["thresholds", { thresholds: { level2At: 1.5, level3At: 2.5 } }],
    ["floor flags", { floorFlags: ["security_critical"] }],
    ["acceptance-criteria floor", { floorAcCount: 10 }],
    ["model list", { model: ["m-a", "m-b"] }],
  ];
  test.each(changes)("changed %s returns undefined", (_name, change) => {
    const stored = decision(cfg());
    expect(classifierStartingRung(storyWith(stored), cfg(change))).toBeUndefined();
  });

  test("precedence plan keeps a planner profile pick", () => {
    const config = cfg({ precedence: "plan" });
    const d = decision(config);
    const picked = storyWith(d, {
      routing: { complexity: "medium", testStrategy: "test-after", reasoning: "", profileModelTier: "powerful" },
    });
    expect(classifierStartingRung(picked, config)).toBeUndefined();
    expect(classifierStartingRung(storyWith(d), config)).toEqual({ tier: "balanced", agent: "claude" });
  });

  test("precedence classifier ignores a planner profile pick", () => {
    const config = cfg({ precedence: "classifier" });
    const story = storyWith(decision(config), {
      routing: { complexity: "medium", testStrategy: "test-after", reasoning: "", profileModelTier: "powerful" },
    });
    expect(classifierStartingRung(story, config)).toEqual({ tier: "balanced", agent: "claude" });
  });

  test("the returned rung is a copy", () => {
    const config = cfg();
    const story = storyWith(decision(config));
    const start = classifierStartingRung(story, config);
    expect(start).toBeDefined();
    if (start) start.tier = "powerful";
    expect(story.classifierDecision?.rung?.tier).toBe("balanced");
  });
});
