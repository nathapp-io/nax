/**
 * Routing stage: in classifier apply mode the decision's rung sets the story's starting tier.
 * Shadow, fallback and escalated stories route exactly as before.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { assertDefined, makeNaxConfig, makeStory, makeTestContext, withWarnSpy } from "@test/helpers";
import { resolveDefaultAgent } from "@/agents";
import type { NaxConfig } from "@/config";
import { _routingDeps, routingStage } from "@/pipeline/stages/routing";
import type { PipelineContext } from "@/pipeline/types";
import type { ClassifierDecision, UserStory } from "@/prd";
import { decisionSettings } from "@/routing/classifier/settings";

const WORKDIR = `/tmp/nax-routing-classifier-apply-test-${randomUUID()}`;

type Classifier = NonNullable<NaxConfig["routing"]["classifier"]>;

const LADDER = [
  { tier: "fast", attempts: 2, agent: "claude" },
  { tier: "balanced", attempts: 2, agent: "claude" },
  { tier: "powerful", attempts: 1, agent: "claude" },
];

function applyTestConfig(
  options: { mode?: Classifier["mode"]; precedence?: Classifier["precedence"]; ladder?: boolean } = {},
) {
  const { mode = "apply", precedence, ladder = true } = options;
  return makeNaxConfig({
    tdd: { greenfieldDetection: false },
    routing: {
      agents: { profiles: [] },
      classifier: { mode, model: "m-a", ...(precedence !== undefined && { precedence }) },
    },
    autoMode: {
      complexityRouting: { simple: "fast", medium: "fast", complex: "powerful", expert: "powerful" },
      ...(ladder && { escalation: { enabled: true, tierOrder: LADDER } }),
    },
  });
}

function makeDecision(config: NaxConfig, overrides: Partial<ClassifierDecision> = {}): ClassifierDecision {
  const cc = config.routing.classifier;
  assertDefined(cc, "classifier config");
  return {
    mode: cc.mode === "apply" ? "apply" : "shadow",
    model: "m-a",
    level: 2,
    complexity: "medium",
    rung: { tier: "balanced", agent: "claude" },
    settings: decisionSettings(cc),
    decidedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeCtx(story: UserStory, config: NaxConfig): PipelineContext {
  return makeTestContext({
    config,
    story,
    stories: [story],
    workdir: WORKDIR,
    projectDir: WORKDIR,
    prdPath: `${WORKDIR}/nax/prd.json`,
  });
}

function plannedMedium(routing: Partial<NonNullable<UserStory["routing"]>> = {}): NonNullable<UserStory["routing"]> {
  return { complexity: "medium", testStrategy: "test-after", reasoning: "", ...routing };
}

describe("routingStage: classifier apply", () => {
  const orig = { ..._routingDeps };

  afterEach(() => {
    Object.assign(_routingDeps, orig);
  });

  function stubDeps(): void {
    _routingDeps.resolveRouting = () =>
      Promise.resolve({
        complexity: "medium" as const,
        modelTier: "fast" as const,
        testStrategy: "test-after" as const,
        reasoning: "keyword",
      });
    _routingDeps.isGreenfieldStory = () => Promise.resolve(false);
    _routingDeps.savePRD = () => Promise.resolve();
  }

  async function route(story: UserStory, config: NaxConfig): Promise<PipelineContext> {
    stubDeps();
    const ctx = makeCtx(story, config);
    await routingStage.execute(ctx);
    return ctx;
  }

  test("apply: a planned-medium story with a level-2 decision starts on balanced", async () => {
    const config = applyTestConfig();
    const ctx = await route(makeStory({ routing: plannedMedium(), classifierDecision: makeDecision(config) }), config);

    expect(ctx.story.routing?.modelTier).toBe("balanced");
    expect(ctx.story.routing?.tierSource).toBe("classifier");
    expect(ctx.story.routing?.complexity).toBe("medium");
    expect(ctx.story.routing?.initialModelTier).toBe("balanced");
    expect(ctx.story.routing?.agent).toBe("claude");
  });

  test("shadow: the same story starts on the complexity tier (fast) and gets no tierSource", async () => {
    const config = applyTestConfig({ mode: "shadow" });
    const ctx = await route(makeStory({ routing: plannedMedium(), classifierDecision: makeDecision(config) }), config);

    expect(ctx.story.routing?.modelTier).toBe("fast");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
    expect("tierSource" in (ctx.story.routing ?? {})).toBe(false);
  });

  test("apply with a fallback decision routes like shadow", async () => {
    const config = applyTestConfig();
    const decision = makeDecision(config, { fallback: "timeout" });
    const ctx = await route(makeStory({ routing: plannedMedium(), classifierDecision: decision }), config);

    expect(ctx.story.routing?.modelTier).toBe("fast");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
  });

  test("apply: an escalated story keeps its escalated tier and agent", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      escalations: [{ fromTier: "fast", toTier: "powerful", reason: "budget", timestamp: new Date().toISOString() }],
      routing: plannedMedium({ modelTier: "powerful", agent: "codex" }),
      classifierDecision: makeDecision(config, { rung: { tier: "fast", agent: "claude" } }),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.modelTier).toBe("powerful");
    expect(ctx.story.routing?.agent).toBe("codex");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
  });

  test("apply: a rung with no agent writes the default agent", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      routing: plannedMedium(),
      classifierDecision: makeDecision(config, { rung: { tier: "balanced" } }),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.agent).toBe(resolveDefaultAgent(config));
  });

  test("apply: a story first routed in shadow gets no tierSource", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      routing: plannedMedium({ modelTier: "fast", initialModelTier: "fast" }),
      classifierDecision: makeDecision(config),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.modelTier).toBe("balanced"); // the classifier rung was applied
    expect(ctx.story.routing?.initialModelTier).toBe("fast");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
  });

  test("apply: a persisted higher tier keeps the story there and writes no tierSource", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      routing: plannedMedium({ modelTier: "powerful" }),
      classifierDecision: makeDecision(config),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.modelTier).toBe("powerful");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
  });

  test("apply: an existing tierSource is kept on a later route", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      routing: plannedMedium({ modelTier: "fast", initialModelTier: "balanced", tierSource: "classifier" }),
      classifierDecision: makeDecision(config),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.modelTier).toBe("balanced"); // the classifier rung was applied
    expect(ctx.story.routing?.tierSource).toBe("classifier");
  });

  test("apply: the classifier rung replaces a planner profile tier", async () => {
    const config = applyTestConfig();
    const story = makeStory({
      routing: plannedMedium({ profileModelTier: "powerful" }),
      classifierDecision: makeDecision(config),
    });

    await withWarnSpy(async (warnSpy) => {
      const ctx = await route(story, config);

      expect(ctx.story.routing?.modelTier).toBe("balanced");
      expect(warnSpy.mock.calls.some((c) => String(c[1]).includes("Profile targets a rung not on tierOrder"))).toBe(
        false,
      );
    });
  });

  test("apply + precedence plan: the planner profile tier wins", async () => {
    const config = applyTestConfig({ precedence: "plan" });
    const story = makeStory({
      routing: plannedMedium({ profileModelTier: "powerful" }),
      classifierDecision: makeDecision(config),
    });
    const ctx = await route(story, config);

    expect(ctx.story.routing?.modelTier).toBe("powerful");
    expect(ctx.story.routing?.tierSource).toBeUndefined();
  });

  test("apply with no tierOrder (complexityRouting only) starts on the rung and logs no unknown-previous-tier warning", async () => {
    const config = applyTestConfig({ ladder: false });
    const story = makeStory({ routing: plannedMedium(), classifierDecision: makeDecision(config) });

    await withWarnSpy(async (warnSpy) => {
      const ctx = await route(story, config);

      expect(ctx.story.routing?.modelTier).toBe("balanced");
      expect(warnSpy.mock.calls.some((c) => String(c[1]).includes("unknown previousTier"))).toBe(false);
    });
  });
});
