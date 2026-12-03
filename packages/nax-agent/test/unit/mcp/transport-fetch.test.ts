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

describe("http transport fetch, a session's requests", () => {
  test("a request, its response stream and the session DELETE all use the injected fetch", async () => {
    let globalCalls = 0;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        globalCalls++;
        return new Response(null, { status: 500 });
      },
      { preconnect: realFetch.preconnect },
    );
    const seen: string[] = [];
    const injected: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        seen.push(method);
        if (method === "POST") {
          // A JSON-RPC answer that opens a session, as a server's initialize reply does.
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-1" },
          });
        }
        return new Response(null, { status: method === "DELETE" ? 200 : 405 });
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
    await handle.transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    await handle.terminate?.();
    await handle.transport.close();
    expect(seen).toContain("POST");
    expect(seen).toContain("DELETE");
    expect(globalCalls).toBe(0);
  });
});
