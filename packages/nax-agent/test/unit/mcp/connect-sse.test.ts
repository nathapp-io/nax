import { afterEach, describe, expect, test } from "bun:test";
import { connectMcp } from "#src/mcp/connect";
import { McpConnectError } from "#src/mcp/errors";
import { _mcpTransportDeps } from "#src/mcp/transport";
import { waitForCondition } from "#test/helpers/index";
import { type SseFixture, sseServer, type TransportProbe, transportProbe } from "#test/helpers/mcp-servers";

const OPTS = { signal: new AbortController().signal, timeoutMs: 5000, clientInfo: { name: "t", version: "0" } };
const CALL = { signal: new AbortController().signal, timeoutMs: 5000, maxBytes: 10_000 };

const realFetch = globalThis.fetch;
const realTransportCreate = _mcpTransportDeps.create;
let fixtures: SseFixture[] = [];

afterEach(async () => {
  globalThis.fetch = realFetch;
  _mcpTransportDeps.create = realTransportCreate;
  for (const fixture of fixtures) await fixture.close();
  fixtures = [];
});

/** Routes the connection's transport through a probe whose `closeUnasked` fires its `onclose`. */
function armTransport(): TransportProbe {
  const probe = transportProbe();
  _mcpTransportDeps.create = probe.create;
  return probe;
}

async function fixture(opts: Parameters<typeof sseServer>[0] = {}): Promise<SseFixture> {
  const created = await sseServer(opts);
  fixtures.push(created);
  return created;
}

describe("connectMcp over SSE", () => {
  test("connects, reports kind sse and discovers the server's tools", async () => {
    const server = await fixture();
    const connection = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS);
    expect(connection.kind).toBe("sse");
    expect(connection.pid).toBeNull();
    expect(connection.tools.map((t) => t.name)).toEqual(["echo"]);
    await connection.close();
  });

  test("a tool call returns the server's text for the arguments it was given", async () => {
    const server = await fixture();
    const connection = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS);
    const result = await connection.call("echo", { a: 1 }, CALL);
    expect(result.text).toBe('{"a":1}');
    expect(result.isError).toBe(false);
    await connection.close();
  });

  test("the configured headers go on the stream GET and on every POST", async () => {
    const server = await fixture();
    const connection = await connectMcp(
      { kind: "sse", url: server.url, headers: { Authorization: "Bearer tok-123456789" } },
      OPTS,
    );
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    await connection.close();
    const methods = server.requests.map((r) => r.method);
    // The stream GET, then one POST per outbound message: the handshake alone is POSTed.
    expect(methods).toContain("GET");
    expect(methods.filter((m) => m === "POST").length).toBeGreaterThanOrEqual(2);
    for (const request of server.requests) {
      expect(request.headers.authorization).toBe("Bearer tok-123456789");
    }
  });

  test("every request goes through the configured fetch, never a replaced global one", async () => {
    const server = await fixture();
    let globalCalls = 0;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        globalCalls++;
        return new Response(null, { status: 500 });
      },
      { preconnect: realFetch.preconnect },
    );
    const seen: { method: string; url: string }[] = [];
    const guarded: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        seen.push({ method, url });
        return await realFetch(input, init);
      },
      { preconnect: realFetch.preconnect },
    );
    const connection = await connectMcp(
      { kind: "sse", url: server.url, headers: { Authorization: "Bearer tok-123456789" }, fetch: guarded },
      OPTS,
    );
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    await connection.close();
    // One guarded call per request the server received — nothing reached it another way.
    expect(seen.length).toBe(server.requests.length);
    expect(seen.map((s) => s.method)).toContain("GET");
    expect(seen.map((s) => s.method)).toContain("POST");
    for (const s of seen) expect(s.url.startsWith(server.url.replace(/\/sse$/, ""))).toBe(true);
    expect(globalCalls).toBe(0);
  });

  test("a stream GET answered with 404 fails connect with McpConnectError", async () => {
    const server = await fixture({ streamStatus: 404 });
    const error = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.message.startsWith("MCP connect failed:")).toBe(true);
    // The stream was opened (and refused) — not some other request to the same URL.
    expect(server.requests.map((r) => r.method)).toEqual(["GET"]);
  });

  test("a foreign-origin endpoint event fails connect naming the origin mismatch", async () => {
    const server = await fixture({ endpoint: "http://other.test/messages" });
    const error = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.message.startsWith("MCP connect failed:")).toBe(true);
    expect(error.message).toContain("Endpoint origin does not match");
  });

  test("a cross-origin redirect is not followed: connect fails and the other origin sees nothing", async () => {
    const other = await fixture();
    const server = await fixture({ redirectTo: other.url });
    const error = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.message.startsWith("MCP connect failed:")).toBe(true);
    expect(other.requests).toEqual([]);
    // The redirecting fixture was asked for the stream, and answered the 302 it was told to.
    expect(server.requests.map((r) => r.method)).toEqual(["GET"]);
  });

  test("close() cancels the stream and sends no DELETE: an SSE connection has no session to end", async () => {
    const server = await fixture();
    const connection = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS);
    expect(server.openStreams()).toBe(1);
    await connection.close();
    await waitForCondition(() => server.openStreams() === 0, 5000);
    expect(server.requests.map((r) => r.method)).not.toContain("DELETE");
  });

  test("a transport that closes unasked reports one close, naming the connection", async () => {
    const server = await fixture();
    const probe = armTransport();
    const connection = await connectMcp({ kind: "sse", url: server.url, headers: {} }, OPTS);
    const reasons: string[] = [];
    connection.onClose((reason) => reasons.push(reason));
    probe.closeUnasked();
    // The transport reports its close once; the connection must not report it a second time.
    probe.closeUnasked();
    expect(reasons).toEqual(["the server connection closed"]);
    // Really closed: an open one would reconnect later, during another test.
    await waitForCondition(() => server.openStreams() === 0, 1000);
    await connection.close();
  });
});
