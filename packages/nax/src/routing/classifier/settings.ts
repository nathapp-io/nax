/**
 * The classifier settings recorded on each decision, and the comparison that tells
 * a later run whether a stored decision still reflects the current config.
 */
import type { NaxConfig } from "@/config";
import type { ClassifierDecision, ClassifierDecisionSettings } from "@/prd";
import { modelList } from "./client";

type ClassifierConfig = NonNullable<NaxConfig["routing"]["classifier"]>;

export function decisionSettings(cc: ClassifierConfig): ClassifierDecisionSettings {
  return {
    thresholds: { level2At: cc.thresholds.level2At, level3At: cc.thresholds.level3At },
    floorFlags: [...cc.floorFlags],
    ...(cc.floorAcCount !== undefined ? { floorAcCount: cc.floorAcCount } : {}),
    minConfidence: cc.minConfidence,
    fallbackLevel: cc.fallbackLevel,
    models: [...modelList(cc.model)],
  };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** True when every setting that shapes the level (not the model list) matches. */
export function sameLevelSettings(a: ClassifierDecisionSettings, b: ClassifierDecisionSettings): boolean {
  return (
    a.thresholds.level2At === b.thresholds.level2At &&
    a.thresholds.level3At === b.thresholds.level3At &&
    sameList(a.floorFlags, b.floorFlags) &&
    a.floorAcCount === b.floorAcCount &&
    a.minConfidence === b.minConfidence &&
    a.fallbackLevel === b.fallbackLevel
  );
}

export const sameModels = (a: ClassifierDecisionSettings, b: ClassifierDecisionSettings): boolean =>
  sameList(a.models, b.models);

/** What a pending story needs: nothing, a model call, or a re-derivation from its stored answers. */
export type Revisit = "keep" | "ask" | "recompute";

/**
 * @design A decision is final only for the settings it was made under. A changed model list
 * re-asks (another model may answer differently). Changed level settings re-derive the level
 * from the stored answers without a model call; with no answers to re-derive from (a fallback
 * decision) the model is asked again. A decision from before settings were recorded is "settings
 * unknown": it is re-derived from its answers when it has them, else asked again.
 */
export function revisitOf(decision: ClassifierDecision | undefined, current: ClassifierDecisionSettings): Revisit {
  if (decision === undefined) return "ask";
  const derivable = decision.answers !== undefined && decision.confidence !== undefined && decision.model !== undefined;
  const { settings } = decision;
  if (settings === undefined) return derivable ? "recompute" : "ask";
  if (!sameModels(settings, current)) return "ask";
  if (sameLevelSettings(settings, current)) return "keep";
  return derivable ? "recompute" : "ask";
}
