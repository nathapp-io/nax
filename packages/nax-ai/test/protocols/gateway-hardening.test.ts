import { describe, expect, test } from "vitest";
import { gatewayFetch, isGatewayRouted } from "../../src/protocols/gateway.ts";

const GW = { url: "http://127.0.0.1:8060", key: async () => "gw" };

async function send(provider: string, headers: Record<string, string>, key = "gw") {
  const seen: { url: string; headers: Headers }[] = [];
  const base = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response("ok");
  }) as typeof fetch;
  await gatewayFetch(GW, provider, key, base)("https://api.example.com/v1/x?q=1", { headers });
  return seen[0];
}

describe("gatewayFetch credential filter", () => {
  test("drops an unrelated credential that merely contains the key", async () => {
    const seen = await send("p", { authorization: "Bearer gw-other-secret", "x-api-key": "xgwx" });
    expect(seen?.headers.get("authorization")).toBeNull();
    expect(seen?.headers.get("x-api-key")).toBeNull();
  });
  test("drops a combined value", async () => {
    const seen = await send("p", { authorization: "Bearer gw, Bearer other" });
    expect(seen?.headers.get("authorization")).toBeNull();
  });
  test("keeps the exact key forms", async () => {
    const seen = await send("p", { authorization: "Bearer gw", "x-api-key": "gw" });
    expect(seen?.headers.get("authorization")).toBe("Bearer gw");
    expect(seen?.headers.get("x-api-key")).toBe("gw");
  });
});

describe("gateway provider segment", () => {
  test("dot segments are refused before fetch", async () => {
    await expect(send("..", {})).rejects.toThrow();
    await expect(send(".", {})).rejects.toThrow();
  });
  test.each(["a/b", "a?b", "a#b", "a%2Fb"])("%s stays one encoded segment", async (id) => {
    const seen = await send(id, {});
    expect(seen?.url.startsWith(`http://127.0.0.1:8060/p/${encodeURIComponent(id)}/v1/x?q=1`)).toBe(true);
  });
});

describe("isGatewayRouted protocol", () => {
  test("openai-codex-responses is not routed for another provider", () => {
    expect(isGatewayRouted({}, "other", "openai-codex-responses")).toBe(false);
    expect(isGatewayRouted({}, "other", "openai-completions")).toBe(true);
  });
});
