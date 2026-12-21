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

export interface ClassifierOperatingInput {
  /** The decision's rung, when apply mode sets the starting rung. */
  start: ClassifierStart | undefined;
  profileTier: string | undefined;
  profileAgent: string | undefined;
  derivedTier: string;
  derivedAgent: string | undefined;
}

/**
 * Profile and derived inputs for `resolveOperatingTier`, with the classifier's rung substituted when
 * it applies. Shared by the routing stage and the tier preview so both announce the same tier (#1575).
 */
export function classifierOperatingInput(
  story: UserStory,
  config: NaxConfig,
  derived: { tier: string; agent: string | undefined },
): ClassifierOperatingInput {
  const start = classifierStartingRung(story, config);
  const routing = story.routing;
  return {
    start,
    profileTier: start ? undefined : routing?.profileModelTier,
    profileAgent: start ? undefined : (routing?.initialAgent ?? routing?.agent),
    derivedTier: start?.tier ?? derived.tier,
    derivedAgent: start ? start.agent : derived.agent,
  };
}
