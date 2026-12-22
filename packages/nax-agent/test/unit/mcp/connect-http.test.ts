import { afterEach, describe, expect, test } from "bun:test";
import { ProtocolError, SdkHttpError } from "@modelcontextprotocol/client";
import { connectMcp } from "#src/mcp/connect";
import { McpCallError, McpConnectError } from "#src/mcp/errors";
import { _mcpTransportDeps } from "#src/mcp/transport";
import { type HttpFixture, httpServer, type TransportProbe, transportProbe } from "#test/helpers/mcp-servers";

const OPTS = { signal: new AbortController().signal, timeoutMs: 5000, clientInfo: { name: "t", version: "0" } };
const CALL = { signal: new AbortController().signal, timeoutMs: 5000, maxBytes: 10_000 };

let fixture: HttpFixture | undefined;
const realTransportCreate = _mcpTransportDeps.create;
afterEach(async () => {
  _mcpTransportDeps.create = realTransportCreate;
  await fixture?.close();
  fixture = undefined;
});

/** Routes the connection's transport through a probe whose `closeUnasked` fires its `onclose`. */
function armTransport(): TransportProbe {
  const probe = transportProbe();
  _mcpTransportDeps.create = probe.create;
  return probe;
}

describe("connectMcp over streamable HTTP", () => {
  test("sends the configured headers on every request and calls a tool", async () => {
    fixture = await httpServer();
    const connection = await connectMcp(
      { kind: "http", url: fixture.url, headers: { Authorization: "Bearer tok-123456789", "X-Team": "a" } },
      OPTS,
    );
    expect(connection.kind).toBe("http");
    expect(connection.tools.map((t) => t.name)).toEqual(["echo"]);
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    expect(fixture.headers.length).toBeGreaterThanOrEqual(2);
    for (const h of fixture.headers) {
      expect(h.authorization).toBe("Bearer tok-123456789");
      expect(h["x-team"]).toBe("a");
    }
    await connection.close();
  });

  test("close() terminates the MCP session (DELETE)", async () => {
    fixture = await httpServer();
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    await connection.close();
    expect(fixture.deletes()).toBe(1);
  });

  test("every request, the session DELETE included, goes through the configured fetch", async () => {
    fixture = await httpServer();
    const seen: { method: string; authorization: string | null }[] = [];
    const guarded: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        seen.push({ method, authorization: new Headers(init?.headers).get("authorization") });
        return await fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const connection = await connectMcp(
      {
        kind: "http",
        url: fixture.url,
        headers: { Authorization: "Bearer tok-123456789", "X-Team": "a" },
        fetch: guarded,
      },
      OPTS,
    );
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    await connection.close();
    // One guarded call per request the server actually received — nothing reached it another way.
    expect(seen.length).toBe(fixture.headers.length);
    expect(seen.map((s) => s.method)).toContain("DELETE");
    expect(fixture.deletes()).toBe(1);
    for (const s of seen) expect(s.authorization).toBe("Bearer tok-123456789");
  });

  test("a server that is down fails connect with McpConnectError within the timeout", async () => {
    const started = Date.now();
    const error = await connectMcp(
      { kind: "http", url: "http://127.0.0.1:9/mcp", headers: {} },
      { ...OPTS, timeoutMs: 1000 },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpConnectError);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a session the server forgot rejects with an McpCallError carrying status 404", async () => {
    fixture = await httpServer();
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    fixture.invalidateSessions();
    const error = await connection.call("echo", { a: 1 }, CALL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpCallError);
    if (!(error instanceof McpCallError)) return;
    expect(error.context?.status).toBe(404);
    await connection.close();
  });

  test("a session the server forgot keeps the SDK's HTTP error as the rejection's cause", async () => {
    fixture = await httpServer();
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    fixture.invalidateSessions();
    const error = await connection.call("echo", { a: 1 }, CALL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpCallError);
    if (!(error instanceof McpCallError)) return;
    expect(error.context?.cause).toBeInstanceOf(SdkHttpError);
    await connection.close();
  });

  test("a JSON-RPC error answer carries no HTTP status in the rejection", async () => {
    fixture = await httpServer({ failCalls: { code: -32000, message: "the tool refused" } });
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    const error = await connection.call("echo", {}, CALL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpCallError);
    if (!(error instanceof McpCallError)) return;
    // The rejection keeps the protocol error it came from...
    expect(error.context?.cause).toBeInstanceOf(ProtocolError);
    // ...and no HTTP status: nothing in this answer was about a session.
    expect(Object.hasOwn(error.context ?? {}, "status")).toBe(false);
    expect(error.message).toContain("the tool refused");
    await connection.close();
  });

  test("a transport that closes unasked reports one close, naming the connection", async () => {
    fixture = await httpServer();
    const probe = armTransport();
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    const reasons: string[] = [];
    connection.onClose((reason) => reasons.push(reason));
    probe.closeUnasked();
    // The transport reports its close once; the connection must not report it a second time.
    probe.closeUnasked();
    expect(reasons).toEqual(["the server connection closed"]);
    await connection.close();
  });

  test("a connection whose close() was called reports nothing when the transport closes", async () => {
    fixture = await httpServer();
    const probe = armTransport();
    const connection = await connectMcp({ kind: "http", url: fixture.url, headers: {} }, OPTS);
    const reasons: string[] = [];
    connection.onClose((reason) => reasons.push(reason));
    await connection.close();
    probe.closeUnasked();
    expect(reasons).toEqual([]);
  });
});
