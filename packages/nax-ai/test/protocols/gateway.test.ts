import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createClassifier, type PiClassify } from "../../src/classify/pi-classifier.ts";
import type { ClassifyRequest } from "../../src/classify/types.ts";
import { createMemoryCredentialStore } from "../../src/credentials/memory-store.ts";
import { gatewayRequestUrl, isGatewayRouted } from "../../src/index.ts";

const GW = "http://127.0.0.1:8060";
const request: ClassifyRequest = {
  state: { command: "ls" },
  questions: { q: { type: "bool", instructions: "Safe?", criteria: { true: "y", false: "n" } } },
};
const MODEL = await createClassifier().model("openrouter", "typesafe/jev-1.14");
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function fetchDouble() {
  const calls: { url: string; headers: Headers }[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    calls.push({
      url: req ? req.url : String(input),
      headers: new Headers(init?.headers ?? req?.headers),
    });
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  return calls;
}

describe("gatewayRequestUrl", () => {
  test("AC-1", () => {
    expect(gatewayRequestUrl("https://opencode.ai/inference/go/openai/v1/chat/completions", GW, "opencode-go")).toBe(
      "http://127.0.0.1:8060/p/opencode-go/inference/go/openai/v1/chat/completions",
    );
  });
  test("AC-2 trailing slash", () => {
    expect(gatewayRequestUrl("https://a.com/x", `${GW}/`, "p")).toBe("http://127.0.0.1:8060/p/p/x");
  });
  test("AC-3 query", () => {
    expect(gatewayRequestUrl("https://a.com/x?a=1&b=2", GW, "p")).toContain("/x?a=1&b=2");
  });
  test("AC-4 path prefix", () => {
    expect(
      gatewayRequestUrl("https://a.com/x", "https://gateway.example.net/llm", "p").startsWith(
        "https://gateway.example.net/llm/p/",
      ),
    ).toBe(true);
  });
});

describe("isGatewayRouted", () => {
  test("AC-5..10", () => {
    expect(isGatewayRouted({}, "anthropic")).toBe(true);
    expect(isGatewayRouted({ providers: ["opencode-go"] }, "anthropic")).toBe(false);
    expect(isGatewayRouted({ providers: ["anthropic"] }, "anthropic")).toBe(true);
    expect(isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex")).toBe(true);
    expect(isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex", "openai-codex-responses")).toBe(true);
    expect(isGatewayRouted({}, "openai-codex")).toBe(true);
    expect(isGatewayRouted({}, "openai-codex", "openai-codex-responses")).toBe(true);
    expect(isGatewayRouted({ providers: ["anthropic"] }, "openai-codex", "openai-codex-responses")).toBe(false);
    expect(isGatewayRouted({}, "openai-codex", "openai-completions")).toBe(false);
    expect(isGatewayRouted({ providers: ["openai-codex"] }, "openai-codex", "openai-completions")).toBe(false);
    expect(isGatewayRouted({ providers: ["other"] }, "other", "openai-codex-responses")).toBe(false);
    expect(isGatewayRouted(undefined, "anthropic")).toBe(false);
    expect(isGatewayRouted({}, "gateway")).toBe(false);
  });
});

describe("routed classify", () => {
  test("AC-11..13 url, key, no credential read", async () => {
    const calls = fetchDouble();
    const store = createMemoryCredentialStore();
    const read = vi.spyOn(store, "read");
    await createClassifier({ credentials: store, gateway: { url: GW, key: async () => "gwkey" } }).classify(
      MODEL,
      request,
    );
    expect(calls.length).toBeGreaterThan(0);
    const url = calls[0]?.url ?? "";
    expect(url.startsWith(`${GW}/p/openrouter/`)).toBe(true);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer gwkey");
    expect(read.mock.calls.filter((c) => c[0] === "openrouter")).toEqual([]);
  });

  test.each([
    ["undefined", async () => undefined],
    ["empty", async () => ""],
    [
      "throwing",
      async (): Promise<string> => {
        throw new Error("boom");
      },
    ],
  ])("AC-14..18 %s key", async (_n, key) => {
    const calls = fetchDouble();
    const r = await createClassifier({ gateway: { url: GW, key } }).classify(MODEL, request);
    expect(r.status).toBe("error");
    if (r.status === "error" && _n !== "throwing") expect(r.message).toContain("gateway key");
    expect(calls).toEqual([]);
  });

  test("AC-19 unlisted provider goes direct", async () => {
    const calls = fetchDouble();
    await createClassifier({
      credentials: createMemoryCredentialStore({ openrouter: { kind: "api-key", key: "sk-x" } }),
      gateway: { url: GW, providers: ["anthropic"], key: async () => "gwkey" },
    }).classify(MODEL, request);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.url.startsWith(GW)).toBe(false);
    expect(calls[0]?.url).toContain("openrouter");
  });

  test("AC-22 reserved id", async () => {
    const r = await createClassifier({ gateway: { url: GW, key: async () => "k" } }).classify(
      { ...MODEL, provider: "gateway" },
      request,
    );
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.message).toContain("reserved");
  });

  test("AC-20/21 redirect not followed", async () => {
    let secondHits = 0;
    const servers: Server[] = [];
    const listen = (s: Server) =>
      new Promise<number>((res) => {
        servers.push(s);
        s.listen(0, "127.0.0.1", () => res((s.address() as { port: number }).port));
      });
    const second = await listen(
      createServer((_q, r) => {
        secondHits++;
        r.end("{}");
      }),
    );
    const first = await listen(
      createServer((_q, r) => {
        r.writeHead(302, { location: `http://127.0.0.1:${second}/x` });
        r.end();
      }),
    );
    try {
      const r = await createClassifier({
        gateway: { url: `http://127.0.0.1:${first}`, key: async () => "gwkey" },
      }).classify(MODEL, request);
      expect(secondHits).toBe(0);
      expect(r.status).toBe("error");
    } finally {
      for (const s of servers) s.close();
    }
  });
});

test("AC-23 root exports", () => {
  expect(typeof isGatewayRouted).toBe("function");
});
void ({} as PiClassify);
