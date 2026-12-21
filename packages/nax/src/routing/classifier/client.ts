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

export type StoryClassification =
  | { status: "answered"; model: string; answers: StoryAnswers; confidence: number; latencyMs: number }
  | {
      status: "unavailable";
      error: "no-model" | "provider" | "unknown_model" | "error" | "timeout" | "malformed";
      latencyMs: number;
    };

type ClassifyAnswer = Extract<ClassifyResult, { status: "answered" }>["answers"][string];
type NativeClassify = ReturnType<typeof createNativeClassify>;
type NativeOutcome = Awaited<ReturnType<NativeClassify>>;
type UnavailableError = Extract<StoryClassification, { status: "unavailable" }>["error"];

/** Injectable seams: tests supply the classify factory and the clock. */
export const _storyClassifierDeps = {
  createClassify: (opts: Parameters<typeof createNativeClassify>[0]): NativeClassify => createNativeClassify(opts),
  now: (): number => performance.now(),
};

/** Map nax-ai answers to plain numbers: bool to probability, score to score. */
function toPlain(answers: Readonly<Record<string, ClassifyAnswer>>): {
  raw: Record<string, unknown>;
  confidence: number | undefined;
} {
  const raw: Record<string, unknown> = {};
  let confidence: number | undefined;
  for (const [key, a] of Object.entries(answers ?? {})) {
    const answer = a as unknown as { type?: unknown; score?: unknown; confidence?: unknown; probability?: unknown };
    if (key === "difficulty") {
      if (answer?.type !== "score") continue;
      raw[key] = answer.score;
      if (typeof answer.confidence === "number" && Number.isFinite(answer.confidence)) confidence = answer.confidence;
    } else if (answer?.type === "bool") {
      raw[key] = answer.probability;
    }
  }
  return { raw, confidence };
}

type Attempt =
  | { status: "answered"; answers: StoryAnswers; confidence: number }
  | { status: "unavailable"; error: UnavailableError };

/** One model's answer for one story; never rejects. */
async function attempt(classify: NativeClassify, story: UserStory): Promise<Attempt> {
  try {
    const result: NativeOutcome = await classify({ state: storyState(story), questions: STORY_QUESTIONS });
    if (result.status === "unavailable") return { status: "unavailable", error: result.error };
    if (result.status === "aborted") return { status: "unavailable", error: "timeout" };
    if (result.status === "error") return { status: "unavailable", error: "error" };
    if (result.status !== "answered") return { status: "unavailable", error: "malformed" };
    const { raw, confidence } = toPlain(result.answers);
    const answers = clampAnswers(raw);
    if (answers === undefined || confidence === undefined) return { status: "unavailable", error: "malformed" };
    return { status: "answered", answers, confidence };
  } catch {
    return { status: "unavailable", error: "provider" };
  }
}

/** The configured models in order: one "provider/model" string, or an ordered fallback list. */
function modelList(model: string | readonly string[] | undefined): readonly string[] {
  if (model === undefined) return [];
  return typeof model === "string" ? [model] : model;
}

/**
 * Total: the returned function never rejects.
 *
 * Models are tried in order; the next one is tried only when the previous gave no usable
 * answer (unavailable, timeout, error or malformed). A low-confidence answer is still an
 * answer: the caller's minConfidence rule handles it, not another model. Each model's
 * classifier is created once, on first use.
 */
export function createStoryClassify(opts: {
  model?: string | readonly string[];
  timeoutMs: number;
}): (story: UserStory) => Promise<StoryClassification> {
  const models = modelList(opts.model);
  const classifiers = new Map<string, NativeClassify>();
  const classifierFor = (model: string): NativeClassify => {
    let classify = classifiers.get(model);
    if (classify === undefined) {
      classify = _storyClassifierDeps.createClassify({ model, timeoutMs: opts.timeoutMs });
      classifiers.set(model, classify);
    }
    return classify;
  };

  return async (story) => {
    const started = _storyClassifierDeps.now();
    const elapsed = () => Math.round(_storyClassifierDeps.now() - started);
    let error: UnavailableError = "no-model";
    for (const model of models) {
      let outcome: Attempt;
      try {
        outcome = await attempt(classifierFor(model), story);
      } catch {
        outcome = { status: "unavailable", error: "provider" };
      }
      if (outcome.status === "answered") return { ...outcome, model, latencyMs: elapsed() };
      error = outcome.error;
    }
    return { status: "unavailable", error, latencyMs: elapsed() };
  };
}
