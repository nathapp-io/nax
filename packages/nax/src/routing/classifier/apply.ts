/**
 * Selects the starting rung a story's stored classifier decision may set in apply mode.
 */
import type { ModelTier, NaxConfig } from "@/config";
import type { UserStory } from "@/prd";
import { decisionSettings, sameLevelSettings, sameModels } from "./settings";

export interface ClassifierStart {
  tier: ModelTier;
  agent?: string;
  profileId?: string;
}

/**
 * @design Fallbacks and stale decisions keep today's routing; apply only moves the starting rung.
 * The gate is the CONFIG mode, not `decision.mode`: a decision kept unchanged from a shadow-mode
 * run keeps `mode: "shadow"` yet is still valid for the current settings. Escalations are not
 * consulted here; `resolveOperatingTier` owns them.
 */
export function classifierStartingRung(story: UserStory, config: NaxConfig): ClassifierStart | undefined {
  const cc = config.routing.classifier;
  if (cc?.mode !== "apply") return undefined;
  const decision = story.classifierDecision;
  if (decision?.rung === undefined || decision.fallback !== undefined) return undefined;
  const { settings } = decision;
  if (settings === undefined) return undefined;
  const current = decisionSettings(cc);
  if (!sameLevelSettings(settings, current) || !sameModels(settings, current)) return undefined;
  if (cc.precedence === "plan" && story.routing?.profileModelTier !== undefined) return undefined;
  return { ...decision.rung };
}
