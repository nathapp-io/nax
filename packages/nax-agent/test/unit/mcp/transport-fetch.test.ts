import { afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { _mcpTransportDeps, STDERR_TAIL_BYTES } from "#src/mcp/transport";
import { waitForCondition } from "#test/helpers/index";

const SERVER = fileURLToPath(new URL("../../fixtures/mcp/stdio-server.mjs", import.meta.url));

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
    // The handshake: the only response whose `mcp-session-id` the SDK records,
    // and therefore the only way a later terminateSession() has a session to end.
    await handle.transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    await handle.terminate?.();
    await handle.transport.close();
    expect(seen).toContain("POST");
    expect(seen).toContain("DELETE");
    expect(globalCalls).toBe(0);
  });
});

describe("stdio transport handle", () => {
  test("reports the child pid and keeps at most STDERR_TAIL_BYTES of its stderr", async () => {
    const written = `head-${"x".repeat(2048)}-tail`;
    const handle = _mcpTransportDeps.create({
      kind: "stdio",
      command: process.execPath,
      args: [SERVER, "--stderr", written],
      env: {},
      cwd: process.cwd(),
    });
    try {
      await handle.transport.start();
      const pid = handle.pid();
      expect(typeof pid).toBe("number");
      expect(pid).toBeGreaterThan(0);
      await waitForCondition(() => handle.stderrTail() !== "", 10_000);
      const tail = handle.stderrTail();
      expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(STDERR_TAIL_BYTES);
      // The bounded tail is the end of what the child wrote, not a reslice of nothing.
      expect(written.endsWith(tail)).toBe(true);
    } finally {
      await handle.transport.close().catch(() => undefined);
    }
  }, 20_000);
});
