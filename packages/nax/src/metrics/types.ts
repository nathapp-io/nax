/**
 * Metrics Tracking Types
 *
 * Structured cost and performance metrics for tracking agent execution.
 */

import type { ProviderBudgetPressure } from "../context/engine/manifest-types";

/**
 * Token usage metrics for LLM calls
 */
export interface StoryTokenUsage {
  /** Number of input tokens consumed */
  inputTokens: number;
  /** Number of output tokens generated */
  outputTokens: number;
  /** Number of input tokens read from cache (optional, omitted when 0) */
  cacheReadInputTokens?: number;
  /** Number of input tokens used for cache creation (optional, omitted when 0) */
  cacheCreationInputTokens?: number;
}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: StoryTokenUsage must be both an interface (for type checking) and a class (for runtime construction with toJSON)
export class StoryTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;

  constructor(data: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  }) {
    this.inputTokens = data.inputTokens;
    this.outputTokens = data.outputTokens;
    this.cacheReadInputTokens = data.cacheReadInputTokens;
    this.cacheCreationInputTokens = data.cacheCreationInputTokens;
  }

  toJSON(): Record<string, unknown> {
    const result: Record<string, unknown> = {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    };
    if (this.cacheReadInputTokens !== 0) {
      result.cacheReadInputTokens = this.cacheReadInputTokens;
    }
    if (this.cacheCreationInputTokens !== 0) {
      result.cacheCreationInputTokens = this.cacheCreationInputTokens;
    }
    return result;
  }
}

/**
 * Aggregated floor-budget overage across all pipeline stages for a story (US-003).
 *
 * `overageTokens` is, per stage, `max(0, sum(tokens of ALL floor-kind chunks in
 * ContextManifest.floorItems) - effectiveBudget)`, summed across every persisted
 * stage manifest — not merely the tokens of `floorOverageItems` (the floor
 * chunks that crossed the ceiling cumulatively, per Ruling 11); see
 * `computeFloorOverage` in
 * `src/metrics/tracker.ts` for the exact computation. Zero when the floor fit
 * within the effective budget for every stage this story ran.
 */
export interface FloorOverageMetrics {
  overageTokens: number;
}

/**
 * Aggregated context provider metrics across all pipeline stages for a story.
 */
export interface ContextProviderMetrics {
  tokensProduced: number;
  chunksProduced: number;
  chunksKept: number;
  wallClockMs: number;
  timedOut: boolean;
  failed: boolean;
  /**
   * Total LLM cost in USD for this provider across all pipeline stages (AC-25).
   * Absent when the provider reported no chunk costs (free providers).
   */
  costUsd?: number;
  /**
   * Aggregated provider budget pressure across all pipeline stages (US-004).
   * Sums `overageTokens`, `droppedCount`, and `droppedTokens` across every
   * persisted stage manifest that carried this provider's `budgetPressure`.
   * Absent when no stage manifest for this provider reported pressure (and
   * absent for legacy manifests that pre-date the field).
   *
   * `droppedIds` is intentionally NOT carried here — aggregating IDs across
   * stages grows unbounded. The full shape (with `droppedIds`) stays on
   * `ContextManifest.providerResults[i].budgetPressure` for per-stage debugging.
   */
  budgetPressure?: Omit<ProviderBudgetPressure, "droppedIds">;
}

/**
 * A single agent-swap hop, as persisted in StoryMetrics.fallback.hops (AC-41).
 *
 * Produced by AgentManager as an `AgentFallbackRecord` on `AgentResult.agentFallbacks`
 * and mapped onto this shape by `collectStoryMetrics` (nax#1707). The two differ:
 * `storyId` is required here, and the record's `timestamp` is not persisted.
 */
export interface AgentFallbackHop {
  storyId: string;
  priorAgent: string;
  newAgent: string;
  /** adapterFailure.outcome — machine-readable failure code */
  outcome: string;
  /** adapterFailure.category — "availability" | "quality" */
  category: string;
  /**
   * 1-indexed hop counter within the single `runWithFallback` call that produced it —
   * NOT across the story. The store concatenates every op and every attempt, so a
   * persisted array legitimately reads [1, 1, 2, 1]. `totalHops` / `perPair` aggregate
   * fine; do not read the array as one ordered chain (nax#1707).
   */
  hop: number;
  /**
   * Cost incurred on the hop that FAILED (the attempt on `priorAgent` that triggered
   * the swap to `newAgent`). Sourced from the failing agent's `AgentResult.estimatedCostUsd`.
   * Zero when the adapter did not report a cost. Summed across hops into
   * `RunMetrics.fallback.totalWastedCostUsd` (ADR-012 / review #2).
   */
  costUsd: number;
}

/**
 * Per-story execution metrics
 */
export interface StoryMetrics {
  /** Story ID */
  storyId: string;
  /** Classified complexity */
  complexity: string;
  /** Initial complexity from first classification — preserved across escalations */
  initialComplexity?: string;
  /** Set to "classifier" when the story's starting tier came from the story classifier, not the complexity map */
  tierSource?: "classifier";
  /** Initial model tier */
  modelTier: string;
  /** Actual model used (e.g., "claude-sonnet-4.5") */
  modelUsed: string;
  /** Agent used for this story (e.g., "claude", "codex") */
  agentUsed?: string;
  /** Number of attempts (includes escalations) */
  attempts: number;
  /** Final tier that succeeded */
  finalTier: string;
  /** Whether the story succeeded */
  success: boolean;
  /** Total spend for this story (all attempts) — successful plus failed-dispatch spend. */
  cost: number;
  /**
   * The failed-dispatch half of `cost` (#1960). Absent when nothing threw, so
   * its presence always means real money went to work that produced nothing.
   */
  errorCostUsd?: number;
  /** Total duration in milliseconds */
  durationMs: number;
  /** Whether it passed on the first attempt */
  firstPassSuccess: boolean;
  /** Timestamp when started */
  startedAt: string;
  /** Timestamp when completed */
  completedAt: string;
  /**
   * Execution source — 'completion-phase' for the placeholder shape the end-of-run backfill
   * synthesises, 'execution-failed' for stories that failed in the execution stage (pipeline
   * stopped before the completion stage that records metrics).
   *
   * A row written by an older run may carry a retired execution mode; a reader must treat any
   * value outside this union as unknown.
   */
  source?: "completion-phase" | "execution-failed";
  /**
   * Test files failing at this story's full-suite gate (post-rectification).
   * Snapshot used by the deferred-regression gate to attribute an end-of-run
   * regression to the story where a test transitioned pass -> fail. Absent when
   * no per-story gate ran (non-TDD + deferred) or the gate passed cleanly.
   *
   * Historical rows only: the writer that filled it went with the full-suite
   * gate, so a new row never carries the key. Kept because the prior-run
   * failure provider still renders it out of older `metrics.json` rows.
   */
  failingTestFiles?: string[];
  /** Token usage for this story */
  tokens?: StoryTokenUsage;
  /** Whether token usage was measured directly or allocated from a shared batch. */
  tokenAttribution?: "direct" | "even-split";
  /** When verifyScopedOp falls back to full suite due to threshold (issue #1116) */
  scopeTestFallback?: boolean;
  /**
   * Per-provider context engine metrics aggregated across all pipeline stages.
   * Absent when context engine v2 was not active or no manifests were found.
   */
  context?: {
    providers: Record<string, ContextProviderMetrics>;
    /**
     * Pull-tool invocations for this story (spec AC-18). Sourced from the
     * run-scoped counter threaded through CallContext, so it reflects what the
     * agent actually asked for rather than what was offered. Absent when the
     * story made no pull calls.
     */
    pullCalls?: import("../context/engine").PullCallRecord[];
    /**
     * Aggregate pollution indicators (Amendment A AC-48).
     * Populated post-story when effectiveness annotation and staleness detection run.
     * Absent when no manifests were found or no effectiveness data exists.
     */
    pollution?: {
      /** Chunks dropped by the min-score threshold (noise gate). */
      droppedBelowMinScore: number;
      /** Included chunks flagged as staleness candidates (AC-46). */
      staleChunksInjected: number;
      /** Chunks whose advice was contradicted by a review finding (AC-45). */
      contradictedChunks: number;
      /** Chunks that appear to have been ignored by the agent (AC-45). */
      ignoredChunks: number;
      /**
       * Ratio of polluted context: (contradicted + ignored) / total included.
       * A value > 0.3 is surfaced as a warning in `nax status`.
       */
      pollutionRatio: number;
    };
    /**
     * Aggregate floor-budget overage (US-003 AC-2, AC-3).
     * Absent when no manifests were found for this story. Present (with
     * `overageTokens: 0`) when at least one manifest was found but no
     * floor chunk overflowed — so consumers can distinguish "no overage"
     * from "no context-engine activity".
     */
    floorOverage?: FloorOverageMetrics;
  };
  /**
   * Agent-swap (fallback) hops recorded during execution (AC-41).
   * Absent when no swaps occurred.
   */
  fallback?: {
    hops: AgentFallbackHop[];
  };
  /**
   * Per-reviewer metrics for the review stage.
   * Populated when semantic or adversarial review runs.
   * Both sub-buckets are optional — callers only populate the ones they ran.
   */
  reviewMetrics?: {
    semantic?: {
      cost: number;
      wallClockMs: number;
      findingsCount: number;
      findingsBySeverity: Record<string, number>;
    };
    adversarial?: {
      cost: number;
      wallClockMs: number;
      findingsCount: number;
      findingsBySeverity: Record<string, number>;
      /** Adversarial-only: findings broken down by heuristic category */
      findingsByCategory: Record<string, number>;
    };
  };
}

/**
 * Run-level fallback aggregates (ADR-012 / review #3).
 *
 * Derived from `StoryMetrics.fallback.hops` via `deriveRunFallbackAggregates`.
 * Absent on `RunMetrics` when no swaps occurred in the run.
 */
export interface RunFallbackAggregate {
  /** Total number of hops across all stories in this run. */
  totalHops: number;
  /**
   * Hop count per `priorAgent->newAgent` transition. Key format is `${prior}->${new}`
   * (e.g. "codex->claude"). Useful for spotting adapter-specific instability.
   */
  perPair: Record<string, number>;
  /**
   * Story IDs where `AgentManager.runWithFallback` emitted `onSwapExhausted`
   * (i.e. ran out of candidates). Detected by the last hop's `outcome` being
   * an availability failure on a story that ultimately did not succeed.
   * Empty array when nothing exhausted.
   */
  exhaustedStories: string[];
  /**
   * Sum of `AgentFallbackHop.costUsd` across every hop in the run — the cost
   * the user paid on failed attempts that led to a swap. Never includes the
   * final (successful or last-attempted) hop's cost; that lives on `StoryMetrics.cost`.
   */
  totalWastedCostUsd: number;
}

/**
 * Per-run execution metrics
 */
export interface RunMetrics {
  /** Unique run ID */
  runId: string;
  /** Feature name */
  feature: string;
  /** Run start timestamp */
  startedAt: string;
  /** Run completion timestamp */
  completedAt: string;
  /** Total cost for the run — successful spend plus failed-dispatch spend. */
  totalCost: number;
  /**
   * The failed-dispatch half of `totalCost`. Absent when nothing failed.
   *
   * Kept separate rather than only summed: a sum cannot be un-summed, and
   * "spend that produced work" vs "spend that produced nothing" is the
   * distinction any analysis of a failure-heavy run needs.
   */
  errorCostUsd?: number;
  /** Total number of stories in the run */
  totalStories: number;
  /** Number of stories completed successfully (excludes gate-open closures) */
  storiesCompleted: number;
  /**
   * Workflow mode: stories closed `complete-gate-open` (a gate still red). Counted in neither
   * `storiesCompleted` nor `storiesFailed`. Absent on records written before #2879.
   */
  storiesGateOpen?: number;
  /** Number of stories that failed */
  storiesFailed: number;
  /** Total duration in milliseconds, through the end of the end phase (finish, or the feature workflow in workflow mode). */
  totalDurationMs: number;
  /** The story loops' share of `totalDurationMs`. */
  storiesDurationMs?: number;
  /** Workflow mode only: the feature workflow's share of `totalDurationMs`. */
  featureWorkflowDurationMs?: number;
  /** Pipeline mode only: the end phase's (finish, acceptance etc.) share of `totalDurationMs`. */
  endPhaseDurationMs?: number;
  /** Per-story metrics */
  stories: StoryMetrics[];
  /** Total token usage for the run */
  totalTokens?: StoryTokenUsage;
  /**
   * Run-level agent-swap aggregates (ADR-012).
   * Absent when no swaps occurred in this run.
   */
  fallback?: RunFallbackAggregate;
}

/**
 * Aggregate metrics across all runs.
 *
 * NOTE (GROWTH-1): "all runs" here means all runs *currently retained* in
 * metrics.json, not true all-time history. `saveRunMetrics` caps retained
 * history to the most recent `MAX_RETAINED_RUNS` (200) runs, dropping the
 * oldest first — so every field below (totalRuns, totalCost, totalStories,
 * etc.) is bounded by that retention window once a project has run more than
 * 200 times. See `src/metrics/tracker.ts` (`MAX_RETAINED_RUNS`).
 */
export interface AggregateMetrics {
  /** Total number of runs (bounded by MAX_RETAINED_RUNS — see interface doc) */
  totalRuns: number;
  /** Total cost across all retained runs (bounded by MAX_RETAINED_RUNS — see interface doc) */
  totalCost: number;
  /** Total stories across all retained runs (bounded by MAX_RETAINED_RUNS — see interface doc) */
  totalStories: number;
  /** Percentage of stories passing on first attempt */
  firstPassRate: number;
  /** Percentage of stories needing escalation */
  escalationRate: number;
  /** Average cost per story */
  avgCostPerStory: number;
  /** Average cost per feature run */
  avgCostPerFeature: number;
  /** Per-model efficiency metrics */
  modelEfficiency: Record<
    string,
    {
      /** Total attempts with this model */
      attempts: number;
      /** Successful attempts */
      successes: number;
      /** Success rate (0-1) */
      passRate: number;
      /** Average cost per story */
      avgCost: number;
      /** Total cost for this model */
      totalCost: number;
    }
  >;
  /** Complexity prediction accuracy */
  complexityAccuracy: Record<
    string,
    {
      /** Number of stories predicted at this complexity */
      predicted: number;
      /** Most common final tier used */
      actualTierUsed: string;
      /** Rate at which prediction didn't match actual tier needed */
      mismatchRate: number;
    }
  >;
}
