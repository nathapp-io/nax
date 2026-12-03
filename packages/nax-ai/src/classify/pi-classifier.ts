/**
 * The pi-ai-backed classifier: catalog reads and construction-time checks.
 * One of the files on the ALLOWED list in scripts/check-pi-ai-imports.ts.
 * Nothing exported here exposes a pi-ai type to a consumer.
 */

import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel as PiClassifierModel,
  ClassifierOptions as PiClassifierOptions,
  ClassifierResult as PiClassifierResult,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { toPiCredentialStore } from "../auth/pi-auth.ts";
import { clientUserAgent } from "../protocols/client-app.ts";
import { assertValidUserAgent } from "../protocols/request-headers.ts";
import type { Pricing } from "../providers/types.ts";
import type { Classifier, ClassifierModel, ClassifierOptions, ClassifyResult } from "./types.ts";

/** The shape of pi-ai's `Models.classify`. */
export type PiClassify = (
  model: PiClassifierModel<ClassifierApi>,
  context: ClassifierContext,
  options: PiClassifierOptions,
) => Promise<PiClassifierResult>;

function toPricing(cost: PiClassifierModel<ClassifierApi>["cost"]): Pricing {
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
    ...(cost.tiers !== undefined
      ? {
          tiers: cost.tiers.map((tier) => ({
            inputTokensAbove: tier.inputTokensAbove,
            input: tier.input,
            output: tier.output,
            cacheRead: tier.cacheRead,
            cacheWrite: tier.cacheWrite,
          })),
        }
      : {}),
  };
}

function toClassifierModel(model: PiClassifierModel<ClassifierApi>): ClassifierModel {
  return {
    id: model.id,
    provider: model.provider,
    protocol: model.api,
    contextWindow: model.contextWindow,
    input: [...model.input],
    pricing: toPricing(model.cost),
  };
}

export function createClassifier(options?: ClassifierOptions, piClassify?: PiClassify): Classifier {
  const userAgent = clientUserAgent(options?.clientApp);
  assertValidUserAgent(userAgent);
  const identity = userAgent !== undefined ? { userAgent: { custom: userAgent } } : undefined;
  const models =
    options?.credentials === undefined
      ? builtinModels()
      : builtinModels({ credentials: toPiCredentialStore(options.credentials) });
  // Completed by US-002, which uses both.
  void piClassify;
  void identity;

  return {
    async model(provider, id) {
      const found = models.getModelOfType("classifier", provider, id);
      if (found === undefined) throw new Error(`Unknown classifier model "${id}" for provider "${provider}".`);
      return toClassifierModel(found);
    },
    async listModels(provider) {
      return models.getModelsOfType("classifier", provider).map(toClassifierModel);
    },
    async classify(): Promise<ClassifyResult> {
      return { status: "error", message: "classify is not implemented." };
    },
  };
}
