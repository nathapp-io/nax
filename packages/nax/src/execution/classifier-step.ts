/**
 * Run-start shadow story classification.
 *
 * Records a `classifierDecision` on each unfinished story before execution begins.
 * Shadow only: it never changes routing, and it never fails the run - any
 * throw is logged and the run continues with the original PRD.
 */
import type { NaxConfig } from "../config";
import { getSafeLogger } from "../logger";
import type { ClassifierDecision, PRD, UserStory } from "../prd";
import { savePRD } from "../prd/save";
import { classifyPendingStories } from "../routing/classifier";
import type { NaxRuntime } from "../runtime";
import { classifierCostEvent } from "./classifier-cost";

export const _classifierWiringDeps = { classifyPendingStories, savePRD };

/**
 * @design Every story still to run, not only dependency-ready ones: classification does not
 * depend on execution order, and this step runs once, so a dependent story skipped here would
 * stay unclassified for the whole run. Finished (`passes`), `skipped` and `failed` stories are
 * left out - the runner will not pick them up. `paused` and `blocked` stay in: they can resume
 * and then need a rung.
 */
function unfinishedStories(prd: PRD): UserStory[] {
  return prd.userStories.filter((s) => !s.passes && s.status !== "skipped" && s.status !== "failed");
}

export interface ClassifierStepOptions {
  prdPath: string;
  dryRun: boolean;
  config: NaxConfig;
  runId: string;
  feature: string;
  runtime: Pick<NaxRuntime, "costAggregator" | "projectKey">;
}

interface AskedDecision {
  storyId: string;
  decision: ClassifierDecision;
}

/**
 * Record one cost row per decision a model call produced. Total: a throwing aggregator is logged
 * per row and never reaches the caller, so the decisions are kept and the run goes on.
 */
function recordClassifierCost(options: ClassifierStepOptions, asked: readonly AskedDecision[]): void {
  const ctx = { runId: options.runId, projectKey: options.runtime.projectKey, featureName: options.feature };
  for (const { storyId, decision } of asked) {
    try {
      const event = classifierCostEvent(storyId, decision, ctx);
      if (event !== undefined) options.runtime.costAggregator.record(event);
    } catch (error) {
      getSafeLogger()?.warn("routing", "Classifier cost row not recorded", {
        storyId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function runClassifierStep(options: ClassifierStepOptions, prd: PRD): Promise<PRD> {
  const mode = options.config.routing.classifier?.mode ?? "off";
  if (mode === "off" || options.dryRun) return prd;
  try {
    const asked: AskedDecision[] = [];
    const next = await _classifierWiringDeps.classifyPendingStories(prd, unfinishedStories(prd), options.config, {
      onAsked: (story, decision) => void asked.push({ storyId: story.id, decision }),
    });
    recordClassifierCost(options, asked);
    if (next !== prd) await _classifierWiringDeps.savePRD(next, options.prdPath);
    return next;
  } catch (error) {
    getSafeLogger()?.warn("routing", "Classifier step failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return prd;
  }
}
