import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { createGatewayOutage } from "../../src/protocols/direct-fallback.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import type { ProtocolError } from "../../src/protocols/types.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";
import type { ProviderOverride, ResolvedModel } from "../../src/providers/types.ts";
import type { CredentialStore } from "../../src/types.ts";

const GW = "http://127.0.0.1:8060";
const KEY = "gw-key";
const PROVIDER_KEY = "sk-acme";
const BASE = "https://llm.example.net/v1";
const PROVIDER_URL = `${BASE}/chat/completions`;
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
const override: ProviderOverride = { provider: "acme", baseUrl: BASE, models: [model] };

function errorOf(caught: unknown): ProtocolError | undefined {
  if (typeof caught !== "object" || caught === null) return undefined;
  return (caught as { protocolError?: ProtocolError }).protocolError;
}
function response(status: number, text: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message: text } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
function reply(): Response {
  const frames = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`;
  return new Response(frames, { headers: { "content-type": "text/event-stream" } });
}
interface Setup {
  credentials?: CredentialStore;
  answer?: (url: string) => Response;
  providerKey?: string;
  headers?: Readonly<Record<string, string>>;
}
async function run(setup: Setup = {}) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push(url);
    if (url.startsWith(GW)) throw Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" });
    return (setup.answer ?? (() => reply()))(url);
  });
  const credentials =
    setup.credentials ??
    createMemoryCredentialStore({ acme: { kind: "api-key", key: setup.providerKey ?? PROVIDER_KEY } });
  const gateway: GatewayOptions = { url: GW, key: async () => KEY, directFallback: { outage: createGatewayOutage() } };
  const client = createClient({
    providers: await defaultProviders(),
    providerOverrides: [override],
    protocols: defaultProtocols({ credentials, providerOverrides: [override], gateway }),
  });
  try {
    return {
      result: await client.complete(await client.model("acme", "m1"), {
        messages: [{ role: "user", content: "hi" }],
        ...(setup.headers !== undefined ? { headers: setup.headers } : {}),
      }),
      seen,
    };
  } catch (caught) {
    return { caught, seen };
  }
}
afterEach(() => vi.unstubAllGlobals());

/** A Codex request, whose error text carries no status prefix of its own. */
async function runCodex(answer: (url: string) => Response) {
  const providers = await defaultProviders();
  const codexModel = providers.find((provider) => provider.id === "openai-codex")?.models[0]?.id;
  if (codexModel === undefined) throw new Error("no openai-codex model in the catalog");
  const seen: string[] = [];
  vi.stubGlobal("fetch", (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push(url);
    if (url.startsWith(GW)) throw Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" });
    return answer(url);
  });
  const token = `header.${btoa(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
  )}.signature`;
  const credentials = createMemoryCredentialStore({
    "openai-codex": { kind: "oauth", access: token, refresh: "refresh", expires: Date.now() + 3_600_000 },
  });
  const gateway: GatewayOptions = { url: GW, key: async () => KEY, directFallback: { outage: createGatewayOutage() } };
  const client = createClient({ providers, protocols: defaultProtocols({ credentials, gateway }) });
  try {
    return {
      seen,
      result: await client.complete(await client.model("openai-codex", codexModel), {
        messages: [{ role: "user", content: "hi" }],
      }),
    };
  } catch (caught) {
    return { caught, seen };
  }
}

describe("direct fallback credential failures", () => {
  it("AC-1 maps a missing provider credential to overloaded", async () => {
    const outcome = await run({ credentials: createMemoryCredentialStore() });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)?.message).toContain("gateway could not be reached");
  });
  it("AC-2 maps a credential-store read throw to overloaded without cause", async () => {
    const base = createMemoryCredentialStore();
    const credentials: CredentialStore = {
      read: async () => {
        throw new Error("store unavailable");
      },
      modify: (provider, fn) => base.modify(provider, fn),
      delete: (provider) => base.delete(provider),
    };
    const outcome = await run({ credentials });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)).not.toHaveProperty("cause");
  });
  it("AC-3 maps provider 401 bad key to overloaded without status", async () => {
    const outcome = await run({ answer: () => response(401, "bad key") });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)).not.toHaveProperty("status");
    expect(errorOf(outcome.caught)?.message).toContain("gateway could not be reached");
    expect(errorOf(outcome.caught)?.message).toContain("bad key");
  });
  it("AC-4 does not retry a rejected provider credential", async () => {
    const outcome = await run({ answer: () => response(401, "bad key") });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(outcome.seen.filter((url) => url === PROVIDER_URL)).toHaveLength(1);
  });
  it("keeps direct request setup errors classified as bad-request", async () => {
    const outcome = await run({ headers: { "invalid header": "value" } });
    expect(outcome.caught).toBeInstanceOf(Error);
    expect((outcome.caught as Error).name).toBe("ProtocolSetupError");
    expect((outcome.caught as Error).message).toContain("Invalid header name");
  });
  it("AC-5 maps provider 402 to overloaded without retryAfter", async () => {
    const outcome = await run({ answer: () => response(402, "payment required", { "retry-after": "17" }) });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)).not.toHaveProperty("retryAfter");
  });
  it("AC-6 never sends the gateway key as the provider credential", async () => {
    const outcome = await run({ providerKey: KEY });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(outcome.seen.filter((url) => url === PROVIDER_URL)).toHaveLength(0);
  });
  it("AC-7 preserves rate-limit for a provider 429", async () => {
    const outcome = await run({ answer: () => response(429, "too many requests") });
    expect(errorOf(outcome.caught)?.kind).toBe("rate-limit");
  });
  it("AC-8 preserves bad-request for a provider 400", async () => {
    const outcome = await run({ answer: () => response(400, "invalid request") });
    expect(errorOf(outcome.caught)?.kind).toBe("bad-request");
  });
  it("B2 maps a quota-worded provider 429 to overloaded without status or retryAfter", async () => {
    const outcome = await run({
      answer: () => response(429, "You exceeded your current quota", { "retry-after": "12" }),
    });
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)).not.toHaveProperty("status");
    expect(errorOf(outcome.caught)).not.toHaveProperty("retryAfter");
    expect(errorOf(outcome.caught)?.message).toContain("gateway could not be reached");
  });
  it("B2 maps a direct Codex 401 to overloaded without status", async () => {
    const outcome = await runCodex(() => response(401, "bad key"));
    expect(errorOf(outcome.caught)?.kind).toBe("overloaded");
    expect(errorOf(outcome.caught)).not.toHaveProperty("status");
    expect(errorOf(outcome.caught)?.message).toContain("gateway could not be reached");
  });
});
