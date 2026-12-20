/**
 * Shadow story classification: records a starting-rung decision per pending
 * story. Never changes planned routing and never throws a classifier failure.
 */
import type { NaxConfig } from "@/config";
import { getSafeLogger, type Logger } from "@/logger";
import type { ClassifierDecision, PRD, StoryRouting, UserStory } from "@/prd";
import { buildLadder, type Level, pickRung } from "../ladder";
import { createStoryClassify, type StoryClassification } from "./client";
import { levelToComplexity, requiredLevel, type StoryAnswers } from "./decide";

export interface ClassifyPendingDeps {
  classify?: (s: UserStory) => Promise<StoryClassification>;
  now?: () => Date;
  logger?: Logger;
}

type Fallback = NonNullable<ClassifierDecision["fallback"]>;
type ClassifierConfig = NonNullable<NaxConfig["routing"]["classifier"]>;

interface LevelChoice {
  level: Level;
  fallback?: Fallback;
  override?: "ceiling" | "floor";
  answers?: StoryAnswers;
  confidence?: number;
  preferTrait?: string;
}

function chooseLevel(result: StoryClassification, cc: ClassifierConfig): LevelChoice {
  if (result.status === "unavailable") return { level: cc.fallbackLevel, fallback: result.error };
  const kept = { answers: result.answers, confidence: result.confidence };
  if (result.confidence < cc.minConfidence) return { level: cc.fallbackLevel, fallback: "low-confidence", ...kept };
  const req = requiredLevel(result.answers, cc.thresholds);
  return {
    level: req.level,
    ...(req.override ? { override: req.override } : {}),
    ...(result.answers.convention_heavy >= 0.5 ? { preferTrait: "convention-touch" } : {}),
    ...kept,
  };
}

function decide(
  result: StoryClassification,
  cc: ClassifierConfig,
  config: NaxConfig,
  decidedAt: string,
): ClassifierDecision {
  const choice = chooseLevel(result, cc);
  const { level, answers, confidence, override } = choice;
  const rung = pickRung(buildLadder(config), level, choice.preferTrait);
  const fallback = choice.fallback ?? (rung === undefined ? "empty-ladder" : undefined);

  return {
    mode: cc.mode as "shadow" | "apply",
    ...(cc.model !== undefined ? { model: cc.model } : {}),
    level,
    complexity: levelToComplexity(level),
    ...(rung
      ? {
          rung: {
            tier: rung.tier,
            ...(rung.agent !== undefined ? { agent: rung.agent } : {}),
            ...(rung.profileId !== undefined ? { profileId: rung.profileId } : {}),
          },
        }
      : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(answers ? { answers: { ...answers } } : {}),
    ...(override ? { override } : {}),
    ...(fallback ? { fallback } : {}),
    decidedAt,
  };
}

function plannedLevel(story: UserStory): Level | undefined {
  switch (story.routing?.complexity) {
    case "simple":
      return 1;
    case "medium":
      return 2;
    case "complex":
    case "expert":
      return 3;
    default:
      return undefined;
  }
}

function agreesWithPlan(story: UserStory, d: ClassifierDecision): boolean {
  const planned = plannedLevel(story);
  if (planned !== undefined && planned === d.level) return true;
  const profile = story.routing?.agentProfileId;
  return profile !== undefined && profile === d.rung?.profileId;
}

export async function classifyPendingStories(
  prd: PRD,
  stories: readonly UserStory[],
  config: NaxConfig,
  deps: ClassifyPendingDeps = {},
): Promise<PRD> {
  const cc = config.routing.classifier;
  if (cc === undefined || cc.mode === "off") return prd;

  const logger = deps.logger ?? getSafeLogger();
  const now = deps.now ?? (() => new Date());
  const classify = deps.classify ?? createStoryClassify({ model: cc.model, timeoutMs: cc.timeoutMs });
  if (cc.mode === "shadow" && cc.model === undefined) {
    logger?.warn("routing", "routing.classifier.model is not set; classifier decisions will fall back");
  }

  const decisions = new Map<string, ClassifierDecision>();
  for (const story of stories) {
    if (story.routing?.classifierDecision || story.escalations.length > 0) continue;
    const result = await classify(story);
    const decision = decide(result, cc, config, now().toISOString());
    decisions.set(story.id, decision);
    logger?.info("routing", "Classifier decision", {
      storyId: story.id,
      level: decision.level,
      complexity: decision.complexity,
      rung: decision.rung,
      fallback: decision.fallback,
      plannedComplexity: story.routing?.complexity,
      plannedProfileId: story.routing?.agentProfileId,
      agreesWithPlan: agreesWithPlan(story, decision),
    });
  }
  if (decisions.size === 0) return prd;

  return {
    ...prd,
    userStories: prd.userStories.map((s) => {
      const classifierDecision = decisions.get(s.id);
      if (!classifierDecision) return s;
      return { ...s, routing: { ...s.routing, classifierDecision } as StoryRouting };
    }),
  };
}
