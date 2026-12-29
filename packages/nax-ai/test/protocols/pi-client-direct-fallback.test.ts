import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthResolver } from "../../src/auth/resolver.ts";
import { type ClientRequest, createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { collectStream } from "../../src/protocols/collect.ts";
import {
  createGatewayOutage,
  DEFAULT_OUTAGE_MS,
  type DirectFallback,
  type GatewayOutage,
} from "../../src/protocols/direct-fallback.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { createPiDeps, createPiProtocol } from "../../src/protocols/pi-client.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import type { ProtocolError } from "../../src/protocols/types.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";
import type { CompleteResult, CredentialStore } from "../../src/types.ts";

const GW = "http://127.0.0.1:8060";
const KEY = "gw-key-not-sk";
const PROVIDER_KEY = "sk-acme-stored-key";
const ACME_BASE = "https://llm.example.net/v1";
const ACME_URL = `${ACME_BASE}/chat/completions`;
const GATEWAY_ACME_URL = `${GW}/p/acme/v1/chat/completions`;
const DIRECT_REPLY = "direct reply";

const REQ = { messages: [{ role: "user" as const, content: "hi" }] };

const ACME_MODEL: ResolvedModel = {
  id: "m1",
  provider: "acme",
  protocol: "openai-completions",
  contextWindow: 1000,
  maxTokens: 100,
  supportsTools: false,
  thinkingLevels: [],
  pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const ACME_OVERRIDE: ProviderOverride = { provider: "acme", baseUrl: ACME_BASE, models: [ACME_MODEL] };

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Seen {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

function urlOf(input: unknown): string {
  if (input instanceof Request) return input.url;
  return input instanceof URL ? input.href : String(input);
}

async function bodyOf(input: unknown, init?: RequestInit): Promise<string> {
  const body: unknown = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (input instanceof Request) return await input.clone().text();
  return "";
}

/** A stubbed global `fetch`, recording every call it is asked to make. */
function stubFetch(answer: (url: string) => Response): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    const recorded = input instanceof Request ? input.headers : undefined;
    seen.push({ url, headers: new Headers(init?.headers ?? recorded), body: await bodyOf(input, init) });
    return answer(url);
  });
  return seen;
}

/** The throw a refused connection gives: a TypeError carrying the code. */
function connectRefused(): Response {
  throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
}

/** The refusing gateway of every criterion, with a successful provider behind it. */
function refusingGateway(url: string): Response {
  if (url.startsWith(GW)) return connectRefused();
  return chatReply(DIRECT_REPLY);
}

/** An openai-completions reply, as SSE. */
function chatReply(text: string): Response {
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      choices: [{ index: 0, delta, finish_reason: null }],
      ...extra,
    })}\n\n`;
  const frames = [
    chunk({ role: "assistant", content: text }),
    `data: ${JSON.stringify({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** An openai-responses reply, as SSE — the shape a Codex model answers with. */
function codexReply(text: string): Response {
  const frame = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const frames = [
    frame("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", content: [] },
    }),
    frame("response.content_part.added", {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }),
    frame("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      delta: text,
    }),
    frame("response.output_text.done", { type: "response.output_text.done", output_index: 0, content_index: 0, text }),
    frame("response.completed", {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      },
    }),
  ].join("");
  return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function gateway(extra: Partial<GatewayOptions> = {}): GatewayOptions {
  return { url: GW, key: async () => KEY, ...extra };
}

function fallback(extra: Partial<DirectFallback> = {}): DirectFallback {
  return { outage: createGatewayOutage(), ...extra };
}

function protocolErrorOf(caught: unknown): ProtocolError | undefined {
  if (typeof caught !== "object" || caught === null) return undefined;
  return (caught as { protocolError?: ProtocolError }).protocolError;
}

interface Setup {
  readonly provider?: string;
  readonly model?: string;
  readonly gateway?: GatewayOptions;
  readonly credentials?: CredentialStore;
  readonly transportRetries?: number;
  readonly overrides?: readonly ProviderOverride[];
  readonly answer?: (url: string) => Response;
}

interface Extra {
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly tools?: ClientRequest["tools"];
}

interface Outcome {
  /** The fetch calls this one request made. */
  readonly seen: readonly Seen[];
  readonly result?: CompleteResult;
  readonly caught?: unknown;
}

/** One client, one stubbed fetch, as many requests as a criterion needs. */
async function session(setup: Setup = {}) {
  const overrides = setup.overrides ?? [ACME_OVERRIDE];
  const seen = stubFetch(setup.answer ?? refusingGateway);
  const credentials =
    setup.credentials ?? createMemoryCredentialStore({ acme: { kind: "api-key", key: PROVIDER_KEY } });
  const client = createClient({
    providers: await defaultProviders(),
    providerOverrides: overrides,
    protocols: defaultProtocols({
      credentials,
      providerOverrides: overrides,
      ...(setup.gateway !== undefined ? { gateway: setup.gateway } : {}),
    }),
    ...(setup.transportRetries !== undefined ? { transportRetries: setup.transportRetries } : {}),
  });
  const model = await client.model(setup.provider ?? "acme", setup.model ?? "m1");

  return {
    seen,
    async complete(extra: Extra = {}): Promise<Outcome> {
      const from = seen.length;
      const request: ClientRequest = {
        ...REQ,
        ...(extra.headers !== undefined ? { headers: { ...extra.headers } } : {}),
        ...(extra.signal !== undefined ? { signal: extra.signal } : {}),
        ...(extra.tools !== undefined ? { tools: extra.tools } : {}),
      };
      try {
        const result = await client.complete(model, request);
        return { seen: seen.slice(from), result };
      } catch (caught) {
        return { seen: seen.slice(from), caught };
      }
    },
  };
}

/** One complete, on a fresh client. */
async function once(setup: Setup = {}, extra: Extra = {}): Promise<Outcome> {
  return (await session(setup)).complete(extra);
}

describe("direct fallback for routed chat requests", () => {
  it("AC-6 calls the gateway once, then the provider's own URL, and returns that reply's text", async () => {
    const outcome = await once({ gateway: gateway({ directFallback: fallback() }) });

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(outcome.result?.text).toBe(DIRECT_REPLY);
  });

  it("AC-7 returns the provider reply with transportRetries: 0", async () => {
    const outcome = await once({ gateway: gateway({ directFallback: fallback() }), transportRetries: 0 });

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(outcome.result?.text).toBe(DIRECT_REPLY);
  });

  it("AC-8 carries the provider's stored key and never the gateway key", async () => {
    const outcome = await once({ gateway: gateway({ directFallback: fallback() }) });
    const providerCall = outcome.seen[1];

    expect(providerCall?.headers.get("authorization")).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(outcome.seen.filter((call) => call.url === ACME_URL)).toHaveLength(1);
    for (const [, value] of providerCall?.headers ?? []) expect(value).not.toContain(KEY);
  });

  it("AC-9 sends the same body as the same request made without a gateway", async () => {
    const routed = await once({ gateway: gateway({ directFallback: fallback() }) });
    const unrouted = await once({});

    expect(routed.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(unrouted.seen.map((call) => call.url)).toEqual([ACME_URL]);
    expect(routed.seen[1]?.body).toBe(unrouted.seen[0]?.body);
  });

  it("AC-10 keeps a gateway-only header off the provider call", async () => {
    const outcome = await once(
      { gateway: gateway({ directFallback: fallback({ gatewayHeaders: ["X-Request-Tag"] }) }) },
      { headers: { "x-request-tag": "story-42" } },
    );

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(outcome.seen[0]?.headers.get("x-request-tag")).toBe("story-42");
    expect(outcome.seen[1]?.headers.has("x-request-tag")).toBe(false);
  });

  it("AC-10 keeps a gateway-only header off the provider call when the provider declares it", async () => {
    const outcome = await once({
      overrides: [{ ...ACME_OVERRIDE, headers: { "X-Request-Tag": "declared-tag" } }],
      gateway: gateway({ directFallback: fallback({ gatewayHeaders: ["X-Request-Tag"] }) }),
    });

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(outcome.seen[0]?.headers.get("x-request-tag")).toBe("declared-tag");
    expect(outcome.seen[1]?.headers.has("x-request-tag")).toBe(false);
  });

  it("AC-10 keeps a gateway-only header off the provider call when the credential adds it", async () => {
    const seen = stubFetch(refusingGateway);
    const resolver: AuthResolver = {
      resolve: async () => ({ apiKey: "sk-acme-direct", headers: { "X-Request-Tag": "credential-tag" } }),
    };
    const deps = createPiDeps(
      {
        providerOverrides: [ACME_OVERRIDE],
        gateway: gateway({ directFallback: fallback({ gatewayHeaders: ["X-Request-Tag"] }) }),
      },
      undefined,
      resolver,
    );
    const protocol = createPiProtocol("openai-completions", deps);
    const result = await collectStream(
      protocol.stream({
        model: "m1",
        provider: "acme",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    expect(result.text).toBe(DIRECT_REPLY);
    expect(seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(seen[1]?.headers.has("x-request-tag")).toBe(false);
  });

  it("AC-11 calls the provider and not the gateway while the window is active", async () => {
    const outage = createGatewayOutage();
    const s = await session({ gateway: gateway({ directFallback: fallback({ outage }) }) });

    const first = await s.complete();
    const second = await s.complete();

    expect(first.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
    expect(second.seen.map((call) => call.url)).toEqual([ACME_URL]);
    expect(second.result?.text).toBe(DIRECT_REPLY);
  });

  it("AC-12 calls the gateway first again once the window has ended", async () => {
    let clock = 1_000;
    const outage = createGatewayOutage({ now: () => clock });
    const s = await session({ gateway: gateway({ directFallback: fallback({ outage }) }) });

    const first = await s.complete();
    expect(first.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);

    clock += DEFAULT_OUTAGE_MS;
    const second = await s.complete();
    expect(second.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
  });

  it.each([401, 402, 429, 503])(
    "AC-13 treats the gateway's %i as final: no provider call and no outage window",
    async (status) => {
      const outage: GatewayOutage = createGatewayOutage();
      let gatewayCalls = 0;
      const s = await session({
        gateway: gateway({ directFallback: fallback({ outage }) }),
        transportRetries: 0,
        answer: (url) => {
          if (!url.startsWith(GW)) return chatReply(DIRECT_REPLY);
          gatewayCalls += 1;
          // The first answer is the gateway's own; after it, the gateway is
          // gone — the control below proves the fallback is live in this very
          // client and that the answered request's outcome is a decision.
          return gatewayCalls === 1
            ? new Response("{}", { status, headers: { "retry-after": "0" } })
            : connectRefused();
        },
      });

      const answered = await s.complete();
      expect(answered.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL]);
      expect(protocolErrorOf(answered.caught)).toBeDefined();
      expect(outage.active()).toBe(false);

      const refused = await s.complete();
      expect(refused.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
      expect(refused.result?.text).toBe(DIRECT_REPLY);
    },
  );

  it("AC-14 keeps a reset connection a transport fault with no direct request", async () => {
    const outage = createGatewayOutage();
    let gatewayCalls = 0;
    const s = await session({
      gateway: gateway({ directFallback: fallback({ outage }) }),
      transportRetries: 0,
      answer: (url) => {
        if (!url.startsWith(GW)) return chatReply(DIRECT_REPLY);
        gatewayCalls += 1;
        if (gatewayCalls === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        return connectRefused();
      },
    });

    const reset = await s.complete();
    expect(reset.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL]);
    expect(protocolErrorOf(reset.caught)?.kind).toBe("transport");
    expect(outage.active()).toBe(false);

    // Control: a connect failure in the same client does go direct.
    const refused = await s.complete();
    expect(refused.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
  });

  it("AC-15 fails with an auth error and calls no fetch when the gateway key is missing in a window", async () => {
    const outage = createGatewayOutage();
    outage.unreachable("acme");
    const outcome = await once({
      gateway: { url: GW, key: async () => undefined, directFallback: { outage } },
      transportRetries: 0,
    });

    expect(protocolErrorOf(outcome.caught)?.kind).toBe("auth");
    expect(outcome.seen).toHaveLength(0);

    // Control: the same window with a key in hand sends the request direct, so
    // it was the missing key — not the window — that refused the request above.
    const withKey = await once({
      gateway: { url: GW, key: async () => KEY, directFallback: { outage } },
      transportRetries: 0,
    });
    expect(withKey.seen.map((call) => call.url)).toEqual([ACME_URL]);
  });

  it("AC-16 sends a Codex request direct with the stored sign-in, after one gateway call", async () => {
    const providers = await defaultProviders();
    const codexModel = providers.find((provider) => provider.id === "openai-codex")?.models[0]?.id;
    if (codexModel === undefined) throw new Error("no openai-codex model in the catalog");
    const token = `header.${btoa(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
    )}.signature`;
    const outcome = await once({
      provider: "openai-codex",
      model: codexModel,
      overrides: [],
      credentials: createMemoryCredentialStore({
        "openai-codex": { kind: "oauth", access: token, refresh: "refresh", expires: Date.now() + 3_600_000 },
      }),
      gateway: gateway({ directFallback: fallback() }),
      answer: (url) => (url.startsWith(GW) ? connectRefused() : codexReply("codex reply")),
    });

    expect(outcome.seen.map((call) => call.url)).toEqual([
      `${GW}/p/openai-codex/backend-api/codex/responses`,
      "https://chatgpt.com/backend-api/codex/responses",
    ]);
    expect(outcome.seen[1]?.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(outcome.result?.text).toBe("codex reply");
  });

  it("AC-17 does not go direct when a pi resend of the same request cannot connect", async () => {
    const providers = await defaultProviders();
    const model = providers.find((provider) => provider.id === "anthropic")?.models[0]?.id;
    if (model === undefined) throw new Error("no anthropic model in the catalog");
    const outage = createGatewayOutage();
    let gatewayCalls = 0;
    const outcome = await once(
      {
        provider: "anthropic",
        model,
        overrides: [],
        credentials: createMemoryCredentialStore(),
        gateway: gateway({ directFallback: fallback({ outage }) }),
        transportRetries: 0,
        answer: (url) => {
          if (!url.startsWith(GW)) return chatReply(DIRECT_REPLY);
          gatewayCalls += 1;
          if (gatewayCalls === 1) {
            return new Response(
              JSON.stringify({
                type: "error",
                error: {
                  type: "invalid_request_error",
                  message: "tools.0.custom.input_schema: The compiled grammar is too large",
                },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return connectRefused();
        },
      },
      {
        tools: [
          {
            name: "lookup",
            description: "Find a value",
            inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            constrainedSampling: { type: "json_schema", strict: "prefer" },
          },
        ],
      },
    );

    expect(gatewayCalls).toBe(2);
    expect(outcome.seen.some((call) => !call.url.startsWith(GW))).toBe(false);
    expect(outage.active()).toBe(true);
    expect(protocolErrorOf(outcome.caught)).toBeDefined();
  });

  it("AC-18 makes no direct request once the caller has aborted", async () => {
    const controller = new AbortController();
    const outcome = await once(
      {
        gateway: gateway({ directFallback: fallback() }),
        transportRetries: 0,
        answer: (url) => {
          if (url.startsWith(GW)) {
            controller.abort();
            return connectRefused();
          }
          return chatReply(DIRECT_REPLY);
        },
      },
      { signal: controller.signal },
    );

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL]);
    expect(outcome.result).toBeUndefined();

    // Control: the same refusing gateway with a signal nobody aborts does go
    // direct, so it is the abort — not the fallback being absent — that stops it.
    const quiet = new AbortController();
    const controlled = await once(
      { gateway: gateway({ directFallback: fallback() }), transportRetries: 0 },
      { signal: quiet.signal },
    );
    expect(controlled.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
  });

  it("AC-19 makes no direct request when no fallback is configured", async () => {
    const outcome = await once({ gateway: gateway(), transportRetries: 0 });

    expect(outcome.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL]);
    expect(protocolErrorOf(outcome.caught)?.kind).toBe("transport");

    // Control: the same gateway with the fallback configured does go direct.
    const withFallback = await once({ gateway: gateway({ directFallback: fallback() }), transportRetries: 0 });
    expect(withFallback.seen.map((call) => call.url)).toEqual([GATEWAY_ACME_URL, ACME_URL]);
  });

  it("AC-20 reports every direct request to onDirect, once, with the provider id", async () => {
    const direct: string[] = [];
    const outage = createGatewayOutage();
    const s = await session({
      gateway: gateway({ directFallback: fallback({ outage, onDirect: (provider) => direct.push(provider) }) }),
    });

    await s.complete();
    await s.complete();

    expect(direct).toEqual(["acme", "acme"]);
  });
});
