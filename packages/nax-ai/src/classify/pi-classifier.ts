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
import { dropGatewayHeaders, isConnectFailure } from "../protocols/direct-fallback.ts";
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
      const fallback = gateway?.directFallback;
      let stored: Awaited<ReturnType<NonNullable<ClassifierOptions["credentials"]>["read"]>>;
      try {
        stored = fallback !== undefined ? await options?.credentials?.read(model.provider) : undefined;
      } catch (error) {
        return { status: "error", message: error instanceof Error ? error.message : String(error) };
      }
      let providerAuthHeaders: Readonly<Record<string, string>> | undefined;
      let providerKey =
        stored?.kind === "api-key"
          ? stored.key.startsWith("$")
            ? (stored.env?.[stored.key.slice(1)] ?? process.env[stored.key.slice(1)])
            : stored.key || undefined
          : stored?.kind === "oauth"
            ? stored.access
            : undefined;
      if (fallback !== undefined && providerKey === undefined) {
        try {
          const resolved = (await models.getAuth(model.provider))?.auth;
          providerKey = resolved?.apiKey;
          providerAuthHeaders =
            resolved?.headers === undefined
              ? undefined
              : Object.fromEntries(
                  Object.entries(resolved.headers).filter((entry): entry is [string, string] => entry[1] !== null),
                );
        } catch (error) {
          return { status: "error", message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (fallback !== undefined && gatewayKey !== undefined && providerKey === gatewayKey) {
        return {
          status: "error",
          message: "The gateway could not be reached and the provider credential is the gateway key.",
        };
      }
      const baseFetch = globalThis.fetch;
      const routedFetch =
        gateway !== undefined && gatewayKey !== undefined
          ? gatewayFetch(gateway, model.provider, gatewayKey, baseFetch)
          : undefined;
      const requestFetch: typeof fetch | undefined =
        routedFetch === undefined
          ? undefined
          : ((async (input, init) => {
              const direct = async () => {
                const original = input instanceof Request ? input : undefined;
                const headers = new Headers(init?.headers ?? original?.headers);
                headers.delete("authorization");
                for (const [name, value] of Object.entries(stored?.kind === "api-key" ? (stored.env ?? {}) : {})) {
                  if (name.toLowerCase() !== "authorization") headers.set(name, value);
                }
                for (const [name, value] of Object.entries(providerAuthHeaders ?? {})) headers.set(name, value);
                if (providerKey !== undefined) headers.set("authorization", `Bearer ${providerKey}`);
                if (providerKey === undefined && providerAuthHeaders === undefined) {
                  throw new Error("No provider credential is available for direct fallback.");
                }
                const clean = dropGatewayHeaders(Object.fromEntries(headers.entries()), fallback?.gatewayHeaders);
                const url = original?.url ?? (input instanceof URL ? input.href : String(input));
                fallback?.onDirect?.(model.provider);
                const response = await baseFetch(url, {
                  ...(init ?? {}),
                  headers: clean,
                  ...(original !== undefined
                    ? { method: original.method, body: original.body, signal: original.signal }
                    : {}),
                });
                if (!response.ok)
                  throw new Error(
                    `gateway could not be reached; direct provider request failed: ${await response.clone().text()}`,
                  );
                return response;
              };
              if (fallback?.outage.active()) {
                try {
                  return await direct();
                } catch (directError) {
                  throw new Error(
                    `gateway could not be reached; direct provider request failed: ${directError instanceof Error ? directError.message : String(directError)}`,
                    { cause: directError },
                  );
                }
              }
              try {
                return await Promise.resolve(routedFetch(input, init));
              } catch (error) {
                if (request.signal?.aborted || !isConnectFailure(error) || fallback === undefined) throw error;
                fallback.outage.unreachable(model.provider);
                try {
                  return await direct();
                } catch (directError) {
                  throw new Error(
                    `gateway could not be reached; direct provider request failed: ${directError instanceof Error ? directError.message : String(directError)}`,
                    { cause: directError },
                  );
                }
              }
            }) as typeof fetch);
      const piOptions: PiClassifierOptions = {
        maxRetries: 0,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(identity !== undefined ? { identity } : {}),
        ...(gateway !== undefined && gatewayKey !== undefined
          ? { apiKey: gatewayKey, ...(requestFetch !== undefined ? { fetch: requestFetch } : {}) }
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
