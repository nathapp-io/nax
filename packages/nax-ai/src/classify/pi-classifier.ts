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
import { createPiAuthResolver, toPiCredentialStore } from "../auth/pi-auth.ts";
import type { ResolvedAuth } from "../auth/resolver.ts";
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
  const resolver = createPiAuthResolver(models);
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
      /**
       * Whether this call was sent direct. Every failure it leaves is reported
       * as the outage it stands in for — including a failure that happens after
       * the provider answered, which never reaches the fetch wrapper below.
       */
      let wentDirect = false;
      /**
       * nax's own credential for the provider, resolved at most once and only
       * once a direct request is actually about to be made. Resolving it up
       * front would make a healthy gateway call depend on the local credential
       * store: a store whose read throws must not fail a call the gateway was
       * going to answer.
       */
      let providerAuth: Promise<ResolvedAuth> | undefined;
      const directAuth = (): Promise<ResolvedAuth> => {
        providerAuth ??= resolver.resolve({ provider: model.provider, model: model.id });
        return providerAuth;
      };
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
                wentDirect = true;
                // The one place the provider's own credential is read, and the
                // one place the gateway credential could escape to a provider:
                // the established resolver's resolved authentication, never the
                // credential's scoped `env` (a substitution input, not a header).
                const auth = await directAuth();
                if (gatewayKey !== undefined && auth.apiKey === gatewayKey) {
                  throw new Error("The provider credential matches the gateway credential.");
                }
                if (auth.apiKey === undefined && auth.headers === undefined) {
                  throw new Error("No provider credential is available for direct fallback.");
                }
                const original = input instanceof Request ? input : undefined;
                // Every credential header goes, not only the one pi uses today: whichever
                // of them it filled holds the gateway key.
                const incoming = new Headers(init?.headers ?? original?.headers);
                const headers = new Headers(dropCredentialHeaders(Object.fromEntries(incoming.entries())));
                for (const [name, value] of Object.entries(auth.headers ?? {})) headers.set(name, value);
                if (auth.apiKey !== undefined) headers.set("authorization", `Bearer ${auth.apiKey}`);
                const clean = dropGatewayHeaders(Object.fromEntries(headers.entries()), fallback?.gatewayHeaders);
                assertNoGatewayKey(clean, gatewayKey);
                const url = original?.url ?? (input instanceof URL ? input.href : String(input));
                fallback?.onDirect?.(model.provider);
                const response = await baseFetch(url, {
                  ...(init ?? {}),
                  headers: clean,
                  ...(original !== undefined
                    ? { method: original.method, body: original.body, signal: original.signal }
                    : {}),
                });
                if (!response.ok) {
                  throw new Error(`direct provider request failed: ${await response.clone().text()}`);
                }
                return response;
              };
              const goDirect = async () => {
                try {
                  return await direct();
                } catch (directError) {
                  throw new Error(
                    `gateway could not be reached; ${
                      directError instanceof Error ? directError.message : String(directError)
                    }`,
                    { cause: directError },
                  );
                }
              };
              if (fallback?.outage.active()) return goDirect();
              try {
                return await Promise.resolve(routedFetch(input, init));
              } catch (error) {
                if (request.signal?.aborted || !isConnectFailure(error) || fallback === undefined) throw error;
                fallback.outage.unreachable(model.provider);
                return goDirect();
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
          return {
            status: "error",
            message: withOutageContext(wentDirect, result.errorMessage ?? "Classification failed."),
          };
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
        const message = err instanceof Error ? err.message : String(err);
        return { status: "error", message: withOutageContext(wentDirect, message) };
      }
    },
  };
}

/** Refuses a direct request that would hand the gateway key to a provider. Names the header, never its value. */
function assertNoGatewayKey(headers: Readonly<Record<string, string>>, gatewayKey: string | undefined): void {
  if (gatewayKey === undefined) return;
  const carrier = Object.keys(headers).find((name) => headers[name]?.includes(gatewayKey));
  if (carrier !== undefined) {
    throw new Error(`The "${carrier}" header carries the gateway credential; the direct request was not sent.`);
  }
}

/**
 * Names the outage a direct call's failure stands in for.
 *
 * Applied at the classify boundary as well as inside the fetch wrapper,
 * because a direct request can fail after the provider answered — a body that
 * does not parse, a verdict that fails validation — and that failure never
 * passes through the wrapper. A message that already carries the context keeps
 * its own wording, so the wrapper's message is not prefixed twice.
 */
function withOutageContext(wentDirect: boolean, message: string): string {
  if (!wentDirect || message.includes("gateway could not be reached")) return message;
  return `gateway could not be reached; ${message}`;
}
