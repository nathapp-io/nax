/**
 * Iteration Runner (ADR-005, Phase 4)
 *
 * Runs a single story through the pipeline.
 * Extracted from sequential-executor.ts to slim it below 120 lines.
 */

import { join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { pinRootOnlyKeys, profileOverrideFromConfig } from "../config";
import { loadConfigForWorkdir } from "../config/loader";
import { getLogger } from "../logger";
import type { StoryMetrics } from "../metrics";
import { type PipelineRunResult, runPipeline } from "../pipeline/runner";
import type { PipelineContext, PipelineStage } from "../pipeline/types";
import { savePRD, savePrdProgress } from "../prd";
import type { PRD } from "../prd/types";
import { captureGitRef, isGitRefValid } from "../utils/git";
import { storyAbsWorkdir, storyPackageDir } from "../utils/path-frame";
import { handleDryRun } from "./dry-run";
import type { SequentialExecutionContext } from "./executor-types";
import { handlePipelineFailure, handlePipelineSuccess } from "./pipeline-result-handler";
import type { StorySelection } from "./story-selector";

export interface IterationResult {
  prd: PRD;
  storiesCompletedDelta: number;
  storiesGateOpenDelta?: number;
  costDelta: number;
  prdDirty: boolean;
  finalAction?: string;
  reason?: string;
  /** True when an operator PAUSE stopped the run at this story's boundary; the run must stop dispatching. */
  operatorPause?: true;
  /** True when the story's setup failed before it started (nax#3288); the run must stop dispatching. */
  setupFailed?: true;
  /** Set when finalAction === "decomposed" — number of sub-stories created */
  subStoryCount?: number;
}

function gateOpenDelta(result: { storiesGateOpenDelta?: number }): number {
  return result.storiesGateOpenDelta ?? 0;
}

/** Every story uses the workflow stages. */
async function selectPipeline(): Promise<PipelineStage[]> {
  const stages = await import("../pipeline/stages");
  return stages.getWorkflowPipeline();
}

/** Drop per-story payloads after result handlers persist the data needed by later iterations. */
export function releaseHeavyPipelineContext(ctx: PipelineContext): void {
  ctx.agentResult = undefined;
  ctx.prompt = undefined;
  ctx.contextMarkdown = undefined;
  ctx.featureContextMarkdown = undefined;
  ctx.builtContext = undefined;
  ctx.contextBundle = undefined;
  ctx.constitution = undefined;
}

/**
 * Consume the run queue at the between-story boundary. A PAUSE written while the story was in
 * flight is only seen by the NEXT story's queue-check stage, which never runs after the final story.
 * Reusing the stage keeps one parser, one ordering and one dropped-command audit.
 */
async function consumeBoundaryQueue(
  pipelineContext: PipelineContext,
  result: Pick<PipelineRunResult, "finalAction" | "setupFailed">,
): Promise<{ pause: boolean; mutated: boolean }> {
  // The pipeline's own queue-check already consumed the queue for a pause outcome. A failed setup
  // comes from a later stage, so a PAUSE written since would otherwise hold the next run.
  if (result.finalAction === "pause" && !result.setupFailed) return { pause: false, mutated: false };
  const { queueCheckStage } = await import("../pipeline/stages");
  const queued = await queueCheckStage.execute(pipelineContext);
  return { pause: queued.action === "pause" && queued.runPause === true, mutated: queued.action !== "continue" };
}

/**
 * An operator PAUSE stops the run, not the selected story: it is neither failed nor paused, so
 * the resumed run selects it again. A failed setup (nax#3288) is the same: the story never started.
 * Every other non-success goes to the failure handler.
 */
async function settleNonSuccess(
  handlerCtx: Parameters<typeof handlePipelineFailure>[0],
  pipelineResult: PipelineRunResult,
): Promise<Awaited<ReturnType<typeof handlePipelineFailure>>> {
  if (pipelineResult.setupFailed) {
    getLogger().warn("pipeline", "Run stopped: the story could not be set up and stays pending", {
      storyId: handlerCtx.story.id,
      reason: pipelineResult.reason,
    });
    return { prd: handlerCtx.prd, prdDirty: false, costDelta: pipelineResult.stageCost ?? 0 };
  }
  if (!pipelineResult.operatorPause) return handlePipelineFailure(handlerCtx, pipelineResult);
  getLogger().warn("pipeline", "Run paused by operator", {
    storyId: handlerCtx.story.id,
    reason: pipelineResult.reason,
  });
  return { prd: handlerCtx.prd, prdDirty: false, costDelta: pipelineResult.stageCost ?? 0 };
}

/**
 * Flags the iteration as an operator pause, whether the in-stage or the boundary queue read saw it,
 * or as a failed setup. Either one stops the run.
 */
async function applyRunStop(
  iterResult: IterationResult,
  pipelineContext: PipelineContext,
  pipelineResult: PipelineRunResult,
): Promise<void> {
  const boundary = await consumeBoundaryQueue(pipelineContext, pipelineResult);
  if (boundary.pause || boundary.mutated) iterResult.prdDirty = true;
  if (boundary.pause || pipelineResult.operatorPause) iterResult.operatorPause = true;
  if (pipelineResult.setupFailed) iterResult.setupFailed = true;
}

export async function runIteration(
  ctx: SequentialExecutionContext,
  prd: PRD,
  selection: StorySelection,
  iterations: number,
  totalCost: number,
  allStoryMetrics: StoryMetrics[],
): Promise<IterationResult> {
  const { story, storiesToExecute, routing, isBatchExecution } = selection;

  if (ctx.dryRun) {
    const dryRunResult = await handleDryRun({
      prd,
      storiesToExecute,
      routing,
      statusWriter: ctx.statusWriter,
      pluginRegistry: ctx.pluginRegistry,
      runId: ctx.runId,
      totalCost,
      iterations,
    });
    return {
      prd,
      storiesCompletedDelta: dryRunResult.storiesCompletedDelta,
      storiesGateOpenDelta: gateOpenDelta(dryRunResult),
      costDelta: 0,
      prdDirty: dryRunResult.prdDirty,
    };
  }

  const storyStartTime = Date.now();

  // Every story runs in the run's own checkout: nax#2479 put the workflow tree and
  // its git reads in the main checkout, so there is no per-story isolation to
  // resolve here (US-004 removed the worktree execution paths).
  const effectiveWorkdir = ctx.workdir;

  // @design: BUG-114: Persist storyGitRef in prd.json so it survives crashes and restarts.
  // On the first attempt we capture HEAD and save it. On resume we reuse the stored
  // ref (after validating it still exists in git history), so semantic review always
  // diffs from the true start of this story regardless of how many times nax restarted.
  let storyGitRef: string | undefined;
  if (story.storyGitRef && (await isGitRefValid(effectiveWorkdir, story.storyGitRef))) {
    storyGitRef = story.storyGitRef;
  } else {
    storyGitRef = await captureGitRef(effectiveWorkdir);
    if (storyGitRef) {
      story.storyGitRef = storyGitRef;
      await savePRD(prd, ctx.prdPath);
    }
  }

  // PKG-003: Resolve per-package effective config once per story (not per-stage)
  // Thread the CLI profile override through so --profile flags apply to per-package configs.
  // Use profileOverrideFromConfig (passes the round-trippable chain array, not the "a+b" composite).
  const profileOverride = profileOverrideFromConfig(ctx.config);
  // nax#2067: storyPackageDir, never the raw field. "." is truthy, so the raw
  // field would send a ROOT story into loadConfigForWorkdir, which then misses
  // .nax/mono/./config.json and falls back to the root config anyway -- same
  // result, one wasted read and a misleading log line per story.
  const storyPkg = storyPackageDir(story);
  // The reload sees only the profile, not the run's other CLI overrides (`--rules-dir`,
  // `--context-file`), so the root-only keys are re-pinned from the run config itself.
  const effectiveConfig = storyPkg
    ? pinRootOnlyKeys(
        await _iterationRunnerDeps.loadConfigForWorkdir(
          join(ctx.workdir, ".nax", "config.json"),
          storyPkg,
          profileOverride,
        ),
        ctx.config,
      )
    : ctx.config;

  const resolvedWorkdir = storyAbsWorkdir(ctx.workdir, story);

  const pipelineContext: PipelineContext = {
    reportPhase: (phase) => ctx.statusWriter.setPhase(phase),
    config: effectiveConfig,
    rootConfig: ctx.config,
    prd,
    story,
    stories: storiesToExecute,
    runStoryWorkdirs: prd.userStories.map(storyPackageDir),
    routing,
    projectDir: ctx.workdir,
    workdir: resolvedWorkdir,
    naxIgnoreIndex: ctx.naxIgnoreIndex,
    prdPath: ctx.prdPath,
    featureDir: ctx.featureDir,
    hooks: ctx.hooks,
    plugins: ctx.pluginRegistry,
    storyStartTime: new Date().toISOString(),
    storyGitRef: storyGitRef ?? undefined,
    interaction: ctx.interactionChain ?? undefined,
    abortSignal: ctx.abortSignal,
    sessionManager: ctx.sessionManager,
    agentManager: ctx.agentManager,
    pluginProviderCache: ctx.pluginProviderCache,
    providerWeightsCache: ctx.providerWeightsCache,
    runtime: ctx.runtime,
    // US-001: the context producers derive ContextRequest.execRoot from
    // `storyExecRoot(ctx.packageView)` — the documented producer of that field
    // is HERE (`pipeline/types.ts`: "Set once per story in iteration-runner.ts").
    // Omitting it left the whole execRoot thread dead in production: every
    // stage-assembly silently omitted execRoot, so both context providers
    // resolved against the wrong tree.
    //
    // `resolvedWorkdir` is the dial to turn: it is the story's package under the
    // run's checkout, and the registry key it resolves to carries that frame, so
    // `storyExecRoot` returns that same root. The spelling comes from the
    // runtime's own registry — no path is re-derived here (nax#2069).
    packageView: ctx.runtime.packages.resolve(resolvedWorkdir),
  };

  ctx.statusWriter.setPrd(prd);
  ctx.statusWriter.setCurrentStory({
    storyId: story.id,
    title: story.title,
    complexity: routing.complexity,
    tddStrategy: routing.testStrategy,
    model: routing.modelTier,
    attempt: (story.attempts ?? 0) + 1,
    phase: "routing",
  });
  await ctx.statusWriter.update(totalCost, iterations);

  const pipeline = await selectPipeline();
  const pipelineResult = await _iterationRunnerDeps.runPipeline(pipeline, pipelineContext, ctx.eventEmitter);

  // Tear down warm story sessions (implementer + per-role) on escalation so the
  // next attempt opens fresh ACP sessions. Without this, warm-lifetime sessions
  // stay in SessionManager._liveHandles / persist as descriptors, and the next
  // openSession call resumes the prior conversation. The session name (used as
  // the prompt-audit filename prefix) is unchanged — only the underlying ACP
  // session is recreated, so audit correlation by storyId+role is preserved.
  if (pipelineResult.finalAction === "escalate" && ctx.sessionManager) {
    const sessionManager = ctx.sessionManager;
    const liveStorySessions = sessionManager
      .getForStory(story.id)
      .filter((desc) => desc.handle && (desc.state === "RUNNING" || desc.state === "CREATED"));
    for (const desc of liveStorySessions) {
      if (!desc.handle) continue;
      const live = sessionManager.getLiveHandle(desc.handle);
      if (!live) continue;
      try {
        await sessionManager.closeSession(live);
      } catch (err) {
        getLogger().warn("iteration-runner", "Failed to close warm session on escalation — continuing", {
          storyId: story.id,
          sessionName: desc.handle ?? "(no handle)",
          role: desc.role,
          error: errorMessage(err),
        });
      }
    }
  }

  const currentPrd = pipelineResult.context.prd;

  const handlerCtx = {
    config: ctx.config,
    prd: currentPrd,
    prdPath: ctx.prdPath,
    workdir: ctx.workdir,
    featureDir: ctx.featureDir,
    hooks: ctx.hooks,
    feature: ctx.feature,
    totalCost,
    startTime: ctx.startTime,
    runId: ctx.runId,
    pluginRegistry: ctx.pluginRegistry,
    story,
    storiesToExecute,
    routing: pipelineResult.context.routing ?? routing,
    isBatchExecution,
    allStoryMetrics,
    storyGitRef,
    interactionChain: ctx.interactionChain,
    storyStartTime,
    statusWriter: ctx.statusWriter,
    agentManager: ctx.agentManager,
    sessionManager: ctx.sessionManager,
    runtime: ctx.runtime,
    abortSignal: ctx.abortSignal,
  };

  // Collect result from handlers BEFORE GC clearing — pipelineResult.context is the same
  // object as pipelineContext, so clearing agentResult before handlers read
  // agentResult.estimatedCostUsd caused costDelta to always be 0. See #253.
  let iterResult: IterationResult;
  if (pipelineResult.success) {
    const r = await handlePipelineSuccess(handlerCtx, pipelineResult);
    iterResult = {
      prd: r.prd,
      storiesCompletedDelta: r.storiesCompletedDelta,
      storiesGateOpenDelta: gateOpenDelta(r),
      costDelta: r.costDelta,
      prdDirty: r.prdDirty,
      finalAction: pipelineResult.finalAction,
    };
  } else {
    const r = await settleNonSuccess(handlerCtx, pipelineResult);
    iterResult = {
      prd: r.prd,
      storiesCompletedDelta: 0,
      storiesGateOpenDelta: 0,
      costDelta: r.costDelta,
      prdDirty: r.prdDirty,
      finalAction: pipelineResult.finalAction,
      reason: pipelineResult.reason,
      subStoryCount: pipelineResult.subStoryCount,
    };
  }

  await applyRunStop(iterResult, pipelineContext, pipelineResult);

  releaseHeavyPipelineContext(pipelineContext);

  return iterResult;
}

/**
 * Swappable dependencies for testing (avoids mock.module() which leaks in Bun 1.x).
 */
export const _iterationRunnerDeps = {
  loadConfigForWorkdir,
  runPipeline,
  savePrdProgress,
};
