/**
 * Story classifier client on the nax-agent native classify factory.
 *
 * Total by construction: every failure maps to an `unavailable` result, so the
 * returned function never rejects and nothing retries.
 */
import { type ClassifyResult, createNativeClassify } from "@nathapp/nax-agent";
import type { UserStory } from "@/prd";
import { clampAnswers, type StoryAnswers } from "./decide";
import { STORY_QUESTIONS, storyState } from "./questions";

type ClassifyError = "no-model" | "provider" | "unknown_model" | "error" | "timeout" | "malformed";

/** A model that gave no usable answer for this story, in the order it was tried. */
export interface FailedAttempt {
  model: string;
  error: ClassifyError;
}

type AnsweredResult = Extract<ClassifyResult, { status: "answered" }>;

/** Tokens a classify call used; nax-ai's shape, summed over every model tried for a story. */
export type ClassifierUsage = NonNullable<AnsweredResult["usage"]>;

export type StoryClassification =
  | {
      status: "answered";
      model: string;
      answers: StoryAnswers;
      confidence: number;
      latencyMs: number;
      /** Models tried before the one that answered; absent when the first answered. */
      failed?: FailedAttempt[];
      /** Tokens used by every attempt for this story; absent when none reported usage. */
      usage?: ClassifierUsage;
    }
  | {
      status: "unavailable";
      error: ClassifyError;
      latencyMs: number;
      failed?: FailedAttempt[];
      usage?: ClassifierUsage;
    };

type ClassifyAnswer = AnsweredResult["answers"][string];
type ScoreAnswer = Extract<ClassifyAnswer, { type: "score" }>;
type BoolAnswer = Extract<ClassifyAnswer, { type: "bool" }>;
type NativeClassify = ReturnType<typeof createNativeClassify>;
type NativeOutcome = Awaited<ReturnType<NativeClassify>>;
type UnavailableError = ClassifyError;

/** Injectable seams: tests supply the classify factory and the clock. */
export const _storyClassifierDeps = {
  createClassify: (opts: Parameters<typeof createNativeClassify>[0]): NativeClassify => createNativeClassify(opts),
  now: (): number => performance.now(),
};

const isScore = (a: ClassifyAnswer | undefined): a is ScoreAnswer => a?.type === "score";
const isBool = (a: ClassifyAnswer | undefined): a is BoolAnswer => a?.type === "bool";

/** Map nax-ai answers to plain numbers: bool to probability, score to score. */
function toPlain(answers: Readonly<Record<string, ClassifyAnswer>>): {
  raw: Record<string, unknown>;
  confidence: number | undefined;
} {
  const raw: Record<string, unknown> = {};
  let confidence: number | undefined;
  for (const [key, answer] of Object.entries(answers ?? {})) {
    if (key === "difficulty") {
      if (!isScore(answer)) continue;
      raw[key] = answer.score;
      if (typeof answer.confidence === "number" && Number.isFinite(answer.confidence)) confidence = answer.confidence;
    } else if (isBool(answer)) {
      raw[key] = answer.probability;
    }
  }
  return { raw, confidence };
}

type Attempt = (
  | { status: "answered"; answers: StoryAnswers; confidence: number }
  | { status: "unavailable"; error: UnavailableError }
) & { usage?: ClassifierUsage };

/** Field-wise sum; optional cache counters stay absent unless one side reported them. */
function addUsage(a: ClassifierUsage | undefined, b: ClassifierUsage | undefined): ClassifierUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const cacheRead = a.cacheReadTokens === undefined && b.cacheReadTokens === undefined;
  const cacheWrite = a.cacheWriteTokens === undefined && b.cacheWriteTokens === undefined;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cacheRead ? {} : { cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) }),
    ...(cacheWrite ? {} : { cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) }),
  };
}

/**
 * One model's answer for one story; never rejects. `classifierFor` is called inside the try,
 * so a classifier that cannot be created is a provider failure like any other.
 */
async function attempt(classifierFor: () => NativeClassify, story: UserStory): Promise<Attempt> {
  try {
    const result: NativeOutcome = await classifierFor()({ state: storyState(story), questions: STORY_QUESTIONS });
    if (result.status === "unavailable") return { status: "unavailable", error: result.error };
    if (result.status === "aborted") return { status: "unavailable", error: "timeout" };
    if (result.status === "error") return { status: "unavailable", error: "error" };
    if (result.status !== "answered") return { status: "unavailable", error: "malformed" };
    const usage = result.usage === undefined ? {} : { usage: result.usage };
    const { raw, confidence } = toPlain(result.answers);
    const answers = clampAnswers(raw);
    if (answers === undefined || confidence === undefined) {
      return { status: "unavailable", error: "malformed", ...usage };
    }
    return { status: "answered", answers, confidence, ...usage };
  } catch {
    return { status: "unavailable", error: "provider" };
  }
}

/** The configured models in order: one "provider/model" string, or an ordered fallback list. */
export function modelList(model: string | readonly string[] | undefined): readonly string[] {
  if (model === undefined) return [];
  return typeof model === "string" ? [model] : model;
}

/** Failures that will repeat for every story: skip the model for the rest of the batch. */
const SKIP_AFTER: ReadonlySet<UnavailableError> = new Set(["timeout", "unknown_model"]);

/**
 * Total: the returned function never rejects.
 *
 * Models are tried in order; the next one is tried only when the previous gave no usable
 * answer (unavailable, timeout, error or malformed). A low-confidence answer is still an
 * answer: the caller's minConfidence rule handles it, not another model. Each model's
 * classifier is created once, on first use. A model that timed out or is unknown is skipped
 * for later stories, so a dead primary costs one timeout per batch, not one per story; when
 * every model is skipped, all are tried again. With no answer, the primary's error is
 * reported and `failed` lists every attempt.
 *
 * @design The skip set is only updated when an attempt finishes, so the first concurrent wave
 * (up to four stories) can each wait out a dead primary's `timeoutMs` before falling back. That is
 * accepted: the cost is bounded at one timeout of wall time per run start, and sharing one
 * in-flight probe per model would make every story in the wave wait on a single call and
 * couple their failure paths, for a saving of at most one `timeoutMs` once per run.
 */
export function createStoryClassify(opts: {
  model?: string | readonly string[];
  timeoutMs: number;
  gateway?: Parameters<typeof createNativeClassify>[0]["gateway"];
}): (story: UserStory) => Promise<StoryClassification> {
  const models = modelList(opts.model);
  const classifiers = new Map<string, NativeClassify>();
  const skipped = new Set<string>();
  const classifierFor = (model: string): NativeClassify => {
    let classify = classifiers.get(model);
    if (classify === undefined) {
      classify = _storyClassifierDeps.createClassify({
        model,
        timeoutMs: opts.timeoutMs,
        ...(opts.gateway !== undefined ? { gateway: opts.gateway } : {}),
      });
      classifiers.set(model, classify);
    }
    return classify;
  };
  const candidates = (): readonly string[] => {
    const live = models.filter((m) => !skipped.has(m));
    return live.length > 0 ? live : models;
  };

  return async (story) => {
    const started = _storyClassifierDeps.now();
    const elapsed = () => Math.round(_storyClassifierDeps.now() - started);
    const failed: FailedAttempt[] = [];
    let usage: ClassifierUsage | undefined;
    for (const model of candidates()) {
      const outcome = await attempt(() => classifierFor(model), story);
      usage = addUsage(usage, outcome.usage);
      const used = usage === undefined ? {} : { usage };
      if (outcome.status === "answered") {
        const { answers, confidence } = outcome;
        return {
          status: "answered",
          answers,
          confidence,
          model,
          latencyMs: elapsed(),
          ...(failed.length > 0 ? { failed } : {}),
          ...used,
        };
      }
      failed.push({ model, error: outcome.error });
      if (SKIP_AFTER.has(outcome.error)) skipped.add(model);
    }
    const error = failed[0]?.error ?? "no-model";
    return {
      status: "unavailable",
      error,
      latencyMs: elapsed(),
      ...(failed.length > 0 ? { failed } : {}),
      ...(usage === undefined ? {} : { usage }),
    };
  };
}
