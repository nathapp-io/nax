/**
 * Story classifier client on nax-ai `classify`.
 *
 * Total by construction: every failure maps to an `unavailable` result, so the
 * returned function never rejects and nothing retries.
 */
import { naxCredentialStore } from "@nathapp/nax-agent";
import {
  type Classifier,
  type ClassifierModel,
  type ClassifierOptions,
  type ClassifyAnswer,
  createClassifier,
} from "@nathapp/nax-ai";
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

type UnavailableError = Extract<StoryClassification, { status: "unavailable" }>["error"];
type Ready = { classifier: Classifier; model: ClassifierModel } | { error: UnavailableError };

/** Injectable seams: tests supply the classifier and drive the timeout by hand. */
export const _storyClassifierDeps = {
  createClassifier: (options: ClassifierOptions): Classifier => createClassifier(options),
  timeoutSignal: (ms: number): AbortSignal => AbortSignal.timeout(ms),
  now: (): number => performance.now(),
};

function splitModel(ref: string): { provider: string; model: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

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
  let init: Promise<Ready> | undefined;

  const initialise = async (ref: { provider: string; model: string }): Promise<Ready> => {
    let classifier: Classifier;
    try {
      classifier = _storyClassifierDeps.createClassifier({
        clientApp: { name: "nax" },
        credentials: naxCredentialStore(),
      });
    } catch {
      return { error: "provider" };
    }
    try {
      return { classifier, model: await classifier.model(ref.provider, ref.model) };
    } catch {
      return { error: "unknown_model" };
    }
  };

  return async (story) => {
    const started = _storyClassifierDeps.now();
    const elapsed = () => Math.round(_storyClassifierDeps.now() - started);
    const unavailable = (error: UnavailableError): StoryClassification => ({
      status: "unavailable",
      error,
      latencyMs: elapsed(),
    });
    try {
      const ref = opts.model === undefined ? undefined : splitModel(opts.model);
      if (ref === undefined) return unavailable("no-model");
      init ??= initialise(ref);
      const ready = await init;
      if ("error" in ready) return unavailable(ready.error);
      const result = await ready.classifier.classify(ready.model, {
        state: storyState(story),
        questions: STORY_QUESTIONS,
        signal: _storyClassifierDeps.timeoutSignal(opts.timeoutMs),
      });
      if (result.status === "aborted") return unavailable("timeout");
      if (result.status === "error") return unavailable("error");
      const { raw, confidence } = toPlain(result.answers);
      const answers = clampAnswers(raw);
      if (answers === undefined || confidence === undefined) return unavailable("malformed");
      return { status: "answered", answers, confidence, latencyMs: elapsed() };
    } catch {
      return unavailable("provider");
    }
  };
}
