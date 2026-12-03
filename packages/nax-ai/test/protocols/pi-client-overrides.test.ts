/**
 * ClientOptions.providerOverrides at the protocol seam (issue #36).
 *
 * The bug these cover is a two-catalog one: overrides patched the catalog
 * `client.model()` reads and not the one the protocol resolves against at
 * request time, so an override model priced and resolved correctly and then
 * threw on the first real request. Every test here therefore crosses the
 * protocol seam — one that stubs the client, or only asserts `client.model()`
 * resolves, passes against the bug.
 */

import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
// Only this test file reaches past pi-ai's top-level export to exercise the
// real openai-completions wire-body builder via its `onPayload` hook — the
// one way to prove issue #47's fix at the actual wire, not merely at the
// synthesised Model. `check-pi-ai-imports` scans `src/`, not `test/`, so this
// does not weaken the adapter boundary the gate protects.
import { streamSimple as openaiCompletionsStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import { createClient } from "../../src/client.ts";
import { createPiDeps, createPiProtocol } from "../../src/protocols/pi-client.ts";
import type { ProtocolOptions } from "../../src/protocols/pi-protocols.ts";
import { normaliseCatalog } from "../../src/providers/catalog.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";

/** An id deliberately absent from pi-ai's bundled snapshot. */
const PHANTOM = "gpt-5.9-not-in-snapshot";

/**
 * A model pi-ai's openai provider really does bundle, used as the control.
 * pi-ai 1.7.0 retired "gpt-4" from the openai provider, the previous control.
 */
const BUNDLED = "gpt-5.5";

const PHANTOM_MODEL: ResolvedModel = {
  id: PHANTOM,
  provider: "openai",
  protocol: "openai-responses",
  pricing: { input: 11, output: 22, cacheRead: 3, cacheWrite: 4 },
  contextWindow: 987654,
  supportsTools: true,
  thinkingLevels: ["off", "high"],
};

const OVERRIDES: readonly ProviderOverride[] = [{ provider: "openai", models: [PHANTOM_MODEL] }];

/** Records the model pi-ai was handed, and ends the stream immediately. */
function stubStream() {
  const models: Model<Api>[] = [];
  const streamSimple = (model: Model<Api>, _context: Context, _options?: SimpleStreamOptions) => {
    models.push(model);
    return (async function* (): AsyncGenerator<AssistantMessageEvent> {
      yield {
        type: "done",
        reason: "stop",
        message: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 0,
        },
      } as AssistantMessageEvent;
    })();
  };
  return { models, streamSimple };
}

/**
 * Drives an override model's synthesised pi Model through pi-ai's REAL
 * openai-completions wire-body builder, capturing the payload via its
 * `onPayload` hook before any network call is attempted (`fetch` is
 * stubbed to throw, so the request never actually leaves the process).
 * This is the only way to prove a `reasoning_effort`/`thinking` value
 * reaches the wire correctly, short of hitting a real provider.
 */
async function wirePayload(
  model: Model<Api>,
  reasoning: "off" | SimpleStreamOptions["reasoning"],
): Promise<Record<string, unknown> | undefined> {
  let captured: Record<string, unknown> | undefined;
  const events = openaiCompletionsStreamSimple(
    model as Parameters<typeof openaiCompletionsStreamSimple>[0],
    // pi-ai 0.86.0 brands the provider-facing context: only normalizeContext()
    // produces a TranscriptContext, so a raw Context can no longer reach an
    // api/ module. Normalising rather than casting also means this test folds
    // the context exactly as the public stream path does.
    normalizeContext({ messages: [] }),
    {
      reasoning,
      apiKey: "test-key",
      fetch: async () => {
        throw new Error("stubbed — no network call should be needed to capture the payload");
      },
      onPayload: (params: unknown) => {
        captured = params as Record<string, unknown>;
        return params;
      },
    } as SimpleStreamOptions,
  );
  for await (const _ of events) {
    // Draining is what runs buildParams/onPayload; the eventual "error"
    // event (from the stubbed fetch) is expected and ignored.
  }
  return captured;
}

/**
 * A client whose one protocol entry is the real pi protocol over a stubbed
 * stream. Built by hand rather than through `defaultProtocols` so the stub can
 * be injected; the options object is the same one both layers see.
 */
function clientOver(options: ProtocolOptions, streamSimple: ReturnType<typeof stubStream>["streamSimple"]) {
  return createClient({
    providers: [],
    providerOverrides: options.providerOverrides ?? [],
    protocols: {
      "openai-responses": { pi: async () => createPiProtocol("openai-responses", createPiDeps(options, streamSimple)) },
    },
  });
}

/** Drives deps.stream to completion for its side effect on the stub. */
async function drive(deps: ReturnType<typeof createPiDeps>, modelId: string, provider: string): Promise<Model<Api>> {
  const model = await deps.resolveModel(modelId, provider);
  for await (const _ of deps.stream(model, { messages: [] }, {}, () => {})) {
    // Drained: the stub records on first pull.
  }
  return model;
}

describe("provider overrides at the protocol seam", () => {
  it("reaches the wire for an override model instead of throwing Unknown model (#36)", async () => {
    const stub = stubStream();
    const client = clientOver({ providerOverrides: OVERRIDES }, stub.streamSimple);

    const model = await client.model("openai", PHANTOM);
    const result = await client.complete(model, { messages: [{ role: "user", content: "hi" }] });

    expect(result.stopReason).toBe("stop");
    expect(stub.models.map((m) => m.id)).toEqual([PHANTOM]);
    expect(stub.models[0]?.provider).toBe("openai");
    expect(stub.models[0]?.contextWindow).toBe(987654);
  });

  it("sends the override's own maxTokens when it declares one", async () => {
    const stub = stubStream();
    const deps = createPiDeps(
      { providerOverrides: [{ provider: "openai", models: [{ ...PHANTOM_MODEL, maxTokens: 2048 }] }] },
      stub.streamSimple,
    );

    await drive(deps, PHANTOM, "openai");

    expect(stub.models[0]?.maxTokens).toBe(2048);
  });

  it("templates an override from the provider's largest-context sibling, not the first in catalog order", async () => {
    const stub = stubStream();
    const deps = createPiDeps({ providerOverrides: OVERRIDES }, stub.streamSimple);

    await drive(deps, PHANTOM, "openai");

    const wire = stub.models[0];
    // The expected sibling is worked out here from the rule, not from a model
    // id: the largest context among the openai-responses siblings that support
    // every level the override declares. Since pi-ai 1.7.0 the first model in
    // catalog order shares the largest one's output ceiling and image input, so
    // `compat` is the inherited field that tells them apart, and the guard
    // below fails the test if a later catalog stops telling them apart at all.
    const siblings = builtinModels()
      .getModels("openai")
      .filter((model) => model.api === "openai-responses");
    const first = siblings[0];
    const declared = PHANTOM_MODEL.thinkingLevels ?? [];
    const largest = siblings
      .filter((model) => declared.every((level) => getSupportedThinkingLevels(model).includes(level)))
      .sort((a, b) => b.contextWindow - a.contextWindow || b.maxTokens - a.maxTokens || (a.id < b.id ? -1 : 1))[0];
    expect(largest?.contextWindow).toBe(1_050_000);
    expect(first?.compat).not.toEqual(largest?.compat);
    expect(wire?.compat).toEqual(largest?.compat);
    expect(wire?.maxTokens).toBe(128_000);
    expect(wire?.input).toEqual(["text", "image"]);
  });

  it("keeps every bundled model of the overridden provider resolvable", async () => {
    const deps = createPiDeps({ providerOverrides: OVERRIDES }, stubStream().streamSimple);
    const bundled = await deps.resolveModel(BUNDLED, "openai");
    expect(bundled.id).toBe(BUNDLED);
  });

  it("does not leak an override into another client in the same process", async () => {
    const withOverrides = createPiDeps({ providerOverrides: OVERRIDES }, stubStream().streamSimple);
    const without = createPiDeps({}, stubStream().streamSimple);

    await expect(withOverrides.resolveModel(PHANTOM, "openai")).resolves.toMatchObject({ id: PHANTOM });
    await expect(without.resolveModel(PHANTOM, "openai")).rejects.toThrow(
      `Unknown model "${PHANTOM}" for provider "openai" in the pi-ai catalog.`,
    );
  });

  it("shares one catalog across deps built from the same overrides array", async () => {
    const options: ProtocolOptions = { providerOverrides: OVERRIDES };
    const first = await createPiDeps(options).resolveModel(PHANTOM, "openai");
    const second = await createPiDeps(options).resolveModel(PHANTOM, "openai");
    expect(first).toBe(second);
  });

  it("leaves the shared catalog untouched when no overrides are given", async () => {
    const first = await createPiDeps().resolveModel(BUNDLED, "openai");
    const second = await createPiDeps({}).resolveModel(BUNDLED, "openai");
    expect(first).toBe(second);
  });

  it("applies an override baseUrl to the override's own model and to bundled ones", async () => {
    const stub = stubStream();
    const deps = createPiDeps(
      { providerOverrides: [{ provider: "openai", baseUrl: "https://proxy.internal/v1", models: [PHANTOM_MODEL] }] },
      stub.streamSimple,
    );

    await drive(deps, PHANTOM, "openai");
    await drive(deps, BUNDLED, "openai");

    expect(stub.models.map((m) => [m.id, m.baseUrl])).toEqual([
      [PHANTOM, "https://proxy.internal/v1"],
      [BUNDLED, "https://proxy.internal/v1"],
    ]);
  });

  it("applies override headers to every model of the provider", async () => {
    const stub = stubStream();
    const deps = createPiDeps(
      { providerOverrides: [{ provider: "openai", headers: { "x-tenant": "acme" }, models: [PHANTOM_MODEL] }] },
      stub.streamSimple,
    );

    await drive(deps, BUNDLED, "openai");
    expect(stub.models[0]?.headers).toEqual({ "x-tenant": "acme" });
  });

  it("keeps the last of a repeated id, as the client-side catalog does", async () => {
    // normaliseCatalog stores into a Map, so the last entry wins there. The
    // wire resolves by first match, so an array here would keep the first and
    // the two catalogs would name different models for one id.
    const deps = createPiDeps({
      providerOverrides: [
        {
          provider: "openai",
          models: [
            { ...PHANTOM_MODEL, contextWindow: 111 },
            { ...PHANTOM_MODEL, contextWindow: 222 },
          ],
        },
      ],
    });

    const clientSide = normaliseCatalog(await defaultProviders(["openai"]), [
      {
        provider: "openai",
        models: [
          { ...PHANTOM_MODEL, contextWindow: 111 },
          { ...PHANTOM_MODEL, contextWindow: 222 },
        ],
      },
    ]);

    await expect(deps.resolveModel(PHANTOM, "openai")).resolves.toMatchObject({ contextWindow: 222 });
    expect(clientSide.model("openai", PHANTOM)?.contextWindow).toBe(222);
  });

  it("throws at construction for a provider the backend catalog does not know", () => {
    expect(() =>
      createPiDeps({
        providerOverrides: [
          { provider: "totally-made-up", models: [{ ...PHANTOM_MODEL, provider: "totally-made-up" }] },
        ],
      }),
    ).toThrow(/totally-made-up/);
  });

  it("throws at construction naming the model and the api when the provider has no sibling on it", () => {
    expect(() =>
      createPiDeps({
        providerOverrides: [{ provider: "openai", models: [{ ...PHANTOM_MODEL, protocol: "anthropic-messages" }] }],
      }),
    ).toThrow(new RegExp(`${PHANTOM}.*anthropic-messages|anthropic-messages.*${PHANTOM}`));
  });

  it("rejects an override model whose own provider field names a different provider", () => {
    // Symmetric with normaliseCatalog: the model would land in openai's bucket
    // keeping provider "anthropic", and createPiDeps.stream resolves auth from
    // model.provider — so the request would be signed for the wrong provider.
    let message = "";
    try {
      createPiDeps({
        providerOverrides: [{ provider: "openai", models: [{ ...PHANTOM_MODEL, provider: "anthropic" }] }],
      });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain("openai");
    expect(message).toContain(PHANTOM);
    expect(message).toContain("anthropic");
  });

  it("lets an override win over a bundled id while every other bundled model survives", async () => {
    const collide: ResolvedModel = { ...PHANTOM_MODEL, id: BUNDLED, contextWindow: 4242 };
    const deps = createPiDeps({ providerOverrides: [{ provider: "openai", models: [collide] }] });

    const overridden = await deps.resolveModel(BUNDLED, "openai");
    expect(overridden.contextWindow).toBe(4242);
    expect(overridden.cost).toMatchObject({ input: 11, output: 22, cacheRead: 3, cacheWrite: 4 });

    // The count is asserted the only way the deps surface allows: every id the
    // bundled snapshot carries for this provider must still resolve. A rebuild
    // that dropped siblings, or an append that left the bundled model ahead of
    // the override, both fail here.
    const [openai] = await defaultProviders(["openai"]);
    expect(openai?.models.length).toBeGreaterThan(1);
    for (const bundled of openai?.models ?? []) {
      await expect(deps.resolveModel(bundled.id, "openai")).resolves.toMatchObject({ id: bundled.id });
    }
  });
});

/**
 * `ResolvedModel.thinkingLevelMap` and the thinking-aware `pickTemplate`
 * (issue #47).
 *
 * In pi-ai 1.1.0, `space-bunny` is a larger-context sibling that supports
 * all positive thinking levels but marks "off" unsupported. Excluding "off"
 * from template compatibility picked it over `deepseek-v4-flash` and turned
 * a non-thinking request into reasoning_effort "low". These tests exercise
 * the real catalog and wire builder to catch that regression on future bumps.
 *
 * pi-ai 1.4.0 dropped `opencode-go/deepseek-v4-flash`, and no remaining
 * opencode-go completions sibling supports "off" together with "low", "high"
 * and "max". The compatible-template cases therefore run on openrouter, and
 * opencode-go is the subject of the derive (case 3) cases, templated off the
 * size winner `beam-free`, whose "off" is null.
 */
describe("thinkingLevelMap synthesis (issue #47)", () => {
  /**
   * Absent from pi-ai's bundled snapshot, which is the premise of the whole
   * describe: an override only synthesises a model when pi has never heard of
   * the id. `deepseek-v4.1-flash` used to serve here and pi-ai 0.87.0 added
   * it, which turned this suite red for a reason that had nothing to do with
   * issue #47 — so the premise is now asserted rather than assumed.
   */
  const ABSENT = "deepseek-v9.9-not-in-snapshot";
  const ABSENT_OPENROUTER = "deepseek/deepseek-v9.9-not-in-snapshot";

  it("rests on ids pi-ai does not bundle", async () => {
    const [opencodeGo, openrouter] = await defaultProviders(["opencode-go", "openrouter"]);
    expect(opencodeGo?.models.map((model) => model.id)).not.toContain(ABSENT);
    expect(openrouter?.models.map((model) => model.id)).not.toContain(ABSENT_OPENROUTER);
  });

  /** On opencode-go, where no sibling is compatible: always the derive path. */
  const OVERRIDE: ResolvedModel = {
    id: ABSENT,
    provider: "opencode-go",
    protocol: "openai-completions",
    pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 500_000,
    supportsTools: true,
    // The reported case: "off" plus three thinking levels, none of them the
    // lone "max" that kimi-k3's map would have left standing pre-fix.
    thinkingLevels: ["off", "low", "high", "max"],
  };

  /** The same declaration on openrouter, where compatible siblings exist. */
  const COMPATIBLE_OVERRIDE: ResolvedModel = { ...OVERRIDE, id: ABSENT_OPENROUTER, provider: "openrouter" };

  it("templates the override off a sibling supporting off as well as positive thinking levels", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [COMPATIBLE_OVERRIDE] }] });
    const model = await deps.resolveModel(COMPATIBLE_OVERRIDE.id, "openrouter");

    // The template's own off value, inherited as-is: openrouter spells it "none".
    expect(model.thinkingLevelMap).toMatchObject({ off: "none", low: "low", high: "high", max: "max" });
    expect(model.compat).toMatchObject({ thinkingFormat: "openrouter" });
  });

  it("round-trips each declared level to the wire correctly, without collapsing to 'max'", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [COMPATIBLE_OVERRIDE] }] });
    const model = await deps.resolveModel(COMPATIBLE_OVERRIDE.id, "openrouter");

    // Issue #47's regression collapsed every level to "max" (on opencode-go,
    // via kimi-k3's map). Here only "max" can fail: the size winner,
    // x-ai/grok-4.20, does not support it, so a wrong pick clamps it to "high".
    await expect(wirePayload(model, "low")).resolves.toMatchObject({ reasoning: { effort: "low" } });
    await expect(wirePayload(model, "high")).resolves.toMatchObject({ reasoning: { effort: "high" } });
    await expect(wirePayload(model, "max")).resolves.toMatchObject({ reasoning: { effort: "max" } });
  });

  it("sends the provider's own off value, never a positive level, when a compatible sibling exists", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [COMPATIBLE_OVERRIDE] }] });
    const model = await deps.resolveModel(COMPATIBLE_OVERRIDE.id, "openrouter");

    await expect(wirePayload(model, "off")).resolves.toMatchObject({ reasoning: { effort: "none" } });
  });

  it("never clamps a declared 'off' up to a paid level when no compatible sibling exists", async () => {
    // Case 3: no opencode-go sibling is compatible, and the size winner
    // beam-free marks "off" null. Inheriting that null would tell pi "off" is
    // unsupported, and pi clamps an "off" request up to the lowest supported
    // level: reasoning_effort "low", billed.
    const deps = createPiDeps({ providerOverrides: [{ provider: "opencode-go", models: [OVERRIDE] }] });
    const model = await deps.resolveModel(OVERRIDE.id, "opencode-go");

    expect(getSupportedThinkingLevels(model)).toContain("off");
    const payload = await wirePayload(model, "off");
    expect(payload).not.toHaveProperty("reasoning_effort");
    expect(JSON.stringify(payload)).not.toContain('"off"');
    // Recorded, not endorsed: beam-free has no thinkingFormat, so nothing at
    // all is sent for "off" — no disable signal either. On pi-ai 1.1.0 this
    // override inherited deepseek-v4-flash's "deepseek" format and sent
    // `thinking: { type: "disabled" }`. A bump that changes this shape again
    // should fail here and be looked at.
    expect(payload).not.toHaveProperty("thinking");
  });

  it("prefers a level-compatible sibling over the larger-context incompatible one, falling back to size order otherwise", async () => {
    const compatible: ResolvedModel = { ...COMPATIBLE_OVERRIDE, thinkingLevels: ["off", "low", "high", "max"] };
    // No single "opencode-go" sibling supports "off", "high" and "xhigh"
    // together in the real catalog (verified against the bundled snapshot),
    // so this forces the size-order fallback even under the new rule.
    const noCompatibleSibling: ResolvedModel = {
      ...OVERRIDE,
      id: "phantom-no-combo",
      thinkingLevels: ["off", "high", "xhigh"],
    };

    const deps = createPiDeps({
      providerOverrides: [
        { provider: "openrouter", models: [compatible] },
        { provider: "opencode-go", models: [noCompatibleSibling] },
      ],
    });

    const compatModel = await deps.resolveModel(compatible.id, "openrouter");
    // `off: "none"` is what tells the picks apart: a map derived off the size
    // winner (x-ai/grok-4.20, which has no map) would leave "off" unset.
    expect(compatModel.thinkingLevelMap).toMatchObject({ off: "none", low: "low", high: "high", max: "max" });

    const fallbackModel = await deps.resolveModel(noCompatibleSibling.id, "opencode-go");
    // The size-order fallback is beam-free, whose "off" is unsupported.
    // Derivation keeps the override's declared levels instead of inheriting
    // the sibling's positive levels wholesale.
    expect(fallbackModel.thinkingLevelMap).toMatchObject({ high: "high", xhigh: "xhigh" });
  });

  it("derives a map from the override's own levels when no compatible sibling exists, without inventing 'off'", async () => {
    const noCompatibleSibling: ResolvedModel = {
      ...OVERRIDE,
      id: "phantom-no-combo-2",
      thinkingLevels: ["off", "high", "xhigh"],
    };
    const deps = createPiDeps({ providerOverrides: [{ provider: "opencode-go", models: [noCompatibleSibling] }] });
    const model = await deps.resolveModel(noCompatibleSibling.id, "opencode-go");

    expect(model.thinkingLevelMap).toMatchObject({
      minimal: null, // undeclared levels map to null
      low: null,
      medium: null,
      high: "high", // declared, retains the template's wire value
      xhigh: "xhigh", // declared, retains the template's wire value
      max: null,
    });
    // Declared, but beam-free's own "off" is null: the key is left unset, so
    // "off" stays supported without inventing a string for it.
    expect("off" in (model.thinkingLevelMap ?? {})).toBe(false);
  });

  it("keeps the template's null 'off' when the override does not declare 'off'", async () => {
    // No opencode-go sibling supports "minimal" and "max" together, so this
    // too takes the derive path off beam-free.
    const noOff: ResolvedModel = { ...OVERRIDE, id: "phantom-no-off", thinkingLevels: ["minimal", "max"] };
    const deps = createPiDeps({ providerOverrides: [{ provider: "opencode-go", models: [noOff] }] });
    const model = await deps.resolveModel(noOff.id, "opencode-go");

    expect(model.thinkingLevelMap).toMatchObject({ off: null });
  });

  it("still sends the wire's disable-thinking signal when the derived map's off is undefined, not null", async () => {
    // Regression: an earlier version of deriveThinkingLevelMap collapsed
    // "template has no 'off' key" (undefined) and "template marks off
    // unsupported" (null) into a single explicit null. pi's deepseek,
    // openrouter and string-thinking thinkingFormat branches distinguish
    // them via `model.thinkingLevelMap?.off !== null` — undefined reads true
    // (send the disable signal), null reads false (suppress it) — so writing
    // null where the template had no key silently dropped
    // `thinking: { type: "disabled" }` on every non-thinking request.
    //
    // No real "deepseek" provider sibling on openai-completions declares an
    // "off" key at all (verified against the bundled catalog), and none
    // supports "xhigh", so this override falls into Case 3 (derive) with a
    // deepseek-format template whose off is genuinely absent, not null.
    const noXhighSupport: ResolvedModel = {
      id: "deepseek-v4.2-flash",
      provider: "deepseek",
      protocol: "openai-completions",
      pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 500_000,
      supportsTools: true,
      thinkingLevels: ["off", "high", "xhigh"],
    };
    const deps = createPiDeps({ providerOverrides: [{ provider: "deepseek", models: [noXhighSupport] }] });
    const model = await deps.resolveModel(noXhighSupport.id, "deepseek");

    // The derived map itself must leave "off" unset, not null.
    expect(model.thinkingLevelMap?.off).toBeUndefined();
    expect("off" in (model.thinkingLevelMap ?? {})).toBe(false);

    const payload = await wirePayload(model, "off");
    expect(payload).toMatchObject({ thinking: { type: "disabled" } });
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it("lets an explicit ResolvedModel.thinkingLevelMap win over both the template's and the derived map", async () => {
    const explicit: ResolvedModel = {
      ...OVERRIDE,
      id: "phantom-explicit-map",
      // Deliberately incompatible with any real sibling, so the derive path
      // would otherwise run — proving the explicit map wins over it too, not
      // just over a compatible template's.
      thinkingLevels: ["off", "high", "xhigh"],
      thinkingLevelMap: { off: null, high: "custom-high", xhigh: "custom-xhigh" },
    };
    const deps = createPiDeps({ providerOverrides: [{ provider: "opencode-go", models: [explicit] }] });
    const model = await deps.resolveModel(explicit.id, "opencode-go");

    expect(model.thinkingLevelMap).toEqual({ off: null, high: "custom-high", xhigh: "custom-xhigh" });

    const payload = await wirePayload(model, "high");
    expect(payload).toMatchObject({ reasoning_effort: "custom-high" });
  });
});

/**
 * OpenRouter endpoint pinning (issue #43).
 *
 * Asserted at the wire body through pi-ai's real openai-completions builder,
 * not at the synthesised `Model`: `compat.openRouterRouting` sitting on a model
 * object proves nothing about what pi sends, and this whole field exists to
 * change a request body. The ids are real entries in pi-ai's bundled
 * `openrouter` catalog, matching this file's house style.
 */
describe("openRouterRouting (issue #43)", () => {
  const PINNED: ResolvedModel = {
    id: "deepseek/deepseek-chat",
    provider: "openrouter",
    protocol: "openai-completions",
    pricing: { input: 0.25, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 163840,
    supportsTools: true,
    thinkingLevels: [],
    openRouterRouting: { allow_fallbacks: false, only: ["deepinfra"], quantizations: ["fp8"], sort: "price" },
  };

  it("sends the declaration as the request body's provider field", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [PINNED] }] });
    const model = await deps.resolveModel(PINNED.id, "openrouter");

    await expect(wirePayload(model, "off")).resolves.toMatchObject({
      provider: { allow_fallbacks: false, only: ["deepinfra"], quantizations: ["fp8"], sort: "price" },
    });
  });

  it("sends the throughput and latency preferences as provider fields", async () => {
    // Upstream pi-ai 1.1.0 documents both as number-or-percentile-object.
    // Forwarded verbatim, so the wire shape is the declared shape.
    const routed: ResolvedModel = {
      ...PINNED,
      openRouterRouting: { preferred_min_throughput: { p90: 40 }, preferred_max_latency: 2.5 },
    };
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [routed] }] });
    const model = await deps.resolveModel(routed.id, "openrouter");

    await expect(wirePayload(model, "off")).resolves.toMatchObject({
      provider: { preferred_min_throughput: { p90: 40 }, preferred_max_latency: 2.5 },
    });
  });

  it("sends no provider field for a model that declares no routing", async () => {
    // The control. Without it, a change that unconditionally set `provider`
    // would pass the test above while pinning every model in the catalog.
    const deps = createPiDeps({});
    const model = await deps.resolveModel("deepseek/deepseek-chat", "openrouter");

    const payload = await wirePayload(model, "off");
    expect(payload).not.toHaveProperty("provider");
  });

  it("keeps the template's other compat settings rather than replacing the object", async () => {
    // `thinkingFormat: "openrouter"` is detected for this provider and is what
    // translates a thinking level on the wire; a compat object rebuilt from
    // routing alone would silently drop it.
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [PINNED] }] });
    const model = await deps.resolveModel(PINNED.id, "openrouter");

    expect(model.compat).toMatchObject({ thinkingFormat: "openrouter" });
  });

  it("refuses a routing declaration the wire could never send", async () => {
    // Same rule as the client-side catalog, raised from the same module, so
    // the two catalogs cannot disagree about which configs are legal.
    const unreachable: ResolvedModel = {
      ...PINNED,
      id: "anthropic/claude-on-openrouter",
      protocol: "anthropic-messages",
    };

    expect(() => createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [unreachable] }] })).toThrow(
      /openai-completions/,
    );
  });
});

/**
 * Effective routing across successive same-id declarations of a BUNDLED
 * provider (finding 6).
 *
 * `applyOverrides` keys by id with last-wins, so a second declaration of one id
 * replaced the first model wholesale — including the restriction it carried —
 * and a request the caller had pinned fell back to OpenRouter's routing
 * lottery. `override-declaration.ts` now compares the two catalogs on the
 * effective value, so the wire has to resolve it the same way; otherwise the
 * check would bless a restriction the request never carries.
 */
describe("routing across successive same-id declarations (finding 6)", () => {
  /** A bundled openrouter entry, amended: no routing of its own. */
  const AMENDED: ResolvedModel = {
    id: "deepseek/deepseek-chat",
    provider: "openrouter",
    protocol: "openai-completions",
    pricing: { input: 0.25, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 163840,
    supportsTools: true,
    thinkingLevels: [],
  };

  it("AC-2 inherits the earlier declaration's restriction when a later one omits it", async () => {
    const routed: ResolvedModel = { ...AMENDED, openRouterRouting: { data_collection: "deny", only: ["deepinfra"] } };
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [routed, { ...AMENDED }] }] });
    const model = await deps.resolveModel(AMENDED.id, "openrouter");

    // The declaration that wins the id states no routing; the request must
    // still be the restricted one, serialized as such.
    const payload = await wirePayload(model, "off");
    expect(payload).toMatchObject({ provider: { data_collection: "deny", only: ["deepinfra"] } });
    expect(JSON.stringify(payload)).toContain('"only":["deepinfra"]');
  });

  it("AC-2/AC-4 lets an explicit replacement win, and a later omission inherit the replacement", async () => {
    const routed: ResolvedModel = { ...AMENDED, openRouterRouting: { only: ["deepinfra"] } };
    const replaced: ResolvedModel = { ...AMENDED, openRouterRouting: { only: ["together"] } };
    const deps = createPiDeps({
      providerOverrides: [{ provider: "openrouter", models: [routed, replaced, { ...AMENDED }] }],
    });
    const model = await deps.resolveModel(AMENDED.id, "openrouter");

    const payload = await wirePayload(model, "off");
    expect(payload).toMatchObject({ provider: { only: ["together"] } });
    expect(JSON.stringify(payload)).not.toContain("deepinfra");
  });

  it("does not invent a restriction for a single declaration that states none", async () => {
    // Control for both cases above: inheritance must not turn into a default.
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [{ ...AMENDED }] }] });

    const payload = await wirePayload(await deps.resolveModel(AMENDED.id, "openrouter"), "off");
    expect(payload).not.toHaveProperty("provider");
  });

  it("clears an inherited restriction when a declaration switches protocol, so a switch back cannot resurrect it", async () => {
    // The middle declaration states no routing AND cannot send one, so the
    // restriction is gone from the wire at that point (routingFor drops it) —
    // and the client-side comparison treats the same switch as clearing it.
    // The later openai-completions declaration must therefore inherit nothing,
    // or the outgoing model and the comparison would disagree again.
    const routed: ResolvedModel = { ...AMENDED, openRouterRouting: { only: ["deepinfra"] } };
    const elsewhere: ResolvedModel = { ...AMENDED, protocol: "anthropic-messages" };
    const deps = createPiDeps({
      providerOverrides: [{ provider: "openrouter", models: [routed, elsewhere, { ...AMENDED }] }],
    });
    const model = await deps.resolveModel(AMENDED.id, "openrouter");

    expect(model.api).toBe("openai-completions");
    expect(await wirePayload(model, "off")).not.toHaveProperty("provider");
  });
});

/**
 * Amending a model the base catalog already carries (issue #43, hardening).
 *
 * `pickTemplate` answers "what does a model of this provider on this api look
 * like", which is the right question for a phantom id and the wrong one for an
 * id the catalog already has: the honest template for `deepseek/deepseek-chat`
 * is `deepseek/deepseek-chat`. Real bundled ids, because a synthetic fixture
 * would not reproduce the size ordering that causes this.
 */
describe("amending a bundled model (issue #43)", () => {
  const AMENDED: ResolvedModel = {
    id: "deepseek/deepseek-chat",
    provider: "openrouter",
    protocol: "openai-completions",
    // Corrected pricing is the usual reason to amend a bundled entry; no
    // maxTokens is declared, which is what exposes the inherited one.
    pricing: { input: 0.25, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 163840,
    supportsTools: true,
    thinkingLevels: [],
  };

  it("inherits the model's own output ceiling, not the largest sibling's", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [AMENDED] }] });
    const [bundled] = (await defaultProviders(["openrouter"]))
      .flatMap((p) => p.models)
      .filter((m) => m.id === AMENDED.id);
    const amended = await deps.resolveModel(AMENDED.id, "openrouter");

    expect(bundled?.maxTokens).toBeDefined();
    expect(amended.maxTokens).toBe(bundled?.maxTokens);
  });

  it("does not inherit image support the model does not have", async () => {
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [AMENDED] }] });
    const amended = await deps.resolveModel(AMENDED.id, "openrouter");

    expect(amended.input).toEqual(["text"]);
  });

  it("still templates a phantom id off a sibling, since it has no entry of its own", async () => {
    // The rule only fires on an id the base catalog carries; everything the
    // #39 and #47 template rules do for a phantom must be unchanged.
    const phantom: ResolvedModel = { ...AMENDED, id: "deepseek/deepseek-v9-not-in-snapshot" };
    const deps = createPiDeps({ providerOverrides: [{ provider: "openrouter", models: [phantom] }] });

    await expect(deps.resolveModel(phantom.id, "openrouter")).resolves.toMatchObject({ id: phantom.id });
  });
});

/** Model declarations select an existing backend wire format (nax#2696). */
describe("thinkingFormat", () => {
  const LOCAL = {
    ...PHANTOM_MODEL,
    id: "local-qwen",
    provider: "together",
    protocol: "openai-completions",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    thinkingFormat: "qwen-chat-template",
  } as const satisfies ResolvedModel;

  /**
   * The provider the declared-format cases borrow a template from. Two things
   * make a host usable: its template has to accept `reasoning_effort`, or the
   * effort half of each expectation cannot appear, and its own format has to
   * be none of the declared ones and has to send a `reasoning` object, or
   * "the declared format replaced the template's" proves nothing. Together
   * served until pi-ai 1.7.0 removed both of its reasoning-effort models.
   */
  const FORMAT_HOST = "openrouter";

  it.each([
    [undefined, false],
    ["off", false],
    ["minimal", true],
    ["low", true],
    ["medium", true],
    ["high", true],
    ["xhigh", true],
    ["max", true],
  ] as const)("sends chat-template thinking for %s", async (reasoning, enabled) => {
    const deps = createPiDeps({
      providerOverrides: [
        {
          provider: "together",
          baseUrl: "http://127.0.0.1:18080/v1",
          models: [LOCAL],
        },
      ],
    });
    const model = await deps.resolveModel(LOCAL.id, "together");
    const payload = await wirePayload(model, reasoning);
    expect(payload).toMatchObject({ chat_template_kwargs: { enable_thinking: enabled, preserve_thinking: true } });
    expect(payload).not.toHaveProperty("reasoning");
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it.each([undefined, "off"] as const)(
    "disables chat-template thinking for an off-only model with %s",
    async (reasoning) => {
      const offOnly = { ...LOCAL, thinkingLevels: ["off"] } as const;
      const deps = createPiDeps({ providerOverrides: [{ provider: "together", models: [offOnly] }] });
      const model = await deps.resolveModel(offOnly.id, "together");

      await expect(wirePayload(model, reasoning)).resolves.toMatchObject({
        chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
      });
    },
  );

  it("uses the declared format's effort vocabulary instead of a borrowed provider's mapping", async () => {
    const local = { ...LOCAL, provider: "groq", thinkingFormat: "openai", thinkingLevels: ["off", "high"] } as const;
    const deps = createPiDeps({
      providerOverrides: [{ provider: "groq", baseUrl: "http://127.0.0.1:18080/v1", models: [local] }],
    });
    const model = await deps.resolveModel(local.id, "groq");

    await expect(wirePayload(model, "high")).resolves.toMatchObject({ reasoning_effort: "high" });
  });

  it("keeps an explicit thinkingLevelMap when selecting a format", async () => {
    const local = {
      ...LOCAL,
      provider: FORMAT_HOST,
      thinkingFormat: "openai",
      thinkingLevelMap: { high: "medium" },
    } as const;
    const deps = createPiDeps({ providerOverrides: [{ provider: FORMAT_HOST, models: [local] }] });
    const model = await deps.resolveModel(local.id, FORMAT_HOST);

    await expect(wirePayload(model, "high")).resolves.toMatchObject({ reasoning_effort: "medium" });
  });

  it.each(["anthropic-messages", "openai-responses", "google-generative-ai"])(
    "rejects a thinkingFormat on %s in both catalogs",
    (protocol) => {
      const unreachable = { ...LOCAL, protocol, provider: "openai" };
      const overrides = [{ provider: "openai", models: [unreachable] }];
      const error = new RegExp(`local-qwen.*thinkingFormat.*${protocol}`);
      expect(() => normaliseCatalog([], overrides)).toThrow(error);
      expect(() => createPiDeps({ providerOverrides: overrides })).toThrow(error);
    },
  );

  // Together's own format is an on/off switch. Until pi-ai 1.7.0 the template
  // an override borrowed there also accepted `reasoning_effort`, so "high" sent
  // both. 1.7.0 removed those models and no Together model accepts the field
  // now, so "high" sends the switch alone: a change on the wire for a Together
  // override that declares no format, made by the catalog rather than here. `maxTokens` is declared so the body does not depend on
  // which sibling the template happens to be.
  it.each([
    ["off", '"reasoning":{"enabled":false}}'],
    ["high", '"reasoning":{"enabled":true}}'],
  ] as const)("sends Together's own body for %s when no format is declared", async (reasoning, suffix) => {
    const { thinkingFormat: _, ...legacy } = { ...LOCAL, maxTokens: 384_000 };
    const deps = createPiDeps({ providerOverrides: [{ provider: "together", models: [legacy] }] });
    const model = await deps.resolveModel(LOCAL.id, "together");
    const payload = await wirePayload(model, reasoning);
    expect(payload).not.toHaveProperty("chat_template_kwargs");
    expect(payload).not.toHaveProperty("reasoning_effort");
    const prefix =
      '{"model":"local-qwen","messages":[],"stream":true,"stream_options":{"include_usage":true},"max_tokens":384000,';
    expect(JSON.stringify(payload)).toBe(prefix + suffix);
  });

  it.each([
    ["qwen", "off", { enable_thinking: false }],
    ["qwen", "high", { enable_thinking: true, reasoning_effort: "high" }],
    ["deepseek", "off", { thinking: { type: "disabled" } }],
    ["deepseek", "high", { thinking: { type: "enabled" }, reasoning_effort: "high" }],
    ["zai", "off", { thinking: { type: "disabled" } }],
    ["zai", "high", { thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "high" }],
    ["openai", "high", { reasoning_effort: "high" }],
  ] as const)("sends the declared %s format for %s", async (thinkingFormat, reasoning, fields) => {
    const deps = createPiDeps({
      providerOverrides: [{ provider: FORMAT_HOST, models: [{ ...LOCAL, provider: FORMAT_HOST, thinkingFormat }] }],
    });
    const model = await deps.resolveModel(LOCAL.id, FORMAT_HOST);
    const payload = await wirePayload(model, reasoning);
    expect(payload).toMatchObject(fields);
    expect(payload).not.toHaveProperty("reasoning");
  });

  it("rejects an OpenAI format when the inherited compat disables reasoning_effort", () => {
    const incompatible = { ...LOCAL, provider: "ant-ling", thinkingFormat: "openai" } as const;
    expect(() => createPiDeps({ providerOverrides: [{ provider: "ant-ling", models: [incompatible] }] })).toThrow(
      /local-qwen.*thinkingFormat.*reasoning_effort/,
    );
  });

  it("combines thinkingFormat with routing while keeping sibling models unchanged", async () => {
    const { thinkingFormat: _, ...sibling } = LOCAL;
    const deps = createPiDeps({
      providerOverrides: [
        {
          provider: "together",
          models: [
            { ...LOCAL, openRouterRouting: { only: ["local-endpoint"] } },
            { ...sibling, id: "default-format" },
          ],
        },
      ],
    });
    const overridden = await deps.resolveModel(LOCAL.id, "together");
    const control = await deps.resolveModel("default-format", "together");
    const defaults = createPiDeps({ providerOverrides: [{ provider: "together", models: [sibling] }] });
    const template = await defaults.resolveModel(LOCAL.id, "together");
    expect(overridden.compat).toEqual({
      ...template.compat,
      thinkingFormat: "qwen-chat-template",
      openRouterRouting: { only: ["local-endpoint"] },
    });
    expect(await wirePayload(overridden, "high")).toMatchObject({
      chat_template_kwargs: { enable_thinking: true },
      provider: { only: ["local-endpoint"] },
    });
    expect(await wirePayload(control, "high")).toMatchObject({ reasoning: { enabled: true } });
    expect(await wirePayload(control, "high")).not.toHaveProperty("provider");
  });
});
