/**
 * Generic model-backed classify on a nax-ai classifier: once-only init, the
 * "provider/model" parse, the timeout signal and the never-reject contract.
 * Returns raw nax-ai results; callers own the question set and answer mapping.
 */
export type { ClassifyAnswer, ClassifyQuestion, ClassifyResult } from "@nathapp/nax-ai";

import {
  type Classifier,
  type ClassifierModel,
  type ClassifierOptions,
  type ClassifyQuestion,
  type ClassifyResult,
  createClassifier,
} from "@nathapp/nax-ai";
import type { NativeGatewayOptions } from "#src/config/schemas-gateway";
import { naxCredentialStore } from "./credentials/index.ts";
import { toGatewayOptions } from "./gateway.ts";

export interface NativeClassifyOptions {
  /** "provider/model"; split on the first "/" (model ids may contain "/"). */
  readonly model: string;
  readonly timeoutMs: number;
  /** Routes the model's request through the gateway when its provider is routed. */
  readonly gateway?: NativeGatewayOptions;
}

export interface NativeClassifyRequest {
  readonly state: Record<string, unknown>;
  readonly questions: Readonly<Record<string, ClassifyQuestion>>;
}

export type NativeClassifyUnavailable = {
  readonly status: "unavailable";
  readonly error: "provider" | "unknown_model";
};

export type NativeClassifyOutcome = ClassifyResult | NativeClassifyUnavailable;

/** Injectable seams: tests supply the classifier and drive the timeout by hand. */
export const _nativeClassifyDeps = {
  createClassifier: (options: ClassifierOptions): Classifier => createClassifier(options),
  timeoutSignal: (ms: number): AbortSignal => AbortSignal.timeout(ms),
};

type Ready = { classifier: Classifier; model: ClassifierModel } | NativeClassifyUnavailable;

function splitModel(ref: string): { provider: string; model: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

/** Total: the returned function never rejects. */
export function createNativeClassify(
  opts: NativeClassifyOptions,
): (req: NativeClassifyRequest) => Promise<NativeClassifyOutcome> {
  let init: Promise<Ready> | undefined;

  const initialise = async (): Promise<Ready> => {
    const ref = splitModel(opts.model);
    if (ref === undefined) return { status: "unavailable", error: "unknown_model" };
    let classifier: Classifier;
    try {
      classifier = _nativeClassifyDeps.createClassifier({
        clientApp: { name: "nax" },
        credentials: naxCredentialStore(),
        ...(opts.gateway !== undefined ? { gateway: toGatewayOptions(opts.gateway, naxCredentialStore) } : {}),
      });
    } catch {
      return { status: "unavailable", error: "provider" };
    }
    try {
      return { classifier, model: await classifier.model(ref.provider, ref.model) };
    } catch {
      return { status: "unavailable", error: "unknown_model" };
    }
  };

  return async (req) => {
    try {
      init ??= initialise();
      const ready = await init;
      if ("status" in ready) return ready;
      return await ready.classifier.classify(ready.model, {
        state: req.state,
        questions: req.questions,
        signal: _nativeClassifyDeps.timeoutSignal(opts.timeoutMs),
      });
    } catch {
      return { status: "error", message: "classify threw" };
    }
  };
}
