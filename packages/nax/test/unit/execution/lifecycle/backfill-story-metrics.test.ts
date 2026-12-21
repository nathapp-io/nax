import { describe, expect, test } from "bun:test";
import { makeNaxConfig, makeStory } from "@test/helpers";
import {
  applyBackfill,
  backfillDomain,
  isExecutionFailure,
  synthesizeBackfillMetric,
} from "@/execution/lifecycle/backfill-story-metrics";
import type { StoryMetrics } from "@/metrics/types";
import type { StoryRouting, UserStory } from "@/prd/types";

const TS = "2026-07-03T00:00:00.000Z";
// Default config.models = { claude: { fast: "haiku", balanced: "sonnet", powerful: "opus" } }
const config = makeNaxConfig();

const routing = (over: Partial<StoryRouting>): StoryRouting => ({
  modelTier: "balanced",
  agent: "claude",
  complexity: "complex",
  testStrategy: "three-session-tdd-lite",
  reasoning: "test fixture",
  ...over,
});

describe("synthesizeBackfillMetric (#1296)", () => {
  test("failed-in-execution story → real attempts/model/tier, source execution-failed", () => {
    // Mirrors a downstream US-001: failed in execution, agent claude @ balanced, 2 attempts.
    const story = makeStory({ id: "US-001", status: "failed", attempts: 2, routing: routing({}) });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 2.15,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("execution-failed");
    expect(m.attempts).toBe(2); // NOT the corrupt 0
    expect(m.modelUsed).toBe("sonnet"); // resolved model id, NOT the "opencode" agent name
    expect(m.agentUsed).toBe("claude");
    expect(m.modelTier).toBe("balanced");
    expect(m.finalTier).toBe("balanced");
    expect(m.success).toBe(false);
    expect(m.cost).toBe(2.15);
    expect(m.complexity).toBe("complex");
  });

  test("keeps tierSource on a classifier-routed execution-failed story", () => {
    const story = makeStory({
      id: "US-001",
      status: "failed",
      routing: routing({ tierSource: "classifier" }),
    });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.tierSource).toBe("classifier");
  });

  test("a story without tierSource stays without it", () => {
    const story = makeStory({ id: "US-001", status: "failed", routing: routing({}) });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect("tierSource" in m).toBe(false);
  });

  test("keeps tierSource on a classifier-routed completion-phase placeholder", () => {
    const story = makeStory({ id: "US-001", status: "passed", routing: routing({ tierSource: "classifier" }) });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("completion-phase");
    expect(m.tierSource).toBe("classifier");
  });

  test("a completion-phase placeholder without tierSource stays without it", () => {
    const story = makeStory({ id: "US-001", status: "passed", routing: routing({}) });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("completion-phase");
    expect("tierSource" in m).toBe(false);
  });

  test("regression-failed story is also treated as an execution failure", () => {
    const story = makeStory({
      id: "US-2",
      status: "regression-failed",
      attempts: 1,
      routing: routing({ complexity: "medium" }),
    });
    const m = synthesizeBackfillMetric({
      storyId: "US-2",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("execution-failed");
    expect(m.attempts).toBe(1);
    expect(m.success).toBe(false);
  });

  test("escalated failed story → finalTier from last escalation", () => {
    const story = makeStory({
      id: "US-3",
      status: "failed",
      attempts: 1,
      routing: routing({ modelTier: "fast" }),
      escalations: [
        { fromTier: "fast", toTier: "balanced", reason: "r", timestamp: TS },
        { fromTier: "balanced", toTier: "powerful", reason: "r", timestamp: TS },
      ],
    });
    const m = synthesizeBackfillMetric({
      storyId: "US-3",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.finalTier).toBe("powerful");
    expect(m.modelTier).toBe("fast");
  });

  test("attempts counts prior cross-tier failures + current-tier attempts", () => {
    const story = makeStory({
      id: "US-4",
      status: "failed",
      attempts: 1,
      priorFailures: [
        { attempt: 1, modelTier: "fast", stage: "verify", summary: "a", timestamp: TS },
        { attempt: 2, modelTier: "balanced", stage: "verify", summary: "b", timestamp: TS },
      ],
      routing: routing({ complexity: "medium" }),
    });
    const m = synthesizeBackfillMetric({
      storyId: "US-4",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.attempts).toBe(3); // 2 priorFailures + max(1, attempts=1)
  });

  test("model resolution falls back to the agent name when the tier is not configured", () => {
    // agent "mystery" has no models entry and neither does the default agent "ghost".
    const story = makeStory({ id: "US-5", status: "failed", attempts: 1, routing: routing({ agent: "mystery" }) });
    const m = synthesizeBackfillMetric({
      storyId: "US-5",
      story,
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "ghost",
      timestamp: TS,
    });
    expect(m.agentUsed).toBe("mystery");
    expect(m.modelUsed).toBe("mystery"); // graceful fallback, no throw
  });

  test("completion-phase-only spend (passed story) keeps the placeholder shape", () => {
    const story = makeStory({
      id: "US-6",
      status: "passed",
      attempts: 1,
      passes: true,
      routing: routing({ complexity: "simple" }),
    });
    const m = synthesizeBackfillMetric({
      storyId: "US-6",
      story,
      errorCostUsd: 0,
      totalCostUsd: 0.5,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("completion-phase");
    expect(m.attempts).toBe(0);
    expect(m.modelUsed).toBe("opencode"); // defaultAgent placeholder
    expect(m.success).toBe(true);
  });

  test("missing story → completion-phase placeholder, no crash", () => {
    const m = synthesizeBackfillMetric({
      storyId: "ghost",
      story: undefined,
      errorCostUsd: 0,
      totalCostUsd: 0.1,
      config,
      defaultAgent: "opencode",
      timestamp: TS,
    });
    expect(m.source).toBe("completion-phase");
    expect(m.attempts).toBe(0);
    expect(m.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// nax#1709: a story that fails in the execution stage never reaches
// collectStoryMetrics, so its agent-swap hops were dropped — which made
// deriveRunFallbackAggregates' exhausted rule
// (`!success && lastHop.category === "availability"`) structurally unreachable,
// since only successful stories ever carried hops.
// ---------------------------------------------------------------------------

const HOP = {
  storyId: "US-001",
  priorAgent: "claude",
  newAgent: "codex",
  hop: 1,
  outcome: "fail-quota",
  category: "availability",
  costUsd: 0.4,
} as const;

describe("synthesizeBackfillMetric — swap hops (#1709)", () => {
  const failedStory = () => makeStory({ id: "US-001", status: "failed", attempts: 2, routing: routing({}) });

  test("carries the story's agent-swap hops onto the execution-failed metric", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story: failedStory(),
      errorCostUsd: 0,
      totalCostUsd: 2.15,
      config,
      defaultAgent: "claude",
      timestamp: TS,
      fallbackHops: [HOP],
    });

    expect(m.source).toBe("execution-failed");
    expect(m.success).toBe(false);
    expect(m.fallback?.hops).toEqual([HOP]);
  });

  test("omits fallback entirely when the story had no swaps", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story: failedStory(),
      errorCostUsd: 0,
      totalCostUsd: 1,
      config,
      defaultAgent: "claude",
      timestamp: TS,
      fallbackHops: [],
    });

    expect(m.fallback).toBeUndefined();
  });

  test("completion-phase-only spend carries neither — nothing executed", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-009",
      story: makeStory({ id: "US-009", status: "passed", attempts: 0 }),
      errorCostUsd: 0,
      totalCostUsd: 0.5,
      config,
      defaultAgent: "claude",
      timestamp: TS,
      fallbackHops: [HOP],
    });

    expect(m.source).toBe("completion-phase");
    expect(m.fallback).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// nax#1714 / #1721 — zero-cost evidence must survive.
//
// The back-fill was driven off the cost aggregator and skipped anything that did
// not spend, so a story that failed having spent nothing produced no StoryMetrics
// entry at all and its swap hops were dropped. That kept
// deriveRunFallbackAggregates' exhausted rule (which requires !success)
// unreachable for exactly the case it exists to measure: a fallback chain where
// every candidate fails auth instantly, costing nothing.
//
// isExecutionFailure additionally required attempts > 0, which excludes a story
// that died at session creation — it carries a failed status with no attempt
// recorded. The requirement was already redundant against the branch it guards,
// which floors attempts at Math.max(1, ...).
// ---------------------------------------------------------------------------

describe("synthesizeBackfillMetric — zero-cost failed stories (#1714)", () => {
  const ZERO_HOP = {
    storyId: "US-001",
    priorAgent: "claude",
    newAgent: "codex",
    hop: 1,
    outcome: "fail-auth",
    category: "availability",
    costUsd: 0,
  } as const;

  test("AC-1: a failed story with attempts 0 and no cost still carries its hops", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story: makeStory({ id: "US-001", status: "failed", attempts: 0, routing: routing({}) }),
      errorCostUsd: 0,
      totalCostUsd: 0,
      config,
      defaultAgent: "claude",
      timestamp: TS,
      fallbackHops: [ZERO_HOP],
    });

    expect(m.source).toBe("execution-failed");
    expect(m.success).toBe(false);
    expect(m.fallback?.hops).toEqual([ZERO_HOP]);
  });

  test("AC-2: that metric reports the branch's attempts floor of 1, not 0", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story: makeStory({ id: "US-001", status: "failed", attempts: 0, routing: routing({}) }),
      errorCostUsd: 0,
      totalCostUsd: 0,
      config,
      defaultAgent: "claude",
      timestamp: TS,
    });

    expect(m.attempts).toBe(1);
  });

  test("AC-3: a passed story with hops keeps the completion-phase placeholder", () => {
    const m = synthesizeBackfillMetric({
      storyId: "US-009",
      story: makeStory({ id: "US-009", status: "passed", attempts: 0 }),
      errorCostUsd: 0,
      totalCostUsd: 0,
      config,
      defaultAgent: "claude",
      timestamp: TS,
      fallbackHops: [ZERO_HOP],
    });

    expect(m.source).toBe("completion-phase");
    expect(m.fallback).toBeUndefined();
  });
});

describe("isExecutionFailure is exported for the back-fill domain (#1721)", () => {
  test("AC-4: true for failed with zero attempts, regression-failed; false otherwise", () => {
    expect(isExecutionFailure(makeStory({ id: "A", status: "failed", attempts: 0 }))).toBe(true);
    expect(isExecutionFailure(makeStory({ id: "B", status: "regression-failed", attempts: 3 }))).toBe(true);
    expect(isExecutionFailure(makeStory({ id: "C", status: "passed", attempts: 1 }))).toBe(false);
    expect(isExecutionFailure(makeStory({ id: "D", status: "pending", attempts: 0 }))).toBe(false);
    expect(isExecutionFailure(undefined)).toBe(false);
  });
});

describe("backfillDomain — the run-level story key (US-004)", () => {
  test("AC-15: the aggregator's run-level '' key is never part of the domain", () => {
    const domain = backfillDomain({ aggregatorKeys: ["", "US-001"], fallbackKeys: [], stories: [] });
    expect(domain).toEqual(["US-001"]);
  });

  test("the '' key is skipped from every source, and the order of the rest is kept", () => {
    const domain = backfillDomain({
      aggregatorKeys: ["US-002", ""],
      fallbackKeys: ["", "US-003"],
      stories: [makeStory({ id: "", status: "failed", attempts: 0 }), makeStory({ id: "US-004", status: "failed" })],
    });
    expect(domain).toEqual(["US-002", "US-003", "US-004"]);
  });
});

// ---------------------------------------------------------------------------
// US-002: the crash tally is gone, and with it the crash-only evidence.
//
// A runtime-crash retry can no longer happen (the escalation layer's
// same-tier retry went with US-001), so the tally that fed the back-fill's
// evidence rule is gone: evidence is cost, hops or an execution failure.
// ---------------------------------------------------------------------------

describe("synthesizeBackfillMetric — the crash tally is gone (US-002)", () => {
  test("AC-4: a failed story's row is an execution-failed row with no runtimeCrashes key", () => {
    const story = makeStory({ id: "US-001", status: "failed", attempts: 2, routing: routing({}) });
    const m = synthesizeBackfillMetric({
      storyId: "US-001",
      story,
      errorCostUsd: 0,
      totalCostUsd: 2.15,
      config,
      defaultAgent: "claude",
      timestamp: TS,
    });

    expect(m.source).toBe("execution-failed");
    expect("runtimeCrashes" in m).toBe(false);
  });
});

describe("applyBackfill — evidence is cost, hops or an execution failure (US-002)", () => {
  const backfill = (story: UserStory): StoryMetrics[] => {
    const allStoryMetrics: StoryMetrics[] = [];
    applyBackfill({
      allStoryMetrics,
      aggByStory: {},
      stories: [story],
      agentFallbacks: new Map(),
      config,
      defaultAgent: "claude",
    });
    return allStoryMetrics;
  };

  test("AC-5: a pending story that spent nothing gets no row; the same story failed does", () => {
    const pending = backfill(makeStory({ id: "US-001", status: "pending", attempts: 0 }));
    expect(pending).toHaveLength(0);

    const failed = backfill(makeStory({ id: "US-001", status: "failed", attempts: 0 }));
    expect(failed).toHaveLength(1);
    expect(failed[0].source).toBe("execution-failed");
  });
});
