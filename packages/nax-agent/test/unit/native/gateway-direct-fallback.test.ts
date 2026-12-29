/**
 * US-004: the `fallback: "direct"` setting — schema, wiring, the shared outage
 * state (one per gateway url), the warning that reports an outage, and the auth
 * stamp of a request that went to the provider instead of the gateway.
 *
 * A refusing gateway is a fetch double that throws `ECONNREFUSED` for the
 * gateway URL and answers for provider URLs; the provider is a catalog override
 * so its protocol is known and its own URL is observable.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _clientDeps,
  _resetCredentialStore,
  _resetNativeClient,
  type BuildNativeClientOptions,
  buildNativeClient,
  type GuardedCredentialStore,
  getNativeClient,
  type NativeGatewayOptions,
  naxCredentialStore,
  servedAuth,
} from "@nathapp/nax-agent/internal";
import { createClient, createMemoryCredentialStore } from "@nathapp/nax-ai";
import { NativeGatewaySchema } from "#src/config/schemas-gateway";
import { getSafeLogger, setAgentLogger } from "#src/infra/index";
import { nativeComplete } from "#src/native/complete";
import { _resetGatewayOutages, toGatewayOptions } from "#src/native/gateway";
import { NativeSessionAdapter } from "#src/native/session-adapter";
import type { SendTurnOpts } from "#src/session/session-types";
import type { CodingTool } from "#src/tools/index";
import { assertDefined, cleanupTempDir, makeLogger, makeTempDir, mockFetch } from "#test/helpers/index";

const GW = "http://127.0.0.1:8060";
const OTHER_GW = "http://127.0.0.1:8061";
const PROVIDER = "gw-prov";
const PROVIDER_BASE = "http://127.0.0.1:9/v1";
const OVERRIDE_MODEL = "gw-probe";
const GATEWAY_KEY = "gw-key-stored";
const PROVIDER_KEY = "provider-key-stored";
const TAG_HEADER = "x-request-tag";

const REAL_BUILD = _clientDeps.build;
const REAL_NOW = Date.now;
const FAKE_CLIENT = createClient({ providers: [], protocols: {} });

const OVERRIDE = {
  provider: PROVIDER,
  baseUrl: PROVIDER_BASE,
  models: [
    {
      id: OVERRIDE_MODEL,
      protocol: "openai-completions" as const,
      contextWindow: 1000,
      maxTokens: 100,
      supportsTools: true,
      thinkingLevels: ["off" as const],
      pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  ],
};

const routedOpts = { model: { provider: PROVIDER, model: `${PROVIDER}/${OVERRIDE_MODEL}` } };

interface Seen {
  readonly url: string;
  readonly headers: Headers;
}

const realFetch = globalThis.fetch;
const envBackup = { ...process.env };
let seen: Seen[];
let dir: string;
/** Gateway calls still answered with a refused connection; `Infinity` = always refusing. */
let refusals: number;
let gatewayAnswer: () => Response;
let providerAnswer: () => Response;
/** Milliseconds added to `Date.now()`, so a test can end an outage window. */
let clockShift: number;

function connectRefused(): Error {
  return Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
}

function chunk(delta: object, finishReason: string | null, usage?: object): object {
  return {
    id: "x",
    object: "chat.completion.chunk",
    created: 0,
    model: OVERRIDE_MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage !== undefined ? { usage } : {}),
  };
}

function sse(frames: readonly object[]): Response {
  const body = `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textReply(text: string): Response {
  return sse([
    chunk({ role: "assistant", content: text }, null),
    chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
  ]);
}

function toolCallReply(callId: string, name: string): Response {
  const toolCall = { index: 0, id: callId, type: "function", function: { name, arguments: "{}" } };
  return sse([
    chunk({ role: "assistant", tool_calls: [toolCall] }, null),
    chunk({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
  ]);
}

beforeEach(() => {
  seen = [];
  clockShift = 0;
  refusals = Number.POSITIVE_INFINITY;
  gatewayAnswer = () => textReply("gateway-reply");
  providerAnswer = () => textReply("provider-reply");
  dir = makeTempDir("nax-gw-direct-");
  process.env.NAX_GLOBAL_CONFIG_DIR = dir;
  delete process.env.NAX_GATEWAY_KEY;
  _resetCredentialStore();
  _resetNativeClient();
  _resetGatewayOutages();
  _clientDeps.build = (overrides, options?: BuildNativeClientOptions) =>
    buildNativeClient(overrides, { ...options, transportRetries: 0 });
  Date.now = () => REAL_NOW() + clockShift;
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const url = req !== undefined ? req.url : String(input instanceof URL ? input.href : input);
    seen.push({ url, headers: new Headers(init?.headers ?? req?.headers) });
    if (url.startsWith(GW)) {
      if (refusals > 0) {
        refusals -= 1;
        throw connectRefused();
      }
      return gatewayAnswer();
    }
    return providerAnswer();
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = REAL_NOW;
  process.env = { ...envBackup };
  _clientDeps.build = REAL_BUILD;
  _resetNativeClient();
  _resetCredentialStore();
  _resetGatewayOutages();
  setAgentLogger(null);
  cleanupTempDir(dir);
});

function storeKey(id: string, key: string): Promise<unknown> {
  return naxCredentialStore().modify(id, async () => ({ kind: "api-key", key }));
}

const memoryStore = () => createMemoryCredentialStore();

function routedCtx(gateway: NativeGatewayOptions) {
  return { catalogOverrides: [OVERRIDE], sessionKey: "s1", gateway };
}

const turnOpts = { interactionHandler: { onInteraction: async () => ({ answer: "" }) } };

function sessionOpts(root: string) {
  return {
    agentName: "native",
    workdir: root,
    transcriptDir: root,
    timeoutSeconds: 60,
    modelDef: { provider: PROVIDER, model: `${PROVIDER}/${OVERRIDE_MODEL}` },
    resolvedPermissions: { mode: "default" as const, toolGrants: [], bashApproval: "gated" as const },
  };
}

function isGuardedCredentialStore(store: unknown): store is GuardedCredentialStore {
  return typeof store === "object" && store !== null && "servedAuth" in store;
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────

describe("the fallback setting in NativeGatewaySchema", () => {
  test('AC-1: accepts fallback: "direct" and returns it in the parsed value', () => {
    const parsed = NativeGatewaySchema.parse({ url: GW, fallback: "direct" });
    expect(parsed.fallback).toBe("direct");
  });

  test('AC-2: rejects fallback: "always"', () => {
    const result = NativeGatewaySchema.safeParse({ url: GW, fallback: "always" });
    expect(result.success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// toGatewayOptions
// ─────────────────────────────────────────────────────────────────────────────

describe("toGatewayOptions and the direct fallback", () => {
  test("AC-3: a gateway without fallback returns no directFallback property", () => {
    const options = toGatewayOptions({ url: GW }, memoryStore);
    expect("directFallback" in options).toBe(false);
  });

  test("AC-4: two settings with the same url and fallback direct share one outage", () => {
    const first = toGatewayOptions({ url: GW, fallback: "direct" }, memoryStore).directFallback;
    const second = toGatewayOptions({ url: GW, providers: [PROVIDER], fallback: "direct" }, memoryStore).directFallback;
    assertDefined(first, "the first setting's directFallback");
    assertDefined(second, "the second setting's directFallback");
    expect(first.outage).toBe(second.outage);
  });

  test("AC-5: two settings with different urls have different outages", () => {
    const first = toGatewayOptions({ url: GW, fallback: "direct" }, memoryStore).directFallback;
    const second = toGatewayOptions({ url: OTHER_GW, fallback: "direct" }, memoryStore).directFallback;
    assertDefined(first, "the first setting's directFallback");
    assertDefined(second, "the second setting's directFallback");
    expect(first.outage).not.toBe(second.outage);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The client memo
// ─────────────────────────────────────────────────────────────────────────────

describe("the client memo includes fallback and tagHeader", () => {
  let built: number;

  beforeEach(() => {
    built = 0;
    _clientDeps.build = async () => {
      built += 1;
      return FAKE_CLIENT;
    };
  });

  test("AC-15: two gateway settings that differ only in fallback build two clients", async () => {
    await getNativeClient([], { url: GW });
    await getNativeClient([], { url: GW, fallback: "direct" });
    expect(built).toBe(2);
  });

  test("AC-16: two gateway settings that differ only in tagHeader build two clients", async () => {
    await getNativeClient([], { url: GW });
    await getNativeClient([], { url: GW, tagHeader: TAG_HEADER });
    expect(built).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// nativeComplete
// ─────────────────────────────────────────────────────────────────────────────

describe("nativeComplete with a direct fallback", () => {
  test("AC-6: a refusing gateway answers with the provider's reply and no adapterFailure", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    await storeKey(PROVIDER, PROVIDER_KEY);
    const result = await nativeComplete("hi", routedOpts, routedCtx({ url: GW, fallback: "direct" }));
    expect(result.adapterFailure).toBeUndefined();
    expect(result.output).toBe("provider-reply");
    expect(seen.some((s) => s.url.startsWith(`${GW}/p/${PROVIDER}/`))).toBe(true);
    expect(seen.some((s) => s.url.startsWith(PROVIDER_BASE))).toBe(true);
  });

  test("AC-7: the auth stamp is the provider credential's, not the gateway's", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    await storeKey(PROVIDER, PROVIDER_KEY);
    const result = await nativeComplete("hi", routedOpts, routedCtx({ url: GW, fallback: "direct" }));
    expect(result.auth).toBeDefined();
    expect(result.auth).toEqual(servedAuth(PROVIDER));
    expect(result.auth).not.toEqual(servedAuth("gateway"));
  });

  test("AC-10: once the window has ended the next request reaches the gateway and stamps its identity", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    await storeKey(PROVIDER, PROVIDER_KEY);
    refusals = 1;
    const context = routedCtx({ url: GW, fallback: "direct" });
    const first = await nativeComplete("hi", routedOpts, context);
    expect(first.output).toBe("provider-reply");
    assertDefined(servedAuth(PROVIDER), "the provider credential's identity");
    expect(first.auth).toEqual(servedAuth(PROVIDER));
    clockShift += 61_000;
    const next = await nativeComplete("hi", routedOpts, context);
    expect(next.output).toBe("gateway-reply");
    expect(next.auth).toBeDefined();
    expect(next.auth).toEqual(servedAuth("gateway"));
  });

  test("AC-12: two calls in one outage window log one native-gateway warning naming url, provider and 60", async () => {
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    try {
      await storeKey("gateway", GATEWAY_KEY);
      await storeKey(PROVIDER, PROVIDER_KEY);
      const context = routedCtx({ url: GW, fallback: "direct" });
      await nativeComplete("one", routedOpts, context);
      await nativeComplete("two", routedOpts, context);
    } finally {
      setAgentLogger(previous);
    }
    const warnings = logger.calls.filter((call) => call.level === "warn" && call.stage === "native-gateway");
    expect(warnings).toHaveLength(1);
    const [warning] = warnings;
    assertDefined(warning, "the native-gateway warning");
    const text = `${warning.message} ${JSON.stringify(warning.data ?? {})}`;
    expect(text).toContain(GW);
    expect(text).toContain(PROVIDER);
    expect(text).toContain("60");
    expect(seen.filter((s) => s.url.startsWith(GW))).toHaveLength(1);
  });

  test("AC-13: no argument of that warning contains the gateway key", async () => {
    const secret = "gw-key-must-not-leak-9f3a";
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    try {
      await storeKey("gateway", secret);
      await storeKey(PROVIDER, PROVIDER_KEY);
      const context = routedCtx({ url: GW, fallback: "direct" });
      await nativeComplete("one", routedOpts, context);
      await nativeComplete("two", routedOpts, context);
    } finally {
      setAgentLogger(previous);
    }
    const warning = logger.calls.find((call) => call.level === "warn" && call.stage === "native-gateway");
    assertDefined(warning, "the native-gateway warning");
    for (const argument of [warning.stage, warning.message, JSON.stringify(warning.data ?? {})]) {
      expect(argument).not.toContain(secret);
    }
  });

  test("a missing gateway key fails as today and never goes direct", async () => {
    // A usable provider credential makes a direct request possible, so only the
    // gateway key being read first keeps one from happening.
    await storeKey(PROVIDER, PROVIDER_KEY);
    const result = await nativeComplete("hi", routedOpts, routedCtx({ url: GW, fallback: "direct" }));
    expect(result.adapterFailure?.outcome).toBe("fail-auth");
    expect(result.adapterFailure?.message).toContain("NAX_GATEWAY_KEY");
    expect(seen).toHaveLength(0);
  });

  test("AC-14: with no provider credential the direct request fails as fail-service-down", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    const result = await nativeComplete("hi", routedOpts, routedCtx({ url: GW, fallback: "direct" }));
    expect(result.adapterFailure?.outcome).toBe("fail-service-down");
    // The direct request's missing credential is nax-ai's `overloaded` kind, not
    // the exhausted-transport failure an unreachable gateway produces.
    expect(result.adapterFailure?.message).toBe("nax-ai service overloaded");
    expect(seen.some((s) => s.url.startsWith(PROVIDER_BASE))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// NativeSessionAdapter
// ─────────────────────────────────────────────────────────────────────────────

describe("a session turn with a direct fallback", () => {
  test("AC-8: an adapter with its own credentials stamps that store's identity for the provider", async () => {
    let captured: GuardedCredentialStore | undefined;
    _clientDeps.build = async (overrides, options?: BuildNativeClientOptions) => {
      if (isGuardedCredentialStore(options?.credentials)) captured = options.credentials;
      return buildNativeClient(overrides, { ...options, transportRetries: 0 });
    };
    const adapter = new NativeSessionAdapter([OVERRIDE], {
      gateway: { url: GW, fallback: "direct" },
      credentials: {
        kind: "memory",
        credentials: {
          gateway: { kind: "api-key", key: GATEWAY_KEY },
          [PROVIDER]: { kind: "api-key", key: PROVIDER_KEY },
        },
      },
    });
    const handle = await adapter.openSession("own-credentials", sessionOpts(dir));
    const turn = await adapter.sendTurn(handle, "hi", turnOpts);
    assertDefined(captured, "the store the adapter handed the client builder");
    expect(turn.auth).toBeDefined();
    expect(turn.auth).toEqual(captured.servedAuth(PROVIDER));
    expect(turn.auth?.source).toBe("memory");
  });

  test("AC-9: a turn whose second round trip reaches the gateway stamps the gateway identity", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    await storeKey(PROVIDER, PROVIDER_KEY);
    refusals = 1;
    providerAnswer = () => toolCallReply("call_1", "Probe");
    const probe: CodingTool = {
      name: "Probe",
      description: "Probe stub",
      inputSchema: { type: "object", properties: {}, required: [] },
      scope: { pathFields: [] },
      async run() {
        return { content: "probe ran" };
      },
    };
    const adapter = new NativeSessionAdapter([OVERRIDE], { gateway: { url: GW, fallback: "direct" } });
    const handle = await adapter.openSession("two-round-trips", { ...sessionOpts(dir), noTurnDeadline: true });
    const opts: SendTurnOpts = {
      codingTools: [probe],
      interactionHandler: {
        async onInteraction(request) {
          // The outage window ends between the two round trips.
          if (request.kind === "coding-tool") clockShift += 61_000;
          return { answer: "probe output" };
        },
      },
    };
    const turn = await adapter.sendTurn(handle, "hi", opts);
    expect(seen.some((s) => s.url.startsWith(PROVIDER_BASE))).toBe(true);
    expect(seen.filter((s) => s.url.startsWith(GW))).toHaveLength(2);
    expect(turn.auth).toBeDefined();
    expect(turn.auth).toEqual(servedAuth("gateway"));
  });

  test("AC-11: a tagged turn sends the tag header on the gateway call and not on the provider call", async () => {
    await storeKey("gateway", GATEWAY_KEY);
    await storeKey(PROVIDER, PROVIDER_KEY);
    const adapter = new NativeSessionAdapter([OVERRIDE], {
      gateway: { url: GW, tagHeader: TAG_HEADER, fallback: "direct" },
    });
    const handle = await adapter.openSession("tagged", { ...sessionOpts(dir), requestTag: "demo/US-004" });
    await adapter.sendTurn(handle, "hi", turnOpts);
    const gatewayCall = seen.find((s) => s.url.startsWith(GW));
    const providerCall = seen.find((s) => s.url.startsWith(PROVIDER_BASE));
    assertDefined(gatewayCall, "the gateway call");
    assertDefined(providerCall, "the direct provider call");
    expect(gatewayCall.headers.get(TAG_HEADER)).toBe("demo/US-004");
    expect(providerCall.headers.get(TAG_HEADER)).toBeNull();
  });
});
