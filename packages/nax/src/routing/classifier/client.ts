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
  | { status: "answered"; answers: StoryAnswers; confidence: number; latencyMs: number }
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

/** Total: the returned function never rejects. */
export function createStoryClassify(opts: {
  model?: string;
  timeoutMs: number;
}): (story: UserStory) => Promise<StoryClassification> {
  let classify: NativeClassify | undefined;

  return async (story) => {
    const started = _storyClassifierDeps.now();
    const elapsed = () => Math.round(_storyClassifierDeps.now() - started);
    const unavailable = (error: UnavailableError): StoryClassification => ({
      status: "unavailable",
      error,
      latencyMs: elapsed(),
    });
    try {
      if (opts.model === undefined) return unavailable("no-model");
      classify ??= _storyClassifierDeps.createClassify({ model: opts.model, timeoutMs: opts.timeoutMs });
      const pending: Promise<NativeOutcome> = classify({ state: storyState(story), questions: STORY_QUESTIONS });
      const result = await pending;
      if (result.status === "unavailable") return unavailable(result.error);
      if (result.status === "aborted") return unavailable("timeout");
      if (result.status === "error") return unavailable("error");
      if (result.status !== "answered") return unavailable("malformed");
      const { raw, confidence } = toPlain(result.answers);
      const answers = clampAnswers(raw);
      if (answers === undefined || confidence === undefined) return unavailable("malformed");
      return { status: "answered", answers, confidence, latencyMs: elapsed() };
    } catch {
      return unavailable("provider");
    }
  };
}
