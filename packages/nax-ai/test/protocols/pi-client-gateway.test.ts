import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";
import type { CredentialStore, StoredCredential } from "../../src/types.ts";

const GW = "http://127.0.0.1:8060";
const KEY = "gw-key-not-sk";
const REQ = { messages: [{ role: "user" as const, content: "hi" }] };

interface Seen {
  url: string;
  headers: Headers;
  body: string;
}

function gateway(extra: Partial<GatewayOptions> = {}): GatewayOptions {
  return { url: GW, key: async () => KEY, ...extra };
}

const envBackup = { ...process.env };
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...envBackup };
});

function stubFetch(): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: unknown, init?: { headers?: ConstructorParameters<typeof Headers>[0]; body?: unknown }) => {
      const req = input instanceof Request ? input : undefined;
      seen.push({
        url: req !== undefined ? req.url : String(input instanceof URL ? input.href : input),
        headers: new Headers(init?.headers ?? req?.headers),
        body: String(init?.body),
      });
      throw new Error("intercepted: no network");
    },
  );
  return seen;
}

async function run(opts: {
  provider: string;
  model: string;
  gateway?: GatewayOptions;
  credentials?: CredentialStore;
  overrides?: readonly ProviderOverride[];
  sessionId?: string;
  clientApp?: { name: string };
}): Promise<void> {
  const overrides = opts.overrides ?? [];
  const client = createClient({
    providers: await defaultProviders(),
    providerOverrides: overrides,
    protocols: defaultProtocols({
      ...(opts.credentials !== undefined ? { credentials: opts.credentials } : {}),
      providerOverrides: overrides,
      ...(opts.gateway !== undefined ? { gateway: opts.gateway } : {}),
    }),
    transportRetries: 0,
  });
  const model = await client.model(opts.provider, opts.model);
  await client
    .complete(model, { ...REQ, ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}) })
    .catch(() => undefined);
}

const ANTHROPIC = {
  provider: "anthropic",
  model: (await defaultProviders()).find((p) => p.id === "anthropic")?.models[0]?.id ?? "missing",
};
const storeFor = (provider: string, key: string) =>
  createMemoryCredentialStore({ [provider]: { kind: "api-key", key } });

describe("gateway routing of chat requests", () => {
  it("AC-1 sends a bundled anthropic request to /p/anthropic/", async () => {
    const seen = stubFetch();
    await run({ ...ANTHROPIC, gateway: gateway() });
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/`)).toBe(true);
  });

  it("AC-2 keeps an introduced provider's base path", async () => {
    const seen = stubFetch();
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
    await run({
      provider: "acme",
      model: "m1",
      gateway: gateway(),
      overrides: [{ provider: "acme", baseUrl: "https://llm.example.net/api/v1", models: [model] }],
    });
    expect(seen[0]?.url.startsWith(`${GW}/p/acme/api/v1/`)).toBe(true);
  });

  it("AC-3 uses the overridden base URL path of a bundled provider", async () => {
    const seen = stubFetch();
    await run({
      ...ANTHROPIC,
      gateway: gateway(),
      overrides: [{ provider: "anthropic", baseUrl: "https://mirror.example.net/alt" }],
    });
    expect(seen[0]?.url.startsWith(`${GW}/p/anthropic/alt`)).toBe(true);
  });

  it("AC-4 carries the gateway key as x-api-key", async () => {
    const seen = stubFetch();
    await run({ ...ANTHROPIC, gateway: gateway() });
    expect(seen[0]?.headers.get("x-api-key")).toBe(KEY);
  });

  it("AC-5 never reads the credential store for a routed provider", async () => {
    stubFetch();
    const read = vi.fn(async (): Promise<StoredCredential | undefined> => undefined);
    const credentials: CredentialStore = {
      read,
      modify: async () => undefined,
      delete: async () => {},
    };
    await run({ ...ANTHROPIC, gateway: gateway(), credentials });
    expect(read).not.toHaveBeenCalled();
  });

  it("AC-6 never sends the provider's environment key", async () => {
    const seen = stubFetch();
    process.env.ANTHROPIC_API_KEY = "ENV-SENTINEL-123";
    await run({ ...ANTHROPIC, gateway: gateway() });
    expect(seen.length).toBeGreaterThan(0);
    for (const [, value] of seen[0]?.headers ?? []) expect(value).not.toContain("ENV-SENTINEL-123");
  });

  it("AC-7 routed anthropic body equals the direct body", async () => {
    const seen = stubFetch();
    await run({ ...ANTHROPIC, gateway: gateway() });
    await run({ ...ANTHROPIC, credentials: storeFor("anthropic", "sk-ant-api03-direct") });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.body).toBe(seen[1]?.body);
  });

  it("AC-8 routed openai body with a non-sk key equals the direct body with an sk key", async () => {
    const seen = stubFetch();
    const openai = { provider: "openai", model: "gpt-5.5" };
    await run({ ...openai, gateway: gateway() });
    await run({ ...openai, credentials: storeFor("openai", "sk-direct-key") });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.body).toBe(seen[1]?.body);
  });

  it("AC-9 carries the opencode session header unchanged", async () => {
    const seen = stubFetch();
    const probe = await defaultProviders();
    const model = probe.find((p) => p.id === "opencode-go")?.models[0]?.id;
    if (model === undefined) throw new Error("no opencode-go model in the catalog");
    const target = { provider: "opencode-go", model };
    await run({ ...target, gateway: gateway(), sessionId: "sess-1" });
    await run({ ...target, credentials: storeFor("opencode-go", "direct-key"), sessionId: "sess-1" });
    const direct = seen[1]?.headers.get("x-opencode-session");
    expect(direct).toBeTruthy();
    expect(seen[0]?.headers.get("x-opencode-session")).toBe(direct);
  });

  it("AC-10 carries the same User-Agent as the direct request", async () => {
    const seen = stubFetch();
    await run({ ...ANTHROPIC, gateway: gateway() });
    await run({ ...ANTHROPIC, credentials: storeFor("anthropic", "sk-ant-api03-direct") });
    const direct = seen[1]?.headers.get("user-agent");
    expect(direct).toBeTruthy();
    expect(seen[0]?.headers.get("user-agent")).toBe(direct);
  });

  it("drops caller credential headers on a routed request", async () => {
    const seen = stubFetch();
    const client = createClient({
      providers: await defaultProviders(),
      protocols: defaultProtocols({ gateway: gateway() }),
      transportRetries: 0,
    });
    const model = await client.model(ANTHROPIC.provider, ANTHROPIC.model);
    await client
      .complete(model, { ...REQ, headers: { "X-Api-Key": `${KEY}+provider-secret`, "x-keep": "1" } })
      .catch(() => undefined);
    expect(seen[0]?.headers.get("x-api-key")).toBe(KEY);
    expect(seen[0]?.headers.get("x-keep")).toBe("1");
  });

  describe("redirects (real servers)", () => {
    const servers: http.Server[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
    });
    async function listen(handler: http.RequestListener): Promise<number> {
      const server = http.createServer(handler);
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return (server.address() as AddressInfo).port;
    }

    async function redirected() {
      let secondHits = 0;
      const second = await listen((_req, res) => {
        secondHits++;
        res.statusCode = 200;
        res.end("{}");
      });
      const first = await listen((_req, res) => {
        res.statusCode = 302;
        res.setHeader("location", `http://127.0.0.1:${second}/landed`);
        res.end();
      });
      const client = createClient({
        providers: await defaultProviders(),
        protocols: defaultProtocols({ gateway: gateway({ url: `http://127.0.0.1:${first}` }) }),
        transportRetries: 0,
      });
      const model = await client.model(ANTHROPIC.provider, ANTHROPIC.model);
      const outcome = await client.complete(model, REQ).then(
        () => "ok",
        () => "error",
      );
      return { hits: () => secondHits, outcome };
    }

    it("AC-11 the redirect target receives no request", async () => {
      const r = await redirected();
      expect(r.hits()).toBe(0);
    });

    it("AC-12 the routed call ends in an error", async () => {
      const r = await redirected();
      expect(r.outcome).toBe("error");
    });
  });

  it("AC-13/AC-14 a provider outside gateway.providers goes direct with its stored key", async () => {
    const seen = stubFetch();
    await run({
      ...ANTHROPIC,
      gateway: gateway({ providers: ["openai"] }),
      credentials: storeFor("anthropic", "sk-ant-api03-direct"),
    });
    expect(seen[0]?.url.startsWith("https://api.anthropic.com/")).toBe(true);
    expect(seen[0]?.headers.get("x-api-key")).toBe("sk-ant-api03-direct");
  });

  const codexJwt = `h.${Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
  ).toString("base64url")}.s`;
  it("AC-15 openai-codex goes to its own URL when providers does not list it", async () => {
    const seen = stubFetch();
    const probe = await defaultProviders();
    const model = probe.find((p) => p.id === "openai-codex")?.models[0]?.id;
    if (model === undefined) throw new Error("no openai-codex model in the catalog");
    await run({
      provider: "openai-codex",
      model,
      gateway: gateway({ providers: ["anthropic"] }),
      credentials: createMemoryCredentialStore({
        "openai-codex": { kind: "oauth", access: codexJwt, refresh: "r", expires: Date.now() + 3_600_000 },
      }),
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.url.startsWith("https://chatgpt.com/")).toBe(true);
  });
});
