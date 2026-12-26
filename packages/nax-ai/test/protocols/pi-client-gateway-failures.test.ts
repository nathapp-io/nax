import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import type { ProtocolError, ProtocolEvent } from "../../src/protocols/types.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";

const GW = "http://127.0.0.1:8060";
const KEY = "gw-key-not-sk";
const SENTINEL = "SENTINEL-SECRET-42";
const REQ = { messages: [{ role: "user" as const, content: "hi" }] };

const envBackup = { ...process.env };
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...envBackup };
});

function gateway(key: GatewayOptions["key"] = async () => KEY): GatewayOptions {
  return { url: GW, key };
}

interface Seen {
  url: string;
  headers: Headers;
}

function stubFetch(status?: number): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: ConstructorParameters<typeof Headers>[0] }) => {
    const req = input instanceof Request ? input : undefined;
    seen.push({
      url: req !== undefined ? req.url : String(input instanceof URL ? input.href : input),
      headers: new Headers(init?.headers ?? req?.headers),
    });
    if (status !== undefined) return new Response("{}", { status, headers: { "retry-after": "0" } });
    throw new Error("intercepted: no network");
  });
  return seen;
}

async function lastError(opts: {
  provider: string;
  model?: string;
  gateway: GatewayOptions;
  overrides?: readonly ProviderOverride[];
  headers?: Record<string, string>;
  credentials?: ReturnType<typeof createMemoryCredentialStore>;
}): Promise<ProtocolError | undefined> {
  const overrides = opts.overrides ?? [];
  const providers = await defaultProviders();
  const client = createClient({
    providers,
    providerOverrides: overrides,
    protocols: defaultProtocols({
      providerOverrides: overrides,
      gateway: opts.gateway,
      ...(opts.credentials !== undefined ? { credentials: opts.credentials } : {}),
    }),
    transportRetries: 0,
  });
  const modelId = opts.model ?? providers.find((p) => p.id === opts.provider)?.models[0]?.id ?? "missing";
  const model = await client.model(opts.provider, modelId);
  let error: ProtocolError | undefined;
  for await (const ev of client.stream(model, {
    ...REQ,
    ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
  }) as AsyncIterable<ProtocolEvent>) {
    if (ev.type === "error") error = ev.error;
  }
  return error;
}

const NAMES = [
  "AUTHORIZATION",
  "Proxy-Authorization",
  "X-Api-Key",
  "Api-Key",
  "X-Goog-Api-Key",
  "CF-AIG-Authorization",
  "Cookie",
];

function noSentinel(seen: Seen[]): void {
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) for (const [, v] of s.headers) expect(v).not.toContain(SENTINEL);
}

const acme = (headers?: Record<string, string>): ProviderOverride => {
  const model: ResolvedModel = {
    id: "m1",
    provider: "acme",
    protocol: "openai-completions",
    contextWindow: 1000,
    maxTokens: 100,
    supportsTools: false,
    thinkingLevels: [],
    pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return {
    provider: "acme",
    baseUrl: "https://llm.example.net/v1",
    ...(headers !== undefined ? { headers } : {}),
    models: [model],
  };
};

describe("credential headers on routed requests", () => {
  for (const name of NAMES) {
    it(`AC-1 drops declared ${name}`, async () => {
      const seen = stubFetch();
      await lastError({ provider: "acme", model: "m1", gateway: gateway(), overrides: [acme({ [name]: SENTINEL })] });
      noSentinel(seen);
    });
    it(`AC-1 drops caller ${name}`, async () => {
      const seen = stubFetch();
      await lastError({
        provider: "acme",
        model: "m1",
        gateway: gateway(),
        overrides: [acme()],
        headers: { [name]: SENTINEL },
      });
      noSentinel(seen);
    });
  }

  it("AC-2 keeps a declared x-team header", async () => {
    const seen = stubFetch();
    await lastError({ provider: "acme", model: "m1", gateway: gateway(), overrides: [acme({ "x-team": "a" })] });
    expect(seen[0]?.headers.get("x-team")).toBe("a");
  });

  it("AC-3 drops an ANTHROPIC_CUSTOM_HEADERS authorization", async () => {
    const seen = stubFetch();
    process.env.ANTHROPIC_CUSTOM_HEADERS = "Authorization: Bearer env-secret";
    await lastError({ provider: "anthropic", gateway: gateway() });
    expect(seen.length).toBeGreaterThan(0);
    for (const [, v] of seen[0]?.headers ?? []) expect(v).not.toContain("env-secret");
  });

  it("AC-4 drops an OPENAI_CUSTOM_HEADERS api-key", async () => {
    const seen = stubFetch();
    process.env.OPENAI_CUSTOM_HEADERS = "api-key: env-secret";
    await lastError({ provider: "openai", model: "gpt-5.5", gateway: gateway() });
    expect(seen.length).toBeGreaterThan(0);
    for (const [, v] of seen[0]?.headers ?? []) expect(v).not.toContain("env-secret");
  });
});

describe("routed request failures", () => {
  it("AC-5/6/7 a missing key is an auth error naming the gateway key, with no fetch", async () => {
    const seen = stubFetch();
    const err = await lastError({ provider: "anthropic", gateway: gateway(async () => undefined) });
    expect(err?.kind).toBe("auth");
    expect(err?.message).toContain("gateway key");
    expect(seen).toHaveLength(0);
  });

  it("AC-8 an empty key is an auth error", async () => {
    stubFetch();
    expect((await lastError({ provider: "anthropic", gateway: gateway(async () => "") }))?.kind).toBe("auth");
  });

  it("AC-9/10 a rejecting key lookup is an auth error keeping its cause", async () => {
    stubFetch();
    const boom = new Error("store fault");
    const err = await lastError({
      provider: "anthropic",
      gateway: gateway(async () => {
        throw boom;
      }),
    });
    expect(err?.kind).toBe("auth");
    const chain: unknown[] = [];
    for (let c: unknown = err; c !== undefined && chain.length < 10; c = (c as { cause?: unknown }).cause)
      chain.push(c);
    expect(chain).toContain(boom);
  });

  it("AC-11 a 429 from the gateway is a rate-limit error", async () => {
    stubFetch(429);
    const err = await lastError({ provider: "anthropic", gateway: gateway() });
    expect(err?.kind).toBe("rate-limit");
  });

  it("AC-12/13 the reserved provider id gateway is refused with no fetch", async () => {
    const seen = stubFetch();
    const err = await lastError({
      provider: "gateway",
      model: "m1",
      gateway: gateway(),
      credentials: createMemoryCredentialStore({ gateway: { kind: "api-key", key: "stored-gw" } }),
      overrides: [
        { ...acme(), provider: "gateway", models: [{ ...(acme().models?.[0] as ResolvedModel), provider: "gateway" }] },
      ],
    });
    expect(err?.kind).toBe("auth");
    expect(err?.message).toContain("gateway");
    expect(seen).toHaveLength(0);
  });
});
