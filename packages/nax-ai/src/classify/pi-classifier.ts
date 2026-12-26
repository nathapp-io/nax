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
import {
  dropCredentialHeaders,
  GATEWAY_PROVIDER_ID,
  gatewayFetch,
  isGatewayRouted,
  reservedGatewayProviderMessage,
} from "../protocols/gateway.ts";
import { assertValidUserAgent } from "../protocols/request-headers.ts";
import type { Pricing } from "../providers/types.ts";
import { toTokenUsage } from "../usage.ts";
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
  const run: PiClassify = piClassify ?? ((m, c, o) => models.classify(m, c, o));

  return {
    async model(provider, id) {
      const found = models.getModelOfType("classifier", provider, id);
      if (found === undefined) throw new Error(`Unknown classifier model "${id}" for provider "${provider}".`);
      return toClassifierModel(found);
    },
    async listModels(provider) {
      return models.getModelsOfType("classifier", provider).map(toClassifierModel);
    },
    async classify(model, request): Promise<ClassifyResult> {
      const gateway = options?.gateway;
      if (gateway !== undefined && model.provider === GATEWAY_PROVIDER_ID) {
        return { status: "error", message: reservedGatewayProviderMessage() };
      }
      let gatewayKey: string | undefined;
      if (gateway !== undefined && isGatewayRouted(gateway, model.provider)) {
        try {
          gatewayKey = await gateway.key();
        } catch (err) {
          return {
            status: "error",
            message: `Reading the gateway key failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (gatewayKey === undefined || gatewayKey === "") {
          return { status: "error", message: "No gateway key is available for the gateway-routed provider." };
        }
      }
      const piModel = models.getModelOfType("classifier", model.provider, model.id);
      if (piModel === undefined) {
        return { status: "error", message: `Unknown classifier model "${model.id}" for provider "${model.provider}".` };
      }
      const routedModel =
        gatewayKey !== undefined && piModel.headers !== undefined
          ? { ...piModel, headers: dropCredentialHeaders(piModel.headers) }
          : piModel;
      const context = {
        state: request.state,
        questions: request.questions,
        ...(request.images !== undefined
          ? { images: request.images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })) }
          : {}),
      } as ClassifierContext;
      const piOptions: PiClassifierOptions = {
        maxRetries: 0,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(identity !== undefined ? { identity } : {}),
        ...(gateway !== undefined && gatewayKey !== undefined
          ? { apiKey: gatewayKey, fetch: gatewayFetch(gateway, model.provider, gatewayKey) }
          : {}),
      };
      try {
        const result = await run(routedModel, context, piOptions);
        if (result.stopReason === "aborted") return { status: "aborted" };
        if (result.stopReason === "error") {
          return { status: "error", message: result.errorMessage ?? "Classification failed." };
        }
        return {
          status: "answered",
          answers: result.answers,
          ...(result.usage !== undefined ? { usage: toTokenUsage(result.usage) } : {}),
        };
      } catch (err) {
        // An aborted caller gets the same answer whether pi-ai returned
        // stopReason "aborted" or a classify function threw on the way out.
        if (request.signal?.aborted) return { status: "aborted" };
        return { status: "error", message: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
