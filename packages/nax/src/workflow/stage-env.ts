/** Builds the StepContext and wires the real steps, sink and advisor into a StoryLoopEnv (Task 10's contract). */
import { join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { resolveWorkflowConfig, WORKFLOW_REVIEW_DEFAULTS } from "@/config";
import { _workflowResumeDeps, headsUpChannel } from "@/execution";
import { getLogger } from "@/logger";
import type { CallContext } from "@/operations/types";
import type { PipelineContext } from "@/pipeline/types";
import { resolveFullSuiteTimeoutSeconds } from "@/quality";
import type { PackageRegistry } from "@/runtime";
import { resolveTestFilePatterns } from "@/test-runners";
import { packageDirRelative } from "@/utils/paths";
import { readRunBaseline } from "@/verification";
import { naxProtectedPaths } from "../agents/nax-protected-paths";
import { createLiveWorkflowAdvisor, dependentsOf } from "./advisor-live";
import { refreshBrief, specPathFor } from "./brief";
import {
  type ApplyConfigChangeResult,
  applyConfigChange,
  configChangeCandidates,
  protectedPathList,
  readBaseScripts,
} from "./config-change";
import { costLimitReached } from "./cost-limit";
import { runStoryGates, runWorkflowSuiteGate } from "./gates";
import { readHead } from "./git";
import { autoCommitTurnEdits, runImplementerTurn } from "./implement";
import { appendLedger, ensureLedger } from "./ledger";
import { storyChangedFiles, storyWorkEvidence } from "./no-work";
import { workflowFeatureDir, workflowRunDir, workflowStoryDir } from "./paths";
import { runReReview } from "./re-review";
import { loadPriorStory, newStoryRecord, upsertStoryRecord } from "./result";
import { _workflowDeps, type StepContext } from "./step-context";
import { storyModelFor } from "./step-model";
import { type StoryLoopEnv, type StoryLoopSteps, turnLabel } from "./story-loop";
import { runStoryReview } from "./story-review";
import { ownUncommitted } from "./stray-files";
import { addRoleTokens } from "./tokens";
import { withToolErrorOutcome } from "./tool-error-outcome";
import type { WorkflowStoryRecord } from "./types";

export const _timeoutFactsDeps = { readRunBaseline, resolveFullSuiteTimeoutSeconds };

function timed<A extends unknown[], R>(
  name: string,
  add: (step: string, ms: number) => void,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const start = _workflowDeps.now();
    try {
      return await fn(...args);
    } finally {
      add(name, _workflowDeps.now() - start);
    }
  };
}

function reportStoryPhase(ctx: PipelineContext, patch: Partial<WorkflowStoryRecord>): void {
  if (typeof patch.phase === "string") ctx.reportPhase?.(patch.phase);
}

export async function buildStoryEnv(
  ctx: PipelineContext,
  callCtx: CallContext,
): Promise<{ sc: StepContext; env: StoryLoopEnv; closeOnError: (reason: string) => Promise<void> }> {
  const feature = ctx.prd.feature;
  const { outputDir, runId } = ctx.runtime;
  const runDir = workflowRunDir(ctx.projectDir, feature, runId);
  const storyDir = workflowStoryDir(runDir, ctx.story.id);
  const workflow = resolveWorkflowConfig(ctx.rootConfig);
  // nax#2550: an unreadable HEAD throws here, into the stage's catch, which stops the run with
  // the story still pending (nax#3288).
  // A story with no base would only fail later, in every diff and work check built on it.
  const base = ctx.storyGitRef ?? (await readHead(ctx.projectDir));
  // US-004 (gate-config-route): the story's step context lives in `current` so a config change can
  // replace it mid-story — every step closure below reads `current`, never the snapshot, or the
  // story's next gate would run the command the change just replaced.
  let current: StepContext = {
    callCtx,
    story: ctx.story,
    config: ctx.config,
    workflow,
    tierOrder: ctx.rootConfig.autoMode.escalation.tierOrder,
    feature,
    projectDir: ctx.projectDir,
    workdir: ctx.workdir,
    runDir,
    outputDir,
    storyDir,
    briefPath: join(storyDir, "brief.md"),
    reportPath: join(storyDir, "report.md"),
    base,
    runSignal: ctx.abortSignal,
    sessionManager: ctx.sessionManager,
    dryRun: ctx.runtime.dryRun === true,
    sessionScratchDir: ctx.sessionScratchDir,
    naxIgnoreIndex: ctx.naxIgnoreIndex,
    resolvedTestPatterns: await resolveTestFilePatterns(
      ctx.config,
      ctx.projectDir,
      packageDirRelative(ctx.projectDir, ctx.workdir),
    ),
    contextMarkdown: ctx.contextMarkdown,
    featureContextMarkdown: ctx.featureContextMarkdown,
    constitution: ctx.constitution?.content,
  };

  await ensureLedger(runDir, runId, feature);
  const priorStory = await loadPriorStory(workflowFeatureDir(ctx.projectDir, feature), runId, ctx.story.id);
  const prior = priorStory?.record ?? null;
  const resume = resumablePrior(prior, ctx.story.id);
  const resumeRecord: WorkflowStoryRecord | null = resume ? { ...resume, maxRounds: workflow.maxFixRounds } : null;
  let record: WorkflowStoryRecord =
    resumeRecord ?? newStoryRecord(ctx.story.id, workflow.maxFixRounds, new Date().toISOString());
  const header = { runId, feature };
  await upsertStoryRecord(runDir, header, record);
  if (resume && priorStory) {
    await carryOverArtifacts(workflowStoryDir(priorStory.runDir, ctx.story.id), storyDir, ctx.story.id);
    await appendLedger(runDir, ctx.story.id, `resumed at round ${resume.round} (prior record, warm session gone)`);
    getLogger().info("workflow", "Resuming story from a prior run", { storyId: ctx.story.id, round: resume.round });
  }

  const addTiming = (step: string, ms: number): void => {
    record = { ...record, timings: { ...record.timings, [step]: (record.timings[step] ?? 0) + ms } };
  };
  const costLimit = ctx.rootConfig.execution.costLimit;
  // nax#2491 P8: after an agent step, say what became of any session's repeated tool errors.
  const toolErrors = <T>(label: string, run: () => Promise<T>): Promise<T> =>
    withToolErrorOutcome(
      { outputDir, feature, runId, storyId: ctx.story.id, now: () => _workflowDeps.now() },
      `${ctx.story.id} ${label}`,
      run,
    );
  // US-004 (gate-config-route): the package identity a config change is applied to, and the
  // registry a change re-reads. Both are fixed for the story; only the context is replaced.
  const configSteps = configChangeSteps({
    current: () => current,
    replace: (next) => {
      current = next;
    },
    packageDir: packageDirRelative(ctx.projectDir, ctx.workdir) ?? "",
    registry: callCtx.runtime.packages,
  });
  const steps: StoryLoopSteps = {
    implement: timed("implement", addTiming, (turn) =>
      toolErrors(turnLabel(turn), () => runImplementerTurn(current, turn)),
    ),
    gates: timed("gates", addTiming, () => runStoryGates(current)),
    fullSuite: timed("full-suite", addTiming, () => runWorkflowSuiteGate(current)),
    timeoutFacts: async () => {
      const baseline = await _timeoutFactsDeps.readRunBaseline(current.projectDir, current.feature);
      return {
        baselineTimedOut: baseline?.kind === "no-baseline" && baseline.reason === "timeout",
        limitSeconds: _timeoutFactsDeps.resolveFullSuiteTimeoutSeconds(current.config),
      };
    },
    storyReview: timed("story-review", addTiming, (concerns, gates, options) =>
      toolErrors("story-review", async () => {
        // US-001: the brief is rewritten here, so a ruling the loop recorded after the story
        // started is in the copy the reviewer reads. A failed refresh leaves the previous one.
        await refreshBrief(current);
        return runStoryReview(current, concerns, gates, options);
      }),
    ),
    reReview: timed("re-review", addTiming, (round, findings, fixBase) =>
      toolErrors(`re-review r${round}`, async () => {
        await refreshBrief(current);
        return runReReview(current, round, findings, fixBase);
      }),
    ),
    // nax#2550: both throw on a git failure. The story loop does not catch them, so the stage closes the
    // story gate-open rather than fix against a base or a dirty list that git never reported.
    head: () => readHead(current.projectDir),
    uncommitted: () => ownUncommitted(current),
    // US-002: a fix round that changed nothing is not worth a re-review. Both reads throw on a git
    // failure, which the loop reads as "not empty" — it re-reviews rather than skipping the round.
    fixDiffEmpty: async (fixBase) => {
      const [head, dirty] = await Promise.all([readHead(current.projectDir), ownUncommitted(current)]);
      return head === fixBase && dirty.length === 0;
    },
    workProduced: () => storyWorkEvidence(current),
    // US-005: the evidence and fallback the interrupt path reads. `workSinceBase` throws on a git
    // failure like the checks above, and the continue turn says so in its prompt instead of claiming
    // nothing changed; `autoCommitDirty` is best effort and never throws.
    workSinceBase: () => storyChangedFiles(current),
    autoCommitDirty: () => autoCommitTurnEdits(current),
    reportExists: () => Bun.file(current.reportPath).exists(),
    modelFor: storyModelFor(current),
    costExceeded: () => costLimitReached(costLimit, ctx.runtime),
    ...configSteps,
  };
  const env: StoryLoopEnv = {
    storyId: ctx.story.id,
    maxFixRounds: workflow.maxFixRounds,
    parallelReview: (workflow.review ?? WORKFLOW_REVIEW_DEFAULTS).parallelWithSuite === true,
    steps,
    advisor: createLiveWorkflowAdvisor({
      advisor: _workflowDeps.createAdvisor({
        callCtx,
        repoRoot: ctx.projectDir,
        outputDir,
        feature,
        runId,
        specPath: await specPathFor(feature, ctx.projectDir),
        workdir: ctx.workdir,
        ...headsUpChannel(ctx),
      }),
      feature,
      storyId: ctx.story.id,
      dependents: dependentsOf(ctx.prd, ctx.story.id),
    }),
    aborted: () => ctx.abortSignal?.aborted === true,
    sink: {
      update: async (patch) => {
        reportStoryPhase(ctx, patch);
        // Per-role tokens add to a resumed record's prior totals instead of replacing them.
        const tokens = patch.tokensByRole
          ? { tokensByRole: addRoleTokens(record.tokensByRole ?? {}, patch.tokensByRole) }
          : {};
        record = { ...record, ...patch, ...tokens };
        await upsertStoryRecord(runDir, header, record);
      },
      ledger: (text, options) => appendLedger(runDir, ctx.story.id, text, options),
      // US-004: appended, never patched over. `update`'s shallow spread would replace an earlier
      // list (including one a resumed record already carried) with this one entry.
      recordConfigChange: async (entry) => {
        record = { ...record, configChanges: [...(record.configChanges ?? []), entry] };
        await upsertStoryRecord(runDir, header, record);
      },
    },
    resume: resumeRecord,
    // US-005: the limits a story loop continues an interrupted turn under (US-006/US-007 read them).
    interrupt: {
      maxAttempts: workflow.interruptRetry.maxAttempts,
      implementMs: workflow.timeouts.implementMs,
      fixMs: workflow.timeouts.fixMs,
    },
  };
  // Error containment (W-R3): the stage swallowed a non-abort error, so close the record gate-open
  // rather than leave it mid-loop. Best-effort, like the ledger line.
  const closeOnError = async (reason: string): Promise<void> => {
    try {
      record = {
        ...record,
        state: "complete-gate-open",
        reason: `workflow error: ${reason}`,
        phase: "closed",
        endedAt: new Date().toISOString(),
      };
      await upsertStoryRecord(runDir, header, record);
      reportStoryPhase(ctx, record);
    } catch (err) {
      getLogger().debug("workflow", "Record close failed on the error path", {
        storyId: ctx.story.id,
        error: errorMessage(err),
      });
    }
  };
  return { sc: current, env, closeOnError };
}

/** Where a config change is applied and what it re-reads: fixed per story, unlike the context. */
interface ConfigStepWiring {
  /** The story's step context as it stands now — a change replaces it, so read it per call. */
  readonly current: () => StepContext;
  /** Swap in the context a change produced; every later step closes over the holder, not the value. */
  readonly replace: (next: StepContext) => void;
  /** The story's package dir relative to the repo root; `""` (or `"."`) is the repo root itself. */
  readonly packageDir: string;
  /** The run's package registry: a change re-reads the package's config through it. */
  readonly registry: PackageRegistry;
}

/**
 * US-004 (gate-config-route, #2897/#2898): the two config steps `buildStoryEnv` wires.
 *
 * `configFacts` is what the implementer-question advisor is told — the paths no session may write,
 * the gate commands the story runs today, and the changes nax's rule allows for the red gates. The
 * scripts behind the candidates are read at the story's BASE commit, so a session that edits the
 * manifest mid-story cannot offer itself a new command.
 *
 * `applyConfigChange` runs US-003's transaction and, on success, swaps the reloaded config and the
 * refreshed package view into the story's context. That swap is what makes the story's next gate
 * run the changed command: the gate ops read theirs through `callCtx.packageView.select(...)`.
 */
function configChangeSteps(w: ConfigStepWiring): Required<Pick<StoryLoopSteps, "configFacts" | "applyConfigChange">> {
  return {
    configFacts: async (redGates) => {
      const sc = w.current();
      const commands = sc.config.quality.commands;
      const facts = { protectedPaths: protectedPathList(naxProtectedPaths()), commands };
      // The repo-root config is cached for the whole run, so a change there could only reach the
      // next run: the rule offers nothing for that package.
      if (w.packageDir === "" || w.packageDir === ".") return { ...facts, candidates: [] };
      // A base manifest that is missing, unreadable or not JSON declares no scripts, which leaves
      // the advisor `answer` and `hold` — the facts still say what the gates run today.
      const scripts = await readBaseScripts(sc.projectDir, sc.base, w.packageDir);
      return { ...facts, candidates: configChangeCandidates({ redGates, commands, scripts }) };
    },
    applyConfigChange: async (change) => {
      const sc = w.current();
      const result = await applyConfigChange({
        projectDir: sc.projectDir,
        packageDir: w.packageDir,
        base: sc.base,
        change,
        currentConfig: sc.config,
        registry: w.registry,
      });
      if (result.outcome.applied) w.replace(withChangedConfig(sc, result));
      return result.outcome;
    },
  };
}

/**
 * The story's step context after an applied change: the reloaded config, and a call context whose
 * package view is the refreshed one. Both move together — a config without its view would leave the
 * gates selecting from the view the change replaced.
 */
function withChangedConfig(sc: StepContext, changed: ApplyConfigChangeResult): StepContext {
  const config = changed.config ?? sc.config;
  const callCtx = changed.packageView ? { ...sc.callCtx, config, packageView: changed.packageView } : sc.callCtx;
  return { ...sc, config, callCtx };
}

/**
 * US-003 (nax#2511) — which prior workflow record this run resumes into.
 *
 * A crash during the first implement turn leaves nothing to resume into: start the
 * story over (a new session sees the uncommitted edits in the tree). Mid-loop records
 * resume (spec §10) — but only in the default `"auto"` mode: `--fresh` /
 * `--no-resume` restart the story from the top, which is the only signal that tells a
 * deliberate restart apart from a crash (workflow mode leaves the PRD story's `status`
 * and `attempts` untouched). The ignored record is logged and left on disk; this run
 * simply starts a fresh one and never reads the old one.
 *
 * Its own function so the resume decision does not grow `buildStoryEnv`, which is
 * close to its complexity budget, and so the phase rule reads in one place.
 */
function resumablePrior(prior: WorkflowStoryRecord | null, storyId: string): WorkflowStoryRecord | null {
  if (prior === null || prior.phase === "implement") return null;
  const mode = _workflowResumeDeps.mode;
  if (mode === "auto") return prior;
  getLogger().info("workflow", `Ignoring a prior run's workflow record (resume mode ${mode})`, {
    storyId,
    round: prior.round,
    phase: prior.phase,
  });
  return null;
}

/** The resumed implementer and reviewers read brief.md / report.md from this run's story dir (spec §10). */
async function carryOverArtifacts(priorStoryDir: string, storyDir: string, storyId: string): Promise<void> {
  for (const name of ["brief.md", "report.md"]) {
    const src = Bun.file(join(priorStoryDir, name));
    try {
      if (await src.exists()) await Bun.write(join(storyDir, name), src);
    } catch (err) {
      getLogger().warn("workflow", `Could not carry ${name} over from the prior run`, {
        storyId,
        error: errorMessage(err),
      });
    }
  }
}
