/**
 * Run-start shadow story classification.
 *
 * Records a `classifierDecision` on each unfinished story before execution begins.
 * Shadow only: it never changes routing, and it never fails the run - any
 * throw is logged and the run continues with the original PRD.
 */
import type { NaxConfig } from "../config";
import { getSafeLogger } from "../logger";
import type { PRD, UserStory } from "../prd";
import { savePRD } from "../prd/save";
import { classifyPendingStories } from "../routing/classifier";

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
}

export async function runClassifierStep(options: ClassifierStepOptions, prd: PRD): Promise<PRD> {
  const mode = options.config.routing.classifier?.mode ?? "off";
  if (mode === "off" || options.dryRun) return prd;
  try {
    const next = await _classifierWiringDeps.classifyPendingStories(prd, unfinishedStories(prd), options.config);
    if (next !== prd) await _classifierWiringDeps.savePRD(next, options.prdPath);
    return next;
  } catch (error) {
    getSafeLogger()?.warn("routing", "Classifier step failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return prd;
  }
}
