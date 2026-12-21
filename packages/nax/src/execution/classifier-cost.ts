/**
 * Cost-ledger rows for story-classifier spend. The classifier is not an agent dispatch, so the
 * dispatch-event cost middleware never sees it; the run-start step records its rows directly.
 */
import type { ClassifierDecision } from "../prd";
import type { CostEvent } from "../runtime";
import { COST_ROW_SCHEMA_VERSION } from "../runtime/middleware";
import { NAX_COMMIT, NAX_VERSION } from "../version";

export const CLASSIFIER_STAGE = "classifier";

export interface ClassifierCostContext {
  runId: string;
  projectKey: string;
  featureName: string;
}

/**
 * The row for one decision a model call produced; undefined when the call reported no usage.
 *
 * @design `costUsd` is the decision's own estimate (the classifier catalog's rates), so the row is
 * an estimate: no wire cost exists. An unpriced decision still records its tokens at zero cost and
 * names no pricing source, rather than claiming a card that was never found.
 */
export function classifierCostEvent(
  storyId: string,
  decision: ClassifierDecision,
  ctx: ClassifierCostContext,
): CostEvent | undefined {
  const { usage } = decision;
  if (usage === undefined) return undefined;
  const costUsd = decision.costUsd ?? 0;
  return {
    ts: Date.parse(decision.decidedAt),
    runId: ctx.runId,
    projectKey: ctx.projectKey,
    schemaVersion: COST_ROW_SCHEMA_VERSION,
    agentName: CLASSIFIER_STAGE,
    model: decision.model ?? "unknown",
    stage: CLASSIFIER_STAGE,
    sessionRole: CLASSIFIER_STAGE,
    featureName: ctx.featureName,
    storyId,
    tokens: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      ...(usage.cacheReadTokens !== undefined ? { cacheRead: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens !== undefined ? { cacheWrite: usage.cacheWriteTokens } : {}),
    },
    estimatedCostUsd: costUsd,
    exactCostUsd: 0,
    costUsd,
    confidence: "estimated",
    ...(decision.costUsd !== undefined ? { pricingSource: "catalog-rates" as const } : {}),
    naxVersion: NAX_VERSION,
    naxCommit: NAX_COMMIT,
    // The decision keeps no call latency; the field is required, so 0 means "not measured".
    durationMs: 0,
  };
}
