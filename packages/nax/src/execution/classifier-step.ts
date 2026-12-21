/**
 * Run-start shadow story classification.
 *
 * Records a `classifierDecision` on each ready story before execution begins.
 * Shadow only: it never changes routing, and it never fails the run - any
 * throw is logged and the run continues with the original PRD.
 */
import type { NaxConfig } from "../config";
import { getSafeLogger } from "../logger";
import type { PRD } from "../prd";
import { savePRD } from "../prd/save";
import { classifyPendingStories } from "../routing/classifier";
import { getAllReadyStories } from "./helpers";

export const _classifierWiringDeps = { classifyPendingStories, savePRD };

export interface ClassifierStepOptions {
  prdPath: string;
  dryRun: boolean;
  config: NaxConfig;
}

export async function runClassifierStep(options: ClassifierStepOptions, prd: PRD): Promise<PRD> {
  const mode = options.config.routing.classifier?.mode ?? "off";
  if (mode === "off" || options.dryRun) return prd;
  try {
    const next = await _classifierWiringDeps.classifyPendingStories(prd, getAllReadyStories(prd), options.config);
    if (next !== prd) await _classifierWiringDeps.savePRD(next, options.prdPath);
    return next;
  } catch (error) {
    getSafeLogger()?.warn("routing", "Classifier step failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return prd;
  }
}
