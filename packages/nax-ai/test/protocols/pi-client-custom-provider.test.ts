import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { createPiDeps } from "../../src/protocols/pi-client.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";

const MODEL: ResolvedModel = {
  id: "qwen3.8-flash",
  provider: "strata",
  protocol: "openai-completions",
  contextWindow: 262144,
  maxTokens: 32768,
  supportsTools: true,
  thinkingLevels: ["off", "low", "medium", "high"],
  thinkingFormat: "openrouter",
  pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const STRATA: ProviderOverride = {
  provider: "strata",
  baseUrl: "http://192.168.1.175:8080/v1",
  authEnv: "STRATA_TEST_KEY",
  models: [MODEL],
};
const previousKey = process.env.STRATA_TEST_KEY;
afterEach(() => {
  vi.unstubAllGlobals();
  if (previousKey === undefined) delete process.env.STRATA_TEST_KEY;
  else process.env.STRATA_TEST_KEY = previousKey;
});
function resolve() {
  return createPiDeps({ providerOverrides: [STRATA] }).resolveModel(MODEL.id, "strata");
}

describe("custom native providers", () => {
  it("AC-1 accepts a declared custom provider", () => {
    expect(() => createPiDeps({ providerOverrides: [STRATA] })).not.toThrow();
  });
  it("AC-2 synthesises the endpoint and model limits", async () => {
    expect(await resolve()).toMatchObject({
      baseUrl: STRATA.baseUrl,
      api: MODEL.protocol,
      provider: "strata",
      maxTokens: 32768,
    });
  });
  it("AC-3 carries the openrouter thinking format", async () => {
    expect((await resolve()).compat).toMatchObject({ thinkingFormat: "openrouter" });
  });
  it("AC-4 derives low without inventing an off key", async () => {
    const map = (await resolve()).thinkingLevelMap;
    expect(map).not.toHaveProperty("off");
    expect(map?.low).toBe("low");
  });
  it.each([
    ["AC-5", "k-123", false, "k-123"],
    ["AC-6", "k-123", true, "stored-1"],
    ["AC-7", undefined, false, undefined],
  ] as const)("%s resolves credentials at dispatch", async (_ac, env, stored, expected) => {
    // Build before setting env to prove resolution is dispatch-time, not construction-time.
    let captured: SimpleStreamOptions | undefined;
    const fakeStreamSimple = (_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
      captured = options;
      return (async function* (): AsyncGenerator<AssistantMessageEvent> {})();
    };
    const deps = createPiDeps(
      {
        providerOverrides: [STRATA],
        ...(stored
          ? {
              credentials: createMemoryCredentialStore({ strata: { kind: "api-key", key: "stored-1" } }),
            }
          : {}),
      },
      fakeStreamSimple,
    );
    if (env === undefined) delete process.env.STRATA_TEST_KEY;
    else process.env.STRATA_TEST_KEY = env;
    const model = await deps.resolveModel(MODEL.id, "strata");
    for await (const _ of deps.stream(model, { messages: [] }, {}, () => {})) {
      /* drain */
    }
    expect(captured).toBeDefined();
    if (expected === undefined) expect(captured).not.toHaveProperty("apiKey");
    else expect(captured?.apiKey).toBe(expected);
  });
  const { baseUrl: _baseUrl, ...withoutUrl } = STRATA;
  const { maxTokens: _maxTokens, ...withoutMax } = MODEL;
  it.each([
    ["AC-8", [withoutUrl], /strata.*baseUrl/],
    ["AC-9", [{ ...STRATA, models: [{ ...MODEL, protocol: "openai-responses" }] }], /qwen3\.8-flash.*openai-responses/],
    ["AC-10", [{ ...STRATA, models: [withoutMax] }], /qwen3\.8-flash.*maxTokens/],
    ["AC-11", [{ provider: "openai", authEnv: "X_KEY" }], /openai.*authEnv/],
    ["AC-14", [{ ...STRATA, models: [] }], /strata.*non-empty/],
    ["AC-15", [STRATA, STRATA], /strata.*introduced/],
  ] as const)("%s rejects invalid declarations", (_ac, overrides, error) => {
    expect(() => createPiDeps({ providerOverrides: overrides })).toThrow(error);
  });
  it("AC-12 preserves bundled models and catalog isolation", async () => {
    const deps = createPiDeps({ providerOverrides: [STRATA] });
    expect(await deps.resolveModel("gpt-5.5", "openai")).toMatchObject({ provider: "openai" });
    await expect(createPiDeps().resolveModel(MODEL.id, "strata")).rejects.toThrow(/strata/);
  });
  it("AC-13 resolves through the client with the default protocol factory", async () => {
    const client = createClient({
      providers: await defaultProviders(),
      protocols: defaultProtocols,
      providerOverrides: [STRATA],
    });
    expect(await client.model("strata", MODEL.id)).toMatchObject({
      provider: "strata",
      protocol: "openai-completions",
    });
  });
  it("synthesises mixed backends, copies headers and preserves explicit maps and routing", async () => {
    const headers = { "X-Tenant": "tenant" };
    const thinkingLevelMap = { off: "none", low: "minimal" };
    const { thinkingFormat: _format, ...plain } = MODEL;
    const deps = createPiDeps({
      providerOverrides: [
        {
          ...STRATA,
          headers,
          models: [
            { ...MODEL, thinkingLevelMap, openRouterRouting: { only: ["host"] } },
            { ...plain, id: "claude-custom", protocol: "anthropic-messages", thinkingLevels: [] },
          ],
        },
      ],
    });
    headers["X-Tenant"] = "changed";
    const model = await deps.resolveModel(MODEL.id, "strata");
    expect(model).toMatchObject({
      name: MODEL.id,
      input: ["text"],
      contextWindow: 262144,
      headers: { "X-Tenant": "tenant" },
      thinkingLevelMap,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { thinkingFormat: "openrouter", openRouterRouting: { only: ["host"] } },
    });
    expect(await deps.resolveModel("claude-custom", "strata")).toMatchObject({
      api: "anthropic-messages",
      reasoning: false,
    });
  });
  it.each([
    [{ ...MODEL, provider: "other" }, /strata.*qwen3/],
    [{ ...MODEL, openRouterRouting: {} }, /openRouterRouting/],
    [{ ...MODEL, protocol: "anthropic-messages" }, /thinkingFormat/],
    [{ ...MODEL, protocol: "anthropic-messages", openRouterRouting: { only: ["host"] } }, /openRouterRouting/],
  ])("applies shared model validation to introductions (%j)", (model, error) => {
    expect(() => createPiDeps({ providerOverrides: [{ ...STRATA, models: [model] }] })).toThrow(error);
  });
  it("accepts introductions without authEnv and retains last-model-wins semantics", async () => {
    const { authEnv: _env, ...override } = STRATA;
    const deps = createPiDeps({ providerOverrides: [{ ...override, models: [MODEL, { ...MODEL, maxTokens: 123 }] }] });
    expect((await deps.resolveModel(MODEL.id, "strata")).maxTokens).toBe(123);
  });
  it("AC-16 enables reasoning", async () => {
    expect((await resolve()).reasoning).toBe(true);
  });
  it.each([
    ["AC-17", undefined, "none"],
    ["AC-18", "low", "low"],
  ] as const)("%s sends the real openrouter reasoning payload", async (_ac, reasoning, effort) => {
    const model = await resolve();
    let captured: unknown;
    const events = streamSimple(model as Parameters<typeof streamSimple>[0], normalizeContext({ messages: [] }), {
      apiKey: "test-key",
      ...(reasoning !== undefined ? { reasoning } : {}),
      fetch: async () => {
        throw new Error("intercepted: no network");
      },
      onPayload: (payload: unknown) => {
        captured = payload;
        return payload;
      },
    } as SimpleStreamOptions);
    for await (const _ of events) {
      /* run payload builder, then intercepted fetch */
    }
    expect(captured).toMatchObject({ reasoning: { effort } });
  });
});

/** A restriction that must survive to the wire. */
const ROUTED: ResolvedModel = {
  ...MODEL,
  openRouterRouting: { data_collection: "deny", only: ["host-a"] },
};

/** The same id again, declaring only a price change: it states no routing. */
const REPRICED: ResolvedModel = {
  ...MODEL,
  pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
};

/**
 * The serialized request body one `client.complete` puts on the wire.
 *
 * Only `fetch` is stubbed, so this covers the whole path — the two separately
 * declared catalogs, createClient's check on them, the protocol's own catalog
 * and pi-ai's real request builder. Anything captured earlier (the model
 * handed to a stubbed stream, say) would prove neither that construction
 * accepted the pair nor that the restriction was serialized into a request.
 */
async function wireRequest(
  clientSide: readonly ProviderOverride[],
  protocolSide: readonly ProviderOverride[],
): Promise<string> {
  let body: string | undefined;
  vi.stubGlobal("fetch", async (_input: unknown, init?: { readonly body?: unknown }) => {
    body = String(init?.body);
    throw new Error("intercepted: no network");
  });
  const client = createClient({
    providers: [],
    providerOverrides: clientSide,
    protocols: defaultProtocols({
      credentials: createMemoryCredentialStore({ strata: { kind: "api-key", key: "test-key" } }),
      providerOverrides: protocolSide,
    }),
    transportRetries: 0,
  });
  const model = await client.model("strata", MODEL.id);
  await client.complete(model, { messages: [{ role: "user", content: "hi" }] }).catch(() => undefined);
  if (body === undefined) throw new Error("expected the request to reach fetch");
  return body;
}

describe("openRouterRouting across successively declared catalogs (finding 6)", () => {
  it("AC-2/AC-4 inherits an earlier restriction when the later declaration omits it, and sends it", async () => {
    const body = await wireRequest(
      [{ ...STRATA, models: [{ ...ROUTED }, { ...REPRICED }] }],
      [{ ...STRATA, models: [{ ...ROUTED }, { ...REPRICED }] }],
    );

    // Last declaration wins the id and states no routing, yet the request must
    // still carry the restriction the first one made.
    expect(JSON.parse(body)).toMatchObject({ provider: { data_collection: "deny", only: ["host-a"] } });
    expect(body).toContain("host-a");
  });

  it("AC-2 lets an explicit replacement win, and a later omission inherit the replacement", async () => {
    const replaced: ResolvedModel = { ...MODEL, openRouterRouting: { only: ["host-b"] } };
    const models = [{ ...ROUTED }, { ...replaced }, { ...REPRICED }];

    const body = await wireRequest([{ ...STRATA, models }], [{ ...STRATA, models: models.map((m) => ({ ...m })) }]);

    expect(JSON.parse(body)).toMatchObject({ provider: { only: ["host-b"] } });
    expect(body).not.toContain("host-a");
  });

  it("AC-5 accepts independently built equal routing, sends it, and rejects a reordered array", async () => {
    const clientRouting = { only: ["host-a", "host-b"], quantizations: ["fp8"] };
    const protocolRouting = { only: ["host-a", "host-b"], quantizations: ["fp8"] };
    // Content, not identity: equal declarations that are not the same object.
    expect(protocolRouting).not.toBe(clientRouting);

    const body = await wireRequest(
      [{ ...STRATA, models: [{ ...MODEL, openRouterRouting: clientRouting }] }],
      [{ ...STRATA, models: [{ ...MODEL, openRouterRouting: protocolRouting }] }],
    );
    expect(JSON.parse(body)).toMatchObject({ provider: { only: ["host-a", "host-b"], quantizations: ["fp8"] } });
    expect(body).toContain("host-b");

    // An ordered wire array is part of the value: the same slugs in the other
    // order are a different request, so the two catalogs do not agree.
    await expect(
      wireRequest(
        [{ ...STRATA, models: [{ ...MODEL, openRouterRouting: { only: ["host-a", "host-b"] } }] }],
        [{ ...STRATA, models: [{ ...MODEL, openRouterRouting: { only: ["host-b", "host-a"] } }] }],
      ),
    ).rejects.toThrow(/openRouterRouting/);
  });

  it("clears an inherited restriction when a declaration switches protocol, so a switch back cannot resurrect it", async () => {
    // Same rule as the bundled-provider loop: the middle declaration states no
    // routing and cannot send one, which clears what the first declared. A
    // later openai-completions declaration therefore inherits nothing — the
    // wire and createClient's two-catalog comparison must agree, and they only
    // do if the map is cleared at the switch rather than at the last write.
    const { thinkingFormat: _format, ...plain } = MODEL;
    const routed = { ...MODEL, openRouterRouting: { only: ["host-a"] } };
    const elsewhere = { ...plain, protocol: "anthropic-messages" as const };
    const models = [routed, elsewhere, { ...MODEL }];

    const body = await wireRequest([{ ...STRATA, models }], [{ ...STRATA, models: models.map((m) => ({ ...m })) }]);

    expect(JSON.parse(body)).not.toHaveProperty("provider");
    expect(body).not.toContain("host-a");
  });
});

/** A real bundled openrouter id: the api that sends routing. */
const BUNDLED_ID = "deepseek/deepseek-chat";

/**
 * A real bundled openrouter model as an override declaration.
 *
 * Real id and real provider template, because the case below turns on a template an
 * earlier override of the *same bundled provider* produced: a synthetic provider could not
 * show whether the restriction a synthesised model carries survives into the next override.
 */
async function bundledDeclaration(overrides: Partial<ResolvedModel> = {}): Promise<ResolvedModel> {
  const providers = await defaultProviders(["openrouter"]);
  const bundled = providers.flatMap((provider) => provider.models).find((model) => model.id === BUNDLED_ID);
  if (bundled === undefined) throw new Error(`expected openrouter to bundle ${BUNDLED_ID}`);
  return {
    id: bundled.id,
    provider: "openrouter",
    protocol: "openai-completions",
    pricing: bundled.pricing,
    contextWindow: bundled.contextWindow,
    supportsTools: bundled.supportsTools,
    thinkingLevels: bundled.thinkingLevels,
    ...overrides,
  };
}

/**
 * The serialized request body one `client.complete` puts on the wire for a bundled provider
 * declared as `overrides`, in order.
 *
 * Only `fetch` is stubbed, so this covers the whole path: both catalogs, createClient's
 * comparison of them, the protocol's override sequence and pi-ai's own request builder.
 */
async function bundledWireRequest(overrides: readonly ProviderOverride[]): Promise<string> {
  let body: string | undefined;
  vi.stubGlobal("fetch", async (_input: unknown, init?: { readonly body?: unknown }) => {
    body = String(init?.body);
    throw new Error("intercepted: no network");
  });
  const providers = await defaultProviders(["openrouter"]);
  const client = createClient({
    providers,
    providerOverrides: overrides,
    protocols: defaultProtocols({
      credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: "test-key" } }),
      providerOverrides: overrides,
    }),
    transportRetries: 0,
  });
  const model = await client.model("openrouter", BUNDLED_ID);
  await client.complete(model, { messages: [{ role: "user", content: "hi" }] }).catch(() => undefined);
  if (body === undefined) throw new Error("expected the request to reach fetch");
  return body;
}

describe("B3 routing across successive overrides of one bundled provider", () => {
  it("inherits an earlier override's restriction in a later override that states none", async () => {
    const routed = await bundledDeclaration({ openRouterRouting: { only: ["deepinfra"] } });
    const repriced = await bundledDeclaration({ pricing: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 } });

    const body = await bundledWireRequest([
      { provider: "openrouter", models: [routed] },
      { provider: "openrouter", models: [repriced] },
    ]);

    // The restriction was declared in the first override and never replaced, so it is still
    // the request's — the same effective value the two-catalog comparison computes.
    expect(JSON.parse(body)).toMatchObject({ provider: { only: ["deepinfra"] } });
  });

  it("clears a synthesised template's routing when the effective routing is cleared, so nothing reaches the wire", async () => {
    const routed = await bundledDeclaration({ openRouterRouting: { only: ["deepinfra"] } });
    const moved = await bundledDeclaration({ protocol: "anthropic-messages" });
    const plain = await bundledDeclaration();

    const body = await bundledWireRequest([
      { provider: "openrouter", models: [routed] },
      // The middle declaration cannot send routing, which clears what the first declared; the
      // last therefore inherits nothing. The wire must agree, and the model the last one is
      // templated from is the FIRST override's synthesised model — which still carries it.
      { provider: "openrouter", models: [moved, plain] },
    ]);

    expect(JSON.parse(body)).not.toHaveProperty("provider");
    expect(body).not.toContain("deepinfra");
  });
});
