import { afterEach, describe, expect, test } from "bun:test";
import { _mcpTransportDeps } from "#src/mcp/transport";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("http transport fetch", () => {
  test("a request goes through the injected fetch, never the global one", async () => {
    let globalCalls = 0;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        globalCalls++;
        return new Response(null, { status: 500 });
      },
      { preconnect: realFetch.preconnect },
    );
    const urls: string[] = [];
    const injected: typeof fetch = Object.assign(
      async (input: string | URL | Request): Promise<Response> => {
        urls.push(String(input instanceof Request ? input.url : input));
        return new Response(null, { status: 202 });
      },
      { preconnect: realFetch.preconnect },
    );
    const handle = _mcpTransportDeps.create({
      kind: "http",
      url: "https://mcp.example.test/mcp",
      headers: {},
      fetch: injected,
    });
    await handle.transport.start();
    await handle.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // The POST, and the event-stream GET the SDK opens after a 202: both through the injected fetch.
    expect(urls.length).toBeGreaterThanOrEqual(1);
    expect(new Set(urls)).toEqual(new Set(["https://mcp.example.test/mcp"]));
    expect(globalCalls).toBe(0);
    await handle.transport.close();
  });
});
