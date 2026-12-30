/**
 * Story classification (shadow and apply modes): records a starting-rung decision per pending
 * story and never throws a classifier failure. The record itself does not change routing; in
 * apply mode its effect lives in the routing stage.
 */

import { lookupClassifierPricing } from "@/agents/catalog";
import { estimateCostUsd, type Pricing } from "@/agents/cost";
import type { ModelTier, NaxConfig } from "@/config";
import { getSafeLogger, type Logger } from "@/logger";
import type { ClassifierDecision, PRD, UserStory } from "@/prd";
import { buildLadder, type Level, pickRung } from "../ladder";
import { type ClassifierUsage, createStoryClassify, modelList, type StoryClassification } from "./client";
import { clampAnswers, levelToComplexity, requiredLevel, type StoryAnswers } from "./decide";
import { decisionSettings, revisitOf } from "./settings";

/** Timer seam for the step deadline; the handle type matches the repo's other injectable timers. */
export interface DeadlineTimers {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> | number;
  clearTimeout(handle: ReturnType<typeof setTimeout> | number): void;
}

const realTimers: DeadlineTimers = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export interface ClassifyPendingDeps {
  classify?: (s: UserStory) => Promise<StoryClassification>;
  /** Rate card lookup for `provider`, `model`; defaults to the nax-ai classifier catalog. */
  pricing?: (provider: string, model: string) => Promise<Pricing | undefined>;
  /**
   * Called once per story a model was asked about this run, with the decision just made.
   * Not called for stories kept as-is or re-derived from stored answers: no call was made.
   */
  onAsked?: (story: UserStory, decision: ClassifierDecision) => void;
  timers?: DeadlineTimers;
  now?: () => Date;
  logger?: Logger;
}

type Fallback = NonNullable<ClassifierDecision["fallback"]>;
type ClassifierConfig = NonNullable<NaxConfig["routing"]["classifier"]>;

interface LevelChoice {
  level: Level;
  fallback?: Fallback;
  override?: "ceiling" | "floor" | "ac-floor";
  answers?: StoryAnswers;
  confidence?: number;
  preferTrait?: string;
}

function chooseLevel(result: StoryClassification, cc: ClassifierConfig, acCount: number): LevelChoice {
  if (result.status === "unavailable") return { level: cc.fallbackLevel, fallback: result.error };
  const kept = { answers: result.answers, confidence: result.confidence };
  if (result.confidence < cc.minConfidence) return { level: cc.fallbackLevel, fallback: "low-confidence", ...kept };
  const req = requiredLevel(result.answers, cc.thresholds, cc.floorFlags, {
    acCount,
    ...(cc.floorAcCount !== undefined ? { floorAcCount: cc.floorAcCount } : {}),
  });
  return {
    level: req.level,
    ...(req.override ? { override: req.override } : {}),
    ...(result.answers.convention_heavy >= 0.5 ? { preferTrait: "convention-touch" } : {}),
    ...kept,
  };
}

/** The model that answered, else the primary configured model. */
function modelOf(result: StoryClassification, cc: ClassifierConfig): string | undefined {
  if (result.status === "answered") return result.model;
  return typeof cc.model === "string" ? cc.model : cc.model?.[0];
}

/** Usage and its estimated cost, as recorded on a decision. */
interface Spend {
  usage?: ClassifierUsage;
  costUsd?: number;
}

/** The mode a decision records: "apply" only while the config is in apply mode. */
function modeOf(cc: ClassifierConfig): ClassifierDecision["mode"] {
  return cc.mode === "apply" ? "apply" : "shadow";
}

function decide(
  mode: ClassifierDecision["mode"],
  story: UserStory,
  result: StoryClassification,
  cc: ClassifierConfig,
  config: NaxConfig,
  decidedAt: string,
  spend: Spend,
): ClassifierDecision {
  const choice = chooseLevel(result, cc, story.acceptanceCriteria.length);
  const model = modelOf(result, cc);
  const { level, answers, confidence, override } = choice;
  const rung = pickRung(buildLadder(config), level, choice.preferTrait);
  const fallback = choice.fallback ?? (rung === undefined ? "empty-ladder" : undefined);

  return {
    mode,
    ...(model !== undefined ? { model } : {}),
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
    settings: decisionSettings(cc),
    ...(spend.usage ? { usage: { ...spend.usage } } : {}),
    ...(spend.costUsd !== undefined ? { costUsd: spend.costUsd } : {}),
    decidedAt,
  };
}

/**
 * Estimated USD for `usage`, priced at `model`'s rates; undefined when there is no usage, no
 * rate card, or the lookup fails (the cost is a convenience, never a reason to lose a decision).
 *
 * @design When a fallback model answered after another burned tokens, the whole usage is priced
 * at the answering model's rates: close enough for an estimate, and the exact split is not kept.
 */
async function priceUsage(
  usage: ClassifierUsage | undefined,
  model: string | undefined,
  pricing: NonNullable<ClassifyPendingDeps["pricing"]>,
): Promise<number | undefined> {
  if (usage === undefined || model === undefined) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  try {
    const rates = await pricing(model.slice(0, slash), model.slice(slash + 1));
    return rates === undefined ? undefined : estimateCostUsd(usage, rates);
  } catch {
    return undefined;
  }
}

/** Rebuild a stored decision's answered result so the level is re-derived under the current settings. */
function storedResult(d: ClassifierDecision): StoryClassification | undefined {
  const answers = d.answers === undefined ? undefined : clampAnswers(d.answers);
  if (answers === undefined || d.confidence === undefined || d.model === undefined) return undefined;
  return { status: "answered", model: d.model, answers, confidence: d.confidence, latencyMs: 0 };
}

/**
 * The tier the planner's routing sends this story to: the story's own `modelTier`, else its planned
 * complexity through `autoMode.complexityRouting` (same lookup as `complexityToModelTier`, kept local
 * to avoid importing the router). Undefined when neither says: the audit does not invent a tier.
 */
function plannedTier(story: UserStory, config: NaxConfig): ModelTier | undefined {
  const routing = story.routing;
  if (routing?.modelTier !== undefined) return routing.modelTier;
  if (routing?.complexity === undefined) return undefined;
  const entry = config.autoMode?.complexityRouting?.[routing.complexity];
  if (entry === undefined) return undefined;
  return typeof entry === "string" ? entry : entry.tier;
}

/**
 * @design Agreement is judged on the tier each side would run the story on, not on complexity
 * labels: with calibrated thresholds, classifier level 1 means "the fast tier is enough", which
 * covers stories the planner labels "medium" when complexityRouting sends medium to fast.
 */
function agreesWithPlan(story: UserStory, d: ClassifierDecision, config: NaxConfig): boolean {
  const tier = plannedTier(story, config);
  if (tier !== undefined && tier === d.rung?.tier) return true;
  const profile = story.routing?.agentProfileId;
  return profile !== undefined && profile === d.rung?.profileId;
}

const CLASSIFY_CONCURRENCY = 4;

/** The step deadline: `isDone` flips and `promise` resolves (undefined) when it passes. */
interface Expired {
  readonly promise: Promise<undefined>;
  isDone(): boolean;
}

/**
 * Run `fn` over items with at most `limit` in flight; results keep input order. Once `expired`
 * resolves, no new item starts and in-flight ones are abandoned: those slots stay undefined.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  expired: Expired,
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = new Array(items.length).fill(undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length && !expired.isDone()) {
      const i = next++;
      const result = await Promise.race([fn(items[i] as T), expired.promise]);
      if (!expired.isDone()) out[i] = result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const DEADLINE_MARGIN_MS = 30_000;

/**
 * @design Bounds run start. Each call is already bounded (timeoutMs, once per configured model),
 * so a healthy-but-slow model is what grows the step with story count. The deadline allows two full
 * attempts through the model list plus a margin: far above a healthy batch, far below an
 * unbounded one. Stories cut off get NO decision (not a `timeout` fallback): the cut says
 * nothing about the story, and an undecided story is classified again on the next run.
 */
function deadlineMs(cc: ClassifierConfig): number {
  return cc.timeoutMs * Math.max(modelList(cc.model).length, 1) * 2 + DEADLINE_MARGIN_MS;
}

/** Failure isolation: a rejecting classify becomes an `error` result for that story only. */
async function safeClassify(
  classify: (s: UserStory) => Promise<StoryClassification>,
  story: UserStory,
): Promise<StoryClassification> {
  try {
    return await classify(story);
  } catch {
    return { status: "unavailable", error: "error", latencyMs: 0 };
  }
}

/**
 * Split stories into those that need a model call and those re-derived now from stored answers
 * (returned as decisions). Stories with a current decision, or an escalation, are left alone.
 */
function planStories(
  stories: readonly UserStory[],
  cc: ClassifierConfig,
  config: NaxConfig,
  decidedAt: string,
  logger: Logger | null | undefined,
): { toAsk: UserStory[]; decisions: Map<string, ClassifierDecision> } {
  const current = decisionSettings(cc);
  const decisionMode = modeOf(cc);
  const toAsk: UserStory[] = [];
  const decisions = new Map<string, ClassifierDecision>();
  for (const story of stories) {
    if (story.escalations.length > 0) continue;
    const stored = story.classifierDecision;
    const revisit = revisitOf(stored, current);
    if (revisit === "keep") continue;
    const result = revisit === "recompute" && stored ? storedResult(stored) : undefined;
    if (!stored || !result) {
      toAsk.push(story);
      continue;
    }
    const spend: Spend = {
      ...(stored.usage ? { usage: stored.usage } : {}),
      ...(stored.costUsd !== undefined ? { costUsd: stored.costUsd } : {}),
    };
    const decision = decide(decisionMode, story, result, cc, config, decidedAt, spend);
    decisions.set(story.id, decision);
    logger?.info("routing", "Classifier decision recomputed from stored answers", {
      storyId: story.id,
      level: decision.level,
      previousLevel: stored.level,
    });
  }
  return { toAsk, decisions };
}

function logDecision(
  logger: Logger | null | undefined,
  story: UserStory,
  decision: ClassifierDecision,
  result: StoryClassification,
  config: NaxConfig,
): void {
  logger?.info("routing", "Classifier decision", {
    storyId: story.id,
    level: decision.level,
    complexity: decision.complexity,
    rung: decision.rung,
    fallback: decision.fallback,
    model: decision.model,
    failedModels: result.failed,
    usage: decision.usage,
    costUsd: decision.costUsd,
    plannedComplexity: story.routing?.complexity,
    plannedTier: plannedTier(story, config),
    plannedProfileId: story.routing?.agentProfileId,
    agreesWithPlan: agreesWithPlan(story, decision, config),
  });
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
  const classify =
    deps.classify ??
    createStoryClassify({
      model: cc.model,
      timeoutMs: cc.timeoutMs,
      ...(config.agent?.native?.gateway !== undefined ? { gateway: config.agent.native.gateway } : {}),
    });
  if (cc.model === undefined) {
    logger?.warn("routing", "routing.classifier.model is not set; classifier decisions will fall back");
  }

  const decidedAt = now().toISOString();
  const decisionMode = modeOf(cc);
  const { toAsk, decisions } = planStories(stories, cc, config, decidedAt, logger);
  const results = await classifyWithDeadline(toAsk, classify, cc, deps.timers ?? realTimers, logger);
  const pricing = deps.pricing ?? lookupClassifierPricing;
  for (const [i, story] of toAsk.entries()) {
    const result = results[i];
    if (result === undefined) continue;
    const costUsd = await priceUsage(result.usage, modelOf(result, cc), pricing);
    const spend: Spend = {
      ...(result.usage ? { usage: result.usage } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
    const decision = decide(decisionMode, story, result, cc, config, decidedAt, spend);
    decisions.set(story.id, decision);
    deps.onAsked?.(story, decision);
    logDecision(logger, story, decision, result, config);
  }
  if (decisions.size === 0) return prd;

  return {
    ...prd,
    userStories: prd.userStories.map((s) => {
      const classifierDecision = decisions.get(s.id);
      if (!classifierDecision) return s;
      return { ...s, classifierDecision };
    }),
  };
}

/** Classify `stories` under the step deadline; slots the deadline cut off are undefined. */
async function classifyWithDeadline(
  stories: readonly UserStory[],
  classify: (s: UserStory) => Promise<StoryClassification>,
  cc: ClassifierConfig,
  timers: DeadlineTimers,
  logger: Logger | null | undefined,
): Promise<Array<StoryClassification | undefined>> {
  if (stories.length === 0) return [];
  let done = false;
  let handle: ReturnType<typeof setTimeout> | number | undefined;
  const promise = new Promise<undefined>((resolve) => {
    handle = timers.setTimeout(() => {
      done = true;
      resolve(undefined);
    }, deadlineMs(cc));
  });
  const expired: Expired = { promise, isDone: () => done };
  try {
    const results = await mapBounded(stories, CLASSIFY_CONCURRENCY, (story) => safeClassify(classify, story), expired);
    if (done) {
      logger?.warn("routing", "Classifier deadline reached; unfinished stories get no decision this run", {
        unfinished: results.filter((r) => r === undefined).length,
        total: stories.length,
      });
    }
    return results;
  } finally {
    if (handle !== undefined) timers.clearTimeout(handle);
  }
}
