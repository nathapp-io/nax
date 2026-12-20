/**
 * Runner Execution Phase
 *
 * Handles story execution via unified executor (parallel or sequential).
 * Extracted from runner.ts for better code organization.
 */

import type { NaxConfig } from "../config";
import type { LoadedHooksConfig } from "../hooks";
import type { InteractionChain } from "../interaction/chain";
import { getSafeLogger } from "../logger";
import type { StoryMetrics } from "../metrics";
import type { PipelineEventEmitter } from "../pipeline/events";
import type { AgentGetFn } from "../pipeline/types";
import type { PluginRegistry } from "../plugins/registry";
import { type PRD, pendingStoryIds } from "../prd";
import { tryLlmBatchRoute } from "../routing";
import type { DispatchContext } from "../runtime/dispatch-context";
import { SessionManager } from "../session";
import { storyPackageDir } from "../utils/path-frame";
import { precomputeBatchPlan } from "./batching";
import { runClassifierStep } from "./classifier-step";
import type { DeferredReviewResult } from "./deferred-review";
import { ensureStoryPackageDirs } from "./ensure-package-dirs";
import type { ExitReason } from "./executor-types";
import { getAllReadyStories } from "./helpers";
import { runPreRunSteps } from "./lifecycle/pre-run-steps";
import { captureRunBaseline } from "./lifecycle/test-baseline-capture";
import { markNewPackageDirs } from "./new-package-setup";

/**
 * Options for the execution phase.
 */
export interface RunnerExecutionOptions extends DispatchContext {
  prdPath: string;
  workdir: string;
  config: NaxConfig;
  hooks: LoadedHooksConfig;
  feature: string;
  featureDir?: string;
  dryRun: boolean;
  /** Retained for compatibility; ignored. Every run is unbatched. */
  useBatch: boolean;
  eventEmitter?: PipelineEventEmitter;
  // biome-ignore lint/suspicious/noExplicitAny: StatusWriter interface varies by platform
  statusWriter: any;
  statusFile: string;
  logFilePath?: string;
  runId: string;
  startedAt: string;
  startTime: number;
  formatterMode: "quiet" | "normal" | "verbose" | "json";
  headless: boolean;
  /** Retained for compatibility; ignored. Every run is sequential. */
  parallel?: number;
  /** Protocol-aware agent resolver — bound from agentManager.getAgent in runner.ts */
  agentGetFn?: AgentGetFn;
  /** Interaction chain for cost/pre-merge triggers during sequential execution. */
  interactionChain?: InteractionChain | null;
  /** Per-run plugin-provider cache (Finding 5 / issue #473). */
  pluginProviderCache?: import("../context/engine").PluginProviderCache;
  /** Per-run effectiveness provider-weights cache. See PipelineContext.providerWeightsCache. */
  providerWeightsCache?: import("../context/engine").ProviderWeightsCache;
}

/**
 * Result from the execution phase.
 */
export interface RunnerExecutionResult {
  prd: PRD;
  iterations: number;
  storiesCompleted: number;
  storiesGateOpen?: number;
  totalCost: number;
  allStoryMetrics: StoryMetrics[];
  /** End-of-run deferred plugin review result (#1146 G2). Forwarded to the completion phase. */
  deferredReview?: DeferredReviewResult;
  /** Date.now() captured before postrun:phase:started for review was emitted. Forwarded for accurate durationMs (AC9). */
  deferredReviewStartedAt?: number;
  /** Why the unified executor's loop stopped — forwarded to the completion phase for status reporting. */
  exitReason: ExitReason;
}

/**
 * US-003 — run `execution.preRun` before the run-start baseline and before any
 * story is dispatched, persisting the run as failed before the error propagates.
 *
 * Extracted from `runExecutionPhase` rather than inlined: the call site's
 * try/catch pushed that function past the cognitive-complexity limit (see
 * `check:complexity`), and a helper is also where the fail-closed policy reads
 * best — unlike its two neighbours in the phase (package-dir bootstrap and
 * baseline capture), a pre-run failure must NOT warn and continue.
 */
async function runPreRunStepsOrFail(opts: {
  dryRun: boolean;
  config: NaxConfig;
  workdir: string;
  statusWriter: RunnerExecutionOptions["statusWriter"];
}): Promise<void> {
  // A dry run plans without mutating the tree (matches `ensureStoryPackageDirs`
  // and `captureRunBaseline`), and a pre-run step is a mutation by definition.
  if (opts.dryRun) return;
  try {
    await runPreRunSteps({ steps: opts.config.execution?.preRun ?? [], workdir: opts.workdir });
  } catch (err) {
    opts.statusWriter.setRunStatus("failed");
    await opts.statusWriter.update(0, 0);
    throw err;
  }
}

/**
 * US-001 — the run-start baseline capture, skipped when the run has no story to
 * execute.
 *
 * Extracted from `runExecutionPhase` for the same cognitive-complexity reason as
 * `runPreRunStepsOrFail` above. Two guards plus the pending-story guard:
 *
 *   1. `options.dryRun` — dry runs plan without mutating the tree; spawning the
 *      test suite and writing `.nax/features/<fid>/test-baseline.json` would
 *      mutate the user's repo (matches `ensureStoryPackageDirs`).
 *   2. no pending story — `--publish-only` on a finished feature (and any
 *      re-run that executes nothing) must leave the existing baseline
 *      byte-identical. Capture writes it, and the completion phase's auto-commit
 *      then moved HEAD, which a publish-only run refuses on.
 *   3. try/catch — `captureRunBaseline`'s docstring invariant ("never blocks or
 *      fails the run") must hold even if any step throws on a disk / permission
 *      / parse failure. `runCommand` throws are already caught inside the helper
 *      and surfaced as a `no-baseline: error` marker; the outer catch is the
 *      safety net for everything outside that one branch.
 */
async function captureRunStartBaseline(options: RunnerExecutionOptions, prd: PRD): Promise<void> {
  const logger = getSafeLogger();
  if (options.dryRun) return;
  const pendingIds = new Set(pendingStoryIds(prd));
  if (pendingIds.size === 0) {
    logger?.info("execution", "Run-start test baseline skipped — no story to run", { feature: options.feature });
    return;
  }
  try {
    await captureRunBaseline({
      root: options.workdir,
      featureId: options.feature,
      config: options.config,
      workdir: options.workdir,
      // US-004 — capture each pending story's package on its own. The same
      // predicate the skip above uses, so a story waiting on a dependency still
      // gets its package measured. Sorted and distinct: the capture groups these
      // and runs each group in this order.
      packageDirs: pendingPackageDirs(prd, pendingIds),
      packages: options.runtime.packages,
    });
  } catch (err) {
    logger?.warn("execution", "Run-start baseline capture threw — continuing", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The repo-relative package dirs the pending stories live in — `"."` for a root
 * story. Sorted and distinct, so `captureRunBaseline` takes a stable order.
 */
function pendingPackageDirs(prd: PRD, pendingIds: ReadonlySet<string>): string[] {
  const dirs = new Set<string>();
  for (const story of prd.userStories) {
    if (!pendingIds.has(story.id)) continue;
    dirs.add(storyPackageDir(story) ?? ".");
  }
  return [...dirs].sort();
}

async function outputHeadlessHeader(options: RunnerExecutionOptions, prd: PRD): Promise<void> {
  if (!options.headless || options.formatterMode === "json") return;
  const { outputRunHeader } = await import("./lifecycle/headless-formatter");
  await outputRunHeader({
    feature: options.feature,
    totalStories: prd.userStories.length,
    pendingStories: prd.userStories.filter((s) => s.status === "pending").length,
    workdir: options.workdir,
    formatterMode: options.formatterMode,
  });
}

/**
 * Execute the main execution phase via unified executor.
 *
 * @param options - Execution options
 * @param prd - Product requirements document
 * @param pluginRegistry - Plugin registry
 * @returns Execution result
 */
export async function runExecutionPhase(
  options: RunnerExecutionOptions,
  prd: PRD,
  pluginRegistry: PluginRegistry,
): Promise<RunnerExecutionResult> {
  const logger = getSafeLogger();
  const useBatch = false;

  let iterations = 0;
  let storiesCompleted = 0;
  let totalCost = 0;
  const allStoryMetrics: StoryMetrics[] = [];

  await outputHeadlessHeader(options, prd);

  // Status write point 1: run started
  options.statusWriter.setPrd(prd);
  options.statusWriter.setRunStatus("running");
  options.statusWriter.setCurrentStory(null);
  await options.statusWriter.update(totalCost, iterations);

  // onRunStart is now handled by the reporters.ts subscriber via the run:started event
  // emitted inside executeUnified/executeSequential after bus wiring.

  logger?.info("execution", `Starting ${options.feature}`, {
    totalStories: prd.userStories.length,
    doneStories: prd.userStories.filter((s) => s.status === "passed").length,
    pendingStories: prd.userStories.filter((s) => s.status === "pending").length,
    batchingEnabled: useBatch,
  });

  // The LLM routing cache is run-scoped (options.runtime.routingCache, BUG-19)
  // and already starts empty — no explicit clear needed here.

  // Create package directories for stories targeting not-yet-existing packages
  // (new feature on a new package). Must run before any session opens — the
  // execution loop resolves the agent cwd to join(repoRoot, story.workdir), and an
  // agent cannot spawn in a nonexistent cwd. Skipped under dryRun so planning never
  // mutates the tree.
  if (!options.dryRun) {
    try {
      const createdDirs = await ensureStoryPackageDirs(prd, options.workdir);
      if (createdDirs.length > 0) {
        // Register the new dirs so quality.commands.setup runs once per package,
        // lazily, before that package's first verify gate (after the implementer
        // scaffolds its manifest).
        markNewPackageDirs(options.runtime, createdDirs);
        logger?.info("execution", "Bootstrapped new package directories", {
          count: createdDirs.length,
          dirs: createdDirs,
        });
      }
    } catch (err) {
      logger?.warn("execution", "Failed to ensure story package directories — continuing", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // US-003 — blocking host-side pre-run steps (`execution.preRun`). Runs once
  // per run, after the package-dir bootstrap and before the baseline capture.
  // The guards and the fail-closed failure boundary live in the helper:
  // inlining them pushed this function past the cognitive-complexity limit
  // (`check:complexity`) for no readability gain, and the policy is easier to
  // read next to the steps it applies to.
  await runPreRunStepsOrFail({
    dryRun: options.dryRun,
    config: options.config,
    workdir: options.workdir,
    statusWriter: options.statusWriter,
  });

  // US-002 — harness-side capture of the run-start baseline. Runs once before
  // the first story pipeline dispatch; never blocks or fails the run. Feature
  // dir is rooted at `workdir`; the capture step is feature-scoped.
  //
  // US-001 — the guards and the no-pending-story skip live in the helper: inlining
  // them pushed this function past the cognitive-complexity limit (`check:complexity`).
  await captureRunStartBaseline(options, prd);

  // Shadow story classifier: records a classifierDecision per ready story and
  // never changes routing or fails the run. Logic lives in the helper (cognitive
  // complexity, same as the baseline capture above).
  // biome-ignore lint/style/noParameterAssign: continue the run with the classified PRD
  prd = await runClassifierStep(options, prd);

  // PERF-1: Precompute batch plan once from ready stories
  const readyStories = getAllReadyStories(prd);

  // @design: BUG-068: debug log to diagnose unexpected storyCount in batch routing
  logger?.debug("routing", "Ready stories for batch routing", {
    readyCount: readyStories.length,
    readyIds: readyStories.map((s) => s.id),
    allStories: prd.userStories.map((s) => ({
      id: s.id,
      status: s.status,
      passes: s.passes,
      deps: s.dependencies,
    })),
  });

  const batchPlan = useBatch ? precomputeBatchPlan(readyStories, 4) : [];

  // nax#1809: batch LLM routing is a real model spend under a dry run — skip it;
  // the batch path itself never dispatches under dryRun (unified-executor.ts).
  if (useBatch && !options.dryRun) {
    await tryLlmBatchRoute(options.config, readyStories, "routing", {
      agentManager: options.agentManager,
      runtime: options.runtime,
    });
  }

  const { executeUnified } = await import("./unified-executor");
  const unifiedResult = await executeUnified(
    {
      prdPath: options.prdPath,
      workdir: options.workdir,
      config: options.config,
      hooks: options.hooks,
      feature: options.feature,
      featureDir: options.featureDir,
      dryRun: options.dryRun,
      useBatch,
      pluginRegistry,
      eventEmitter: options.eventEmitter,
      statusWriter: options.statusWriter,
      logFilePath: options.logFilePath,
      sessionManager: options.sessionManager ?? new SessionManager(),
      runId: options.runId,
      startTime: options.startTime,
      agentGetFn: options.agentGetFn,
      abortSignal: options.abortSignal,
      interactionChain: options.interactionChain,
      agentManager: options.agentManager,
      pluginProviderCache: options.pluginProviderCache,
      providerWeightsCache: options.providerWeightsCache,
      runtime: options.runtime,
      batchPlan,
    },
    prd,
  );

  // biome-ignore lint/style/noParameterAssign: Update prd state through pipeline
  prd = unifiedResult.prd;
  iterations = unifiedResult.iterations;
  storiesCompleted = unifiedResult.storiesCompleted;
  totalCost = unifiedResult.totalCost;
  allStoryMetrics.push(...unifiedResult.allStoryMetrics);

  // Always let Phase 3 (runCompletionPhase) run to handle setRunStatus,
  // metrics, hooks, and cleanup — the unified executor does not perform these.
  logger?.debug("execution", "Execution phase complete — handing off to completion phase", {
    exitReason: unifiedResult.exitReason,
    iterations,
    storiesCompleted,
    totalCost,
  });
  return {
    prd,
    iterations,
    storiesCompleted,
    storiesGateOpen: unifiedResult.storiesGateOpen ?? 0,
    totalCost,
    allStoryMetrics,
    deferredReview: unifiedResult.deferredReview,
    deferredReviewStartedAt: unifiedResult.deferredReviewStartedAt,
    exitReason: unifiedResult.exitReason,
  };
}
