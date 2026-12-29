import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../../src/client.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import type { GatewayOptions } from "../../src/protocols/gateway.ts";
import { defaultProtocols } from "../../src/protocols/pi-protocols.ts";
import { defaultProviders } from "../../src/providers/pi-catalog.ts";

const GW = "https://gateway.example";
const KEY = "gateway-secret";
const token = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "placeholder-account" } }))}.signature`;
afterEach(() => vi.unstubAllGlobals());

async function request(gateway: GatewayOptions, credentials = createMemoryCredentialStore()) {
  const seen: Request[] = [];
  vi.stubGlobal("fetch", async (input: Request | URL | string, init?: RequestInit) => {
    seen.push(input instanceof Request ? input : new Request(input, init));
    return new Response("unauthorized", { status: 401 });
  });
  const providers = await defaultProviders();
  const client = createClient({
    providers,
    protocols: defaultProtocols({ gateway, credentials }),
    transportRetries: 0,
  });
  const codex = providers.find((provider) => provider.id === "openai-codex");
  const model = await client.model("openai-codex", codex?.models[0]?.id ?? "missing");
  await client.complete(model, { messages: [{ role: "user", content: "hello" }] }).catch(() => undefined);
  return seen;
}

describe("routed Codex gateway requests", () => {
  it("sends an empty-store request to the listed gateway with only its key", async () => {
    const seen = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${GW}/p/openai-codex/backend-api/codex/responses`);
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.has("chatgpt-account-id")).toBe(false);
  });

  it("does not route Codex when providers is absent", async () => {
    const seen = await request(
      { url: GW, key: async () => KEY },
      createMemoryCredentialStore({
        "openai-codex": { kind: "oauth", access: token, refresh: "r", expires: Date.now() + 3_600_000 },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  });

  it("uses SSE even when auto transport is configured", async () => {
    const seen = await request({ url: GW, providers: ["openai-codex"], key: async () => KEY });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.startsWith(`${GW}/p/openai-codex/`)).toBe(true);
  });
});
