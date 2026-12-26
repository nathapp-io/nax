/**
 * The model-backed command classifier: the request it sends to a nax-ai
 * classifier and how each result maps to a `ModelResult`.
 *
 * Total by construction: every failure maps to an `unavailable` result, so the
 * returned function never rejects, and nothing retries. Imports the command-safety
 * leaf modules, never the barrel (build.ts imports this file).
 */
import {
  type Classifier,
  type ClassifierModel,
  type ClassifierOptions,
  type ClassifyAnswer,
  createClassifier,
} from "@nathapp/nax-ai";
import type { NativeGatewayOptions } from "#src/config/schemas-gateway";
import { CLASSIFY_QUESTIONS } from "../command-safety/questions.ts";
import type { Classify } from "../command-safety/systemone-client.ts";
import {
  HARM_OPTIONS,
  type HarmOption,
  type ModelResult,
  QUESTION_IDS,
  type QuestionId,
} from "../command-safety/types.ts";
import { naxCredentialStore } from "./credentials/index.ts";
import { toGatewayOptions } from "./gateway.ts";
import { parseNativeModel } from "./models.ts";

export interface ModelClassifyOptions {
  /** "provider/model", e.g. "openrouter/typesafe/jev-1.14". */
  readonly model: string;
  readonly timeoutMs: number;
  readonly gateway?: NativeGatewayOptions;
}

/** Injectable seams: tests supply the classifier and drive the timeout by hand. */
export const _commandClassifierDeps = {
  createClassifier: (options: ClassifierOptions): Classifier => createClassifier(options),
  timeoutSignal: (ms: number): AbortSignal => AbortSignal.timeout(ms),
  now: (): number => performance.now(),
};

const isProbability = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function mapAnswers(
  answers: Readonly<Record<string, ClassifyAnswer>>,
): { harm: Record<HarmOption, number>; noul: Record<QuestionId, number> } | undefined {
  if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return undefined;
  const h: unknown = answers.harm;
  if (typeof h !== "object" || h === null || Array.isArray(h)) return undefined;
  if ((h as { type?: unknown }).type !== "choice") return undefined;
  const probs: unknown = (h as { probabilities?: unknown }).probabilities;
  if (typeof probs !== "object" || probs === null || Array.isArray(probs)) return undefined;
  const harm: Partial<Record<HarmOption, number>> = {};
  for (const option of HARM_OPTIONS) {
    const p: unknown = (probs as Record<string, unknown>)[option];
    if (!isProbability(p)) return undefined;
    harm[option] = p;
  }
  const noul: Partial<Record<QuestionId, number>> = {};
  for (const id of QUESTION_IDS) {
    const a: unknown = answers[id];
    if (typeof a !== "object" || a === null || Array.isArray(a)) return undefined;
    const { type, probability } = a as { type?: unknown; probability?: unknown };
    if (type !== "bool" || !isProbability(probability)) return undefined;
    noul[id] = probability;
  }
  return { harm: harm as Record<HarmOption, number>, noul: noul as Record<QuestionId, number> };
}

/** Total: the returned function never rejects. Throws at construction on a malformed model reference. */
export function createModelClassify(options: ModelClassifyOptions): Classify {
  const ref = parseNativeModel(options.model);
  let init: Promise<{ classifier: Classifier; model: ClassifierModel } | { error: string }> | undefined;

  const initialise = async (): Promise<{ classifier: Classifier; model: ClassifierModel } | { error: string }> => {
    let classifier: Classifier;
    try {
      classifier = _commandClassifierDeps.createClassifier({
        clientApp: { name: "nax" },
        credentials: naxCredentialStore(),
        ...(options.gateway !== undefined ? { gateway: toGatewayOptions(options.gateway, naxCredentialStore) } : {}),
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

  return async (command) => {
    const started = _commandClassifierDeps.now();
    const elapsed = () => Math.round(_commandClassifierDeps.now() - started);
    const unavailable = (error: string): ModelResult => ({ status: "unavailable", error, latencyMs: elapsed() });
    try {
      init ??= initialise();
      const ready = await init;
      if ("error" in ready) return unavailable(ready.error);
      const result = await ready.classifier.classify(ready.model, {
        state: { command },
        questions: CLASSIFY_QUESTIONS,
        signal: _commandClassifierDeps.timeoutSignal(options.timeoutMs),
      });
      if (result.status === "aborted") return unavailable("timeout");
      if (result.status === "error") return unavailable("provider");
      const mapped = mapAnswers(result.answers);
      if (mapped === undefined) return unavailable("malformed");
      return { status: "answered", answers: mapped, model: options.model, latencyMs: elapsed() };
    } catch {
      return unavailable("provider");
    }
  };
}
