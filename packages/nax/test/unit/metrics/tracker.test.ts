/**
 * Metrics Tracker — RRP-002: initialComplexity in StoryMetrics
 *
 * AC-4: StoryMetrics gains initialComplexity?: string field
 * AC-5: collectStoryMetrics() reads story.routing.initialComplexity,
 *       falls back to routing.complexity for backward compat
 *
 * Also absorbs collectBatchMetrics agent-swap attribution
 * (nax#1709): nax#1711 wired the run-scoped runtime.agentFallbacks store
 * into the sequential success path, the failure back-fill and the parallel
 * path; batch execution read none of it, so a swap while a batch ran was
 * recorded by callOp and then discarded. callOp keys hops by ctx.story.id, so
 * in a batch the lead story carries the hops and the siblings carry none —
 * that under-attributes per story but counts every hop exactly once at run
 * level.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  makePRD as makeBatchPRD,
  makeStory as makeBatchStory,
  makeMockRuntime,
  makeNaxConfig,
  makeTestContext,
} from "@test/helpers";
import type { AgentFallbackRecord } from "@/agents/manager-types";
import { calculateAggregateMetrics, deriveRunFallbackAggregates } from "@/metrics/aggregator";
import { collectBatchMetrics, collectStoryMetrics } from "@/metrics/tracker";
import type { RunMetrics } from "@/metrics/types";
import type { PipelineContext } from "@/pipeline/types";
import type { PRD, UserStory } from "@/prd";
import type { StoryRouting } from "@/prd/types";
import { CostAggregator } from "@/runtime/cost-aggregator";

// VerifyResult inlined after orchestrator-types.ts deletion (issue #1116).
interface VerifyResult {
  success: boolean;
  status: string;
  storyId: string;
  strategy: string;
  passCount: number;
  failCount: number;
  totalCount: number;
  failures: unknown[];
  durationMs: number;
  countsTowardEscalation: boolean;
  scopeTestFallback?: boolean;
}

const WORKDIR = `/tmp/nax-tracker-test-${randomUUID()}`;
const BATCH_WORKDIR = `/tmp/nax-test-batch-fallback-${randomUUID()}`;
const STORY_START_TIME = "2026-08-26T10:00:00.000Z";

// Students: put helpers in this file (do not import from ../../helpers)
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeStory(overrides?: Partial<UserStory>): UserStory {
  return {
    id: "US-001",
    title: "Test Story",
    description: "Test description",
    acceptanceCriteria: [],
    tags: [],
    dependencies: [],
    status: "passed",
    passes: true,
    escalations: [],
    attempts: 1,
    ...overrides,
  };
}

function makePRD(story: UserStory): PRD {
  return {
    project: "test-project",
    feature: "test-feature",
    branchName: "feat/test",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    userStories: [story],
  };
}

function makeCtx(
  story: UserStory,
  routingOverrides?: Partial<PipelineContext["routing"]>,
  verifyResult?: VerifyResult,
): PipelineContext {
  const ctx = makeTestContext({
    config: makeNaxConfig(),
    prd: makePRD(story),
    story,
    stories: [story],
    routing: {
      complexity: "medium",
      modelTier: "balanced",
      testStrategy: "test-after",
      reasoning: "test",
      ...routingOverrides,
    },
    workdir: WORKDIR,
  });
  return Object.assign(ctx, {
    agentResult: {
      success: true,
      output: "",
      estimatedCostUsd: 0.01,
      durationMs: 5000,
    },
    verifyResult,
    runtime: makeMockRuntime(),
  });
}

// ---------------------------------------------------------------------------
// AC-5: collectStoryMetrics reads initialComplexity from story.routing
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - tierSource", () => {
  test("story metrics carry tierSource from routing", async () => {
    const routing: StoryRouting = {
      complexity: "medium",
      testStrategy: "test-after",
      reasoning: "test",
      tierSource: "classifier",
    };
    const ctx = makeCtx(makeStory({ routing }), { complexity: "medium" });
    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());
    expect(metrics.tierSource).toBe("classifier");
  });

  test("absent tierSource stays absent", async () => {
    const routing: StoryRouting = { complexity: "medium", testStrategy: "test-after", reasoning: "test" };
    const ctx = makeCtx(makeStory({ routing }), { complexity: "medium" });
    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());
    expect("tierSource" in metrics).toBe(false);
  });
});

describe("collectStoryMetrics - initialComplexity field", () => {
  test("includes initialComplexity from story.routing.initialComplexity", async () => {
    const routing: StoryRouting = {
      complexity: "medium",
      initialComplexity: "simple", // original prediction before potential escalation
      testStrategy: "test-after",
      reasoning: "test",
    };
    const story = makeStory({ routing });
    const ctx = makeCtx(story, { complexity: "medium" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.initialComplexity).toBe("simple");
  });

  test("initialComplexity differs from complexity when story was escalated", async () => {
    const routing: StoryRouting = {
      complexity: "medium", // complexity as classified
      initialComplexity: "simple", // original first-classify prediction
      modelTier: "powerful", // escalated tier
      testStrategy: "three-session-tdd",
      reasoning: "escalated",
    };
    const story = makeStory({
      routing,
      escalations: [
        {
          fromTier: "balanced",
          toTier: "powerful",
          reason: "test failure",
          timestamp: new Date().toISOString(),
        },
      ],
      attempts: 2,
    });
    const ctx = makeCtx(story, { complexity: "medium", modelTier: "balanced" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.initialComplexity).toBe("simple");
    // complexity field unchanged (backward compat)
    expect(metrics.complexity).toBe("medium");
  });

  test("falls back to routing.complexity when story.routing.initialComplexity is absent", async () => {
    // Backward compat: story.routing exists but has no initialComplexity
    const routing: StoryRouting = {
      complexity: "complex",
      testStrategy: "three-session-tdd",
      reasoning: "legacy routing",
      // no initialComplexity
    };
    const story = makeStory({ routing });
    const ctx = makeCtx(story, { complexity: "complex" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.initialComplexity).toBe("complex");
  });

  test("falls back to routing.complexity when story.routing is undefined", async () => {
    const story = makeStory({ routing: undefined });
    const ctx = makeCtx(story, { complexity: "simple" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.initialComplexity).toBe("simple");
  });
});

// ---------------------------------------------------------------------------
// AC-4: StoryMetrics type has initialComplexity?: string
// ---------------------------------------------------------------------------

describe("StoryMetrics type - initialComplexity field", () => {
  test("StoryMetrics includes initialComplexity field", async () => {
    const routing: StoryRouting = {
      complexity: "medium",
      initialComplexity: "simple",
      testStrategy: "test-after",
      reasoning: "test",
    };
    const story = makeStory({ routing });
    const ctx = makeCtx(story, { complexity: "medium" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    // TypeScript will error at compile time if initialComplexity is not on StoryMetrics
    expect("initialComplexity" in metrics).toBe(true);
  });

  test("initialComplexity is a string when present", async () => {
    const routing: StoryRouting = {
      complexity: "expert",
      initialComplexity: "expert",
      testStrategy: "three-session-tdd",
      reasoning: "test",
    };
    const story = makeStory({ routing });
    const ctx = makeCtx(story, { complexity: "expert" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(typeof metrics.initialComplexity).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// AC-4: collectStoryMetrics records agentUsed field
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - agentUsed field", () => {
  test("agentUsed is defaultAgent when routing.agent is unset", async () => {
    const story = makeStory();
    const ctx = makeCtx(story, { modelTier: "balanced" });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.agentUsed).toBe("claude");
  });

  test("agentUsed is routing.agent when set", async () => {
    const story = makeStory();
    const ctx = makeCtx(story, { modelTier: "fast", agent: "codex" } as Partial<PipelineContext["routing"]>);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.agentUsed).toBe("codex");
  });

  test("agentUsed field exists on StoryMetrics", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect("agentUsed" in metrics).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC-7: collectStoryMetrics reads ctx.agentResult.tokenUsage and sets tokens
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - tokenUsage field", () => {
  test("uses all attributed ledger dispatches, including cache tokens", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);
    const costAggregator = new CostAggregator("run", "/tmp/drain");
    costAggregator.record({
      ts: Date.now(),
      runId: "run",
      agentName: "claude",
      model: "model",
      storyId: story.id,
      tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 },
      estimatedCostUsd: 0.01,
      exactCostUsd: 0.01,
      costUsd: 0.01,
      confidence: "exact",
      durationMs: 1,
    });
    costAggregator.record({
      ts: Date.now(),
      runId: "run",
      agentName: "claude",
      model: "model",
      storyId: story.id,
      tokens: { input: 20, output: 7, cacheRead: 200, cacheWrite: 30 },
      estimatedCostUsd: 0.02,
      exactCostUsd: 0.02,
      costUsd: 0.02,
      confidence: "exact",
      durationMs: 1,
    });
    Object.assign(ctx.runtime, { costAggregator });
    ctx.agentResult = {
      success: true,
      output: "",
      exitCode: 0,
      rateLimited: false,
      estimatedCostUsd: 0.01,
      durationMs: 1,
      tokenUsage: { inputTokens: 1, outputTokens: 1 },
    };

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.cost).toBeCloseTo(0.03);
    expect(metrics.tokens).toMatchObject({
      inputTokens: 30,
      outputTokens: 12,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 50,
    });
  });

  test("omits tokens when an attributed dispatch has no usage", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);
    const costAggregator = new CostAggregator("run", "/tmp/drain");
    costAggregator.record({
      ts: Date.now(),
      runId: "run",
      agentName: "claude",
      model: "model",
      storyId: story.id,
      tokens: { input: 10, output: 5 },
      estimatedCostUsd: 0.01,
      exactCostUsd: 0.01,
      costUsd: 0.01,
      confidence: "exact",
      durationMs: 1,
    });
    costAggregator.record({
      ts: Date.now(),
      runId: "run",
      agentName: "claude",
      model: "model",
      storyId: story.id,
      estimatedCostUsd: 0.01,
      exactCostUsd: 0.01,
      costUsd: 0.01,
      confidence: "exact",
      durationMs: 1,
    });
    Object.assign(ctx.runtime, { costAggregator });

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.cost).toBeCloseTo(0.02);
    expect(metrics.tokens).toBeUndefined();
  });

  test("storyMetrics.tokens is undefined when ctx.agentResult.tokenUsage is undefined", async () => {
    const story = makeStory();
    const ctx = makeCtx(story, { modelTier: "balanced" });
    ctx.agentResult = {
      success: true,
      output: "",
      exitCode: 0,
      rateLimited: false,
      estimatedCostUsd: 0.01,
      durationMs: 5000,
    };

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.tokens).toBeUndefined();
  });
});

describe("collectBatchMetrics - token attribution", () => {
  test("evenly allocates the same ledger token population as batch cost", () => {
    const lead = makeStory();
    const sibling = makeStory({ id: "US-002" });
    const ctx = makeCtx(lead);
    ctx.stories = [lead, sibling];
    const costAggregator = new CostAggregator("run", "/tmp/drain");
    costAggregator.record({
      ts: Date.now(),
      runId: "run",
      agentName: "claude",
      model: "model",
      storyId: lead.id,
      tokens: { input: 20, output: 10, cacheRead: 200, cacheWrite: 40 },
      estimatedCostUsd: 0.02,
      exactCostUsd: 0.02,
      costUsd: 0.02,
      confidence: "exact",
      durationMs: 1,
    });
    Object.assign(ctx.runtime, { costAggregator });

    const metrics = collectBatchMetrics(ctx, new Date().toISOString());

    expect(metrics.map((metric) => metric.cost)).toEqual([0.01, 0.01]);
    for (const metric of metrics) {
      expect(metric.tokens).toMatchObject({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 100,
        cacheCreationInputTokens: 20,
      });
    }
    expect(metrics.map((metric) => metric.tokenAttribution)).toEqual(["even-split", "even-split"]);
  });
});

// ---------------------------------------------------------------------------
// US-002: collectStoryMetrics propagates scopeTestFallback
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - scopeTestFallback field (US-002)", () => {
  test("scopeTestFallback is absent from StoryMetrics when verifyResult does not have it", async () => {
    const story = makeStory();
    const verifyResult: VerifyResult = {
      success: true,
      status: "PASS",
      storyId: story.id,
      strategy: "scoped",
      passCount: 10,
      failCount: 0,
      totalCount: 10,
      failures: [],
      durationMs: 5000,
      countsTowardEscalation: false,
    };
    const ctx = makeCtx(story, {}, verifyResult);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.scopeTestFallback).toBeUndefined();
  });

  test("scopeTestFallback is absent from StoryMetrics when verifyResult is undefined", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.scopeTestFallback).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// AC-41: collectStoryMetrics maps recorded agent-swap hops to StoryMetrics.fallback.
//
// Retargeted for nax#1707. These wrote ctx.agentFallbacks, a field nothing in
// src/ ever assigned — so they exercised the test's own write and passed while
// the metric was never emitted in production. The multi-hop case is kept here;
// the single-hop, empty and absent cases live in the #1707 block below.
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - AC-41 fallback.hops field", () => {
  test("fallback.hops preserves all hop fields across a multi-hop swap chain", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);
    ctx.runtime.agentFallbacks.set(story.id, [
      {
        storyId: "US-001",
        priorAgent: "claude",
        newAgent: "codex",
        outcome: "fail-service-down",
        category: "availability",
        hop: 1,
        timestamp: "2026-08-25T00:00:00.000Z",
        costUsd: 0,
      },
      {
        storyId: "US-001",
        priorAgent: "codex",
        newAgent: "opencode",
        outcome: "fail-rate-limit",
        category: "availability",
        hop: 2,
        timestamp: "2026-08-25T00:00:01.000Z",
        costUsd: 1.5,
      },
    ]);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.fallback?.hops).toHaveLength(2);
    expect(metrics.fallback?.hops[0].priorAgent).toBe("claude");
    expect(metrics.fallback?.hops[0].newAgent).toBe("codex");
    expect(metrics.fallback?.hops[1].hop).toBe(2);
    expect(metrics.fallback?.hops[1].category).toBe("availability");
    expect(metrics.fallback?.hops[1].costUsd).toBe(1.5);
  });
});

// ---------------------------------------------------------------------------
// nax#1707: the hops AgentManager records reach metrics via the run-scoped
// runtime.agentFallbacks store that callOp writes — not via ctx.agentFallbacks
// (which had no writer) nor via ctx.agentResult (which the deleted post-run
// inspection layer rebuilt without them). These assert the store is what
// collectStoryMetrics reads.
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - #1707 agent-swap hops come from the run-scoped store", () => {
  function ctxWithRecordedHops(records: AgentFallbackRecord[]): PipelineContext {
    const story = makeStory();
    const ctx = makeCtx(story);
    if (records.length > 0) ctx.runtime.agentFallbacks.set(story.id, records);
    return ctx;
  }

  test("surfaces hops that callOp recorded on runtime.agentFallbacks", async () => {
    const ctx = ctxWithRecordedHops([
      {
        storyId: "US-001",
        priorAgent: "claude",
        newAgent: "codex",
        hop: 1,
        outcome: "fail-quota",
        category: "availability",
        timestamp: "2026-08-25T00:00:00.000Z",
        costUsd: 0.42,
      },
    ]);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.fallback).toBeDefined();
    expect(metrics.fallback?.hops).toHaveLength(1);
    expect(metrics.fallback?.hops[0]).toEqual({
      storyId: "US-001",
      priorAgent: "claude",
      newAgent: "codex",
      hop: 1,
      outcome: "fail-quota",
      category: "availability",
      costUsd: 0.42,
    });
  });

  test("fills storyId from the story under execution when the record omits it", async () => {
    const ctx = ctxWithRecordedHops([
      {
        priorAgent: "claude",
        newAgent: "codex",
        hop: 1,
        outcome: "fail-rate-limit",
        category: "availability",
        timestamp: "2026-08-25T00:00:00.000Z",
        costUsd: 0,
      },
    ]);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.fallback?.hops[0].storyId).toBe(ctx.story.id);
  });

  test("omits fallback entirely when the agent ran with no swaps", async () => {
    const ctx = ctxWithRecordedHops([]);

    const metrics = await collectStoryMetrics(ctx, new Date().toISOString());

    expect(metrics.fallback).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// collectBatchMetrics — agent-swap hops and crash retries (nax#1709 follow-up)
// ---------------------------------------------------------------------------

function batchCtx(stories: UserStory[]): PipelineContext {
  return Object.assign(
    makeTestContext({
      config: makeNaxConfig(),
      prd: makeBatchPRD({ userStories: stories }),
      story: stories[0],
      stories,
      routing: { complexity: "simple", modelTier: "fast", testStrategy: "test-after", reasoning: "test" },
      workdir: BATCH_WORKDIR,
    }),
    {
      agentResult: { success: true, estimatedCostUsd: 0.01, durationMs: 1000 },
      runtime: makeMockRuntime(),
    },
  );
}

function hop(overrides: Partial<AgentFallbackRecord> = {}): AgentFallbackRecord {
  return {
    storyId: "US-001",
    priorAgent: "codex",
    newAgent: "claude",
    hop: 1,
    outcome: "fail-quota",
    category: "availability",
    timestamp: "2026-08-26T00:00:00.000Z",
    costUsd: 0.05,
    ...overrides,
  };
}

const twoStories = (): UserStory[] => [makeBatchStory({ id: "US-001" }), makeBatchStory({ id: "US-002" })];

describe("collectBatchMetrics - agent-swap hops (nax#1709)", () => {
  test("surfaces hops recorded against the batch's lead story", () => {
    const stories = twoStories();
    const ctx = batchCtx(stories);
    ctx.runtime.agentFallbacks.set("US-001", [
      hop(),
      hop({ hop: 2, priorAgent: "claude", newAgent: "opencode", costUsd: 0.02 }),
    ]);

    const metrics = collectBatchMetrics(ctx, STORY_START_TIME);

    const lead = metrics.find((m) => m.storyId === "US-001");
    expect(lead?.fallback?.hops).toHaveLength(2);
    expect(lead?.fallback?.hops[0].priorAgent).toBe("codex");
    expect(lead?.fallback?.hops[1].costUsd).toBe(0.02);
  });

  test("a sibling with no recorded hops carries no fallback field", () => {
    const stories = twoStories();
    const ctx = batchCtx(stories);
    ctx.runtime.agentFallbacks.set("US-001", [hop()]);

    const metrics = collectBatchMetrics(ctx, STORY_START_TIME);

    expect(metrics.find((m) => m.storyId === "US-002")?.fallback).toBeUndefined();
  });

  test("each hop is counted exactly once by the run-level aggregate", () => {
    const stories = twoStories();
    const ctx = batchCtx(stories);
    ctx.runtime.agentFallbacks.set("US-001", [
      hop(),
      hop({ hop: 2, priorAgent: "claude", newAgent: "opencode", costUsd: 0.02 }),
    ]);

    const aggregate = deriveRunFallbackAggregates(collectBatchMetrics(ctx, STORY_START_TIME));

    expect(aggregate?.totalHops).toBe(2);
    expect(aggregate?.perPair).toEqual({ "codex->claude": 1, "claude->opencode": 1 });
    expect(aggregate?.totalWastedCostUsd).toBeCloseTo(0.07, 5);
  });

  test("hops keyed to a sibling are attributed to that sibling, not the lead", () => {
    const stories = twoStories();
    const ctx = batchCtx(stories);
    ctx.runtime.agentFallbacks.set("US-002", [hop({ storyId: "US-002" })]);

    const metrics = collectBatchMetrics(ctx, STORY_START_TIME);

    expect(metrics.find((m) => m.storyId === "US-001")?.fallback).toBeUndefined();
    expect(metrics.find((m) => m.storyId === "US-002")?.fallback?.hops).toHaveLength(1);
  });

  test("no swaps at all leaves every entry without a fallback field", () => {
    const metrics = collectBatchMetrics(batchCtx(twoStories()), STORY_START_TIME);

    for (const m of metrics) expect(m.fallback).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// US-002: the constant metric keys are gone.
//
// fullSuiteGatePassed, reviewsFailedOpen and runtimeCrashes were constants
// (false, 0, 0) since the pipeline that wrote them was deleted, so a metrics
// row now carries neither the keys nor their values.
// ---------------------------------------------------------------------------

describe("collectStoryMetrics - the constant metric keys are gone (US-002)", () => {
  test("AC-1: a successful story's metric carries none of them", async () => {
    const story = makeStory();
    const ctx = makeCtx(story);

    const metrics = await collectStoryMetrics(ctx, STORY_START_TIME);

    expect("fullSuiteGatePassed" in metrics).toBe(false);
    expect("reviewsFailedOpen" in metrics).toBe(false);
    expect("runtimeCrashes" in metrics).toBe(false);
  });

  test("AC-2: success with no escalations and no prior failures is a first pass", async () => {
    const story = makeStory({ attempts: 1, escalations: [], priorFailures: [] });
    const ctx = makeCtx(story);

    const metrics = await collectStoryMetrics(ctx, STORY_START_TIME);

    expect(metrics.firstPassSuccess).toBe(true);
  });
});

describe("collectStoryMetrics - workflow gate-open success (US-002)", () => {
  test.each([
    { state: "complete-gate-open" as const, success: false, firstPassSuccess: false },
    { state: "complete" as const, success: true, firstPassSuccess: true },
    { state: "complete-with-rulings" as const, success: true, firstPassSuccess: true },
    { state: undefined, success: true, firstPassSuccess: true },
  ])("uses agent success and workflow state for $state", async ({ state, success, firstPassSuccess }) => {
    const story = makeStory({ attempts: 1, escalations: [], priorFailures: [] });
    const ctx = makeCtx(story);
    ctx.workflowEndState = state;

    const metrics = await collectStoryMetrics(ctx, STORY_START_TIME);

    expect(metrics.success).toBe(success);
    expect(metrics.firstPassSuccess).toBe(firstPassSuccess);
  });

  test("pipeline-mode first pass retains escalation and prior-failure exclusions", async () => {
    const story = makeStory({
      priorFailures: [
        { attempt: 1, modelTier: "fast", stage: "verify", summary: "failed", timestamp: STORY_START_TIME },
      ],
    });
    const ctx = makeCtx(story);

    const metrics = await collectStoryMetrics(ctx, STORY_START_TIME);

    expect(metrics.firstPassSuccess).toBe(false);
  });

  test("aggregate first-pass rate includes only the complete workflow story", async () => {
    const complete = makeCtx(makeStory({ id: "US-001", attempts: 1, escalations: [], priorFailures: [] }));
    const gateOpen = makeCtx(makeStory({ id: "US-002", attempts: 1, escalations: [], priorFailures: [] }));
    complete.workflowEndState = "complete";
    gateOpen.workflowEndState = "complete-gate-open";
    const stories = await Promise.all([
      collectStoryMetrics(complete, STORY_START_TIME),
      collectStoryMetrics(gateOpen, STORY_START_TIME),
    ]);
    const run: RunMetrics = {
      runId: "run-1",
      feature: "test",
      startedAt: STORY_START_TIME,
      completedAt: STORY_START_TIME,
      totalCost: 0,
      totalStories: 2,
      storiesCompleted: 1,
      storiesFailed: 0,
      totalDurationMs: 0,
      stories,
    };

    expect(calculateAggregateMetrics([run]).firstPassRate).toBe(0.5);
  });
});

describe("collectBatchMetrics - the constant metric keys are gone (US-002)", () => {
  test("AC-3: neither row of a two-story batch carries a gate or crash key", () => {
    const metrics = collectBatchMetrics(batchCtx(twoStories()), STORY_START_TIME);

    expect(metrics).toHaveLength(2);
    for (const m of metrics) {
      expect("fullSuiteGatePassed" in m).toBe(false);
      expect("runtimeCrashes" in m).toBe(false);
    }
  });
});
