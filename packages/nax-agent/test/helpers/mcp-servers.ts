/**
 * MCP fixture servers for the shared layer's tests. The in-memory server uses
 * the SDK's low-level Server so tests control raw tool schemas and pages.
 */

import { randomUUID } from "node:crypto";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import {
  type CallToolResult,
  type GetPromptResult,
  InMemoryTransport,
  type JSONRPCMessage,
  type ListToolsResult,
  ProtocolError,
  type ReadResourceResult,
  Server,
  type Transport,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type { McpTransportConfig } from "#src/mcp/types";

export interface FixtureCtx {
  readonly signal: AbortSignal;
  /** Sends notifications/progress for this call; a no-op when the client sent no progressToken. */
  progress(n: number): Promise<void>;
}

export interface FixtureTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  /** Listed verbatim as the tool's `outputSchema`; the key is absent when unset. */
  readonly outputSchema?: Record<string, unknown>;
  /** Returned by the default handler as the result's `structuredContent`; absent when unset. */
  readonly structuredContent?: unknown;
  /** Listed verbatim as the tool's `execution` block (e.g. `{ taskSupport: "required" }`); absent when unset. */
  readonly execution?: Record<string, unknown>;
  /** Listed verbatim as the tool's `annotations`; the key is absent when unset. Loosely typed so a test can send a malformed hint. */
  readonly annotations?: Record<string, unknown>;
  readonly run?: (args: Record<string, unknown>, ctx: FixtureCtx) => Promise<CallToolResult>;
}

/** A `tools/list` that answers a JSON-RPC error instead of a page. */
export interface FixtureListError {
  readonly code: number;
  readonly message: string;
}

/** A `tools/call` that answers a JSON-RPC error instead of a result: no HTTP failure anywhere. */
export interface FixtureCallError {
  readonly code: number;
  readonly message: string;
}

/**
 * The page as the SDK types it. The implementation signature is deliberately
 * the loose one: a fixture has to be able to list a tool the SDK's own types
 * forbid — an `annotations.readOnlyHint` of `"yes"`, an `outputSchema` the
 * JSON-Schema validator cannot compile — because surviving exactly that is what
 * the lenient client listing exists for. Only the caller-facing signature is the
 * SDK's.
 */
function wireTools(page: readonly Record<string, unknown>[]): ListToolsResult["tools"];
function wireTools(page: readonly Record<string, unknown>[]): unknown {
  return page;
}

export interface InMemoryFixture {
  /** The client side, for _mcpTransportDeps.create. */
  readonly clientTransport: InMemoryTransport;
  readonly calls: { name: string; args: Record<string, unknown> }[];
  /** One entry per prompt request the server received, in arrival order. */
  readonly promptCalls: PromptCall[];
  readonly server: Server;
}

/** One prompt request the fixture server received. `name`/`args` are set for `prompts/get` only. */
export interface PromptCall {
  readonly method: "prompts/list" | "prompts/get";
  readonly name?: string;
  readonly args?: Record<string, string>;
}

export interface FixtureResource {
  readonly uri: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly description?: string;
}

export interface FixtureResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly description?: string;
}

/**
 * The fixture's resource side. `templates` omitted leaves the server with no
 * `resources/templates/list` handler, so it answers the JSON-RPC method-not-found
 * error a server without that verb sends. `read` may reject with a `ProtocolError`
 * to send a JSON-RPC error, or never settle to exercise a client timeout.
 */
export interface FixtureResources {
  readonly list: readonly FixtureResource[];
  readonly templates?: readonly FixtureResourceTemplate[];
  readonly read: (uri: string) => ReadResourceResult | Promise<ReadResourceResult>;
}

export interface FixturePrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly {
    readonly name: string;
    readonly description?: string;
    readonly required?: boolean;
  }[];
}

/** The fixture's prompt side: what `prompts/list` lists and what `prompts/get` answers. */
export interface FixturePrompts {
  readonly list: readonly FixturePrompt[];
  /** Answers prompts/get; a throw becomes a JSON-RPC error answer. */
  readonly get: (name: string, args: Record<string, string>) => GetPromptResult | Promise<GetPromptResult>;
  /** When set, prompts/list answers this error instead of the list. */
  readonly listError?: string;
  /** When set, prompts/list answers carry this ttlMs. */
  readonly listTtlMs?: number;
}

/** `pageSize` splits tools/list into pages to exercise nextCursor; `instructions` is the server's `initialize` hint (#2517). */
export async function inMemoryServer(
  tools: readonly FixtureTool[],
  pageSize = 1000,
  instructions?: string,
  listError?: FixtureListError,
  resources?: FixtureResources,
  prompts?: FixturePrompts,
): Promise<InMemoryFixture> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server(
    { name: "fixture", version: "1.0.0" },
    {
      capabilities: {
        tools: {},
        ...(resources !== undefined ? { resources: {} } : {}),
        ...(prompts !== undefined ? { prompts: {} } : {}),
      },
      ...(instructions !== undefined ? { instructions } : {}),
    },
  );
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const promptCalls: PromptCall[] = [];
  server.setRequestHandler("tools/list", async (request) => {
    if (listError !== undefined) throw new ProtocolError(listError.code, listError.message);
    const start = Number(request.params?.cursor ?? "0");
    const page = tools.slice(start, start + pageSize).map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
      ...(t.execution !== undefined ? { execution: t.execution } : {}),
      ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    }));
    const next = start + pageSize < tools.length ? String(start + pageSize) : undefined;
    return { tools: wireTools(page), ...(next !== undefined ? { nextCursor: next } : {}) };
  });
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const args = request.params.arguments ?? {};
    calls.push({ name: request.params.name, args });
    const token = request.params._meta?.progressToken;
    const fixture: FixtureCtx = {
      signal: ctx.mcpReq.signal,
      progress: async (n) => {
        if (token === undefined) return;
        await ctx.mcpReq.notify({
          method: "notifications/progress",
          params: { progressToken: token, progress: n },
        });
      },
    };
    const tool = tools.find((t) => t.name === request.params.name);
    if (tool?.run === undefined) {
      return {
        content: [{ type: "text", text: `ran ${request.params.name}` }],
        ...(tool?.structuredContent !== undefined ? { structuredContent: tool.structuredContent } : {}),
      };
    }
    return tool.run(args, fixture);
  });
  if (resources !== undefined) setResourceHandlers(server, resources);
  if (prompts !== undefined) setPromptHandlers(server, prompts, promptCalls);
  await server.connect(serverTransport);
  return { clientTransport, calls, promptCalls, server };
}

/**
 * The prompt verbs a prompts-capable fixture answers. `prompts/get` records the name and the
 * arguments the server received, which is how a test proves the request left the client at
 * all; `prompts/list` records only the method, since it takes no parameters here.
 */
function setPromptHandlers(server: Server, prompts: FixturePrompts, calls: PromptCall[]): void {
  server.setRequestHandler("prompts/list", async () => {
    calls.push({ method: "prompts/list" });
    if (prompts.listError !== undefined) throw new ProtocolError(-32000, prompts.listError);
    return {
      prompts: prompts.list.map((entry) => ({
        name: entry.name,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        ...(entry.arguments !== undefined ? { arguments: [...entry.arguments] } : {}),
      })),
      ...(prompts.listTtlMs !== undefined ? { ttlMs: prompts.listTtlMs } : {}),
    };
  });
  server.setRequestHandler("prompts/get", async (request) => {
    const args = request.params.arguments ?? {};
    calls.push({ method: "prompts/get", name: request.params.name, args });
    return prompts.get(request.params.name, args);
  });
}

/**
 * The resource verbs a resources-capable fixture answers. `resources/templates/list`
 * is registered only when the fixture has templates, so an absent `templates` leaves
 * the server answering the method-not-found error a resources-only server sends.
 */
function setResourceHandlers(server: Server, resources: FixtureResources): void {
  server.setRequestHandler("resources/list", async () => ({
    resources: resources.list.map((entry) => ({
      uri: entry.uri,
      name: entry.name,
      ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    })),
  }));
  const templates = resources.templates;
  if (templates !== undefined) {
    server.setRequestHandler("resources/templates/list", async () => ({
      resourceTemplates: templates.map((entry) => ({
        uriTemplate: entry.uriTemplate,
        name: entry.name,
        ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
        ...(entry.description !== undefined ? { description: entry.description } : {}),
      })),
    }));
  }
  server.setRequestHandler("resources/read", async (request) => resources.read(request.params.uri));
}

export interface HttpFixture {
  readonly url: string;
  /** Request headers, one entry per HTTP request received. */
  readonly headers: Record<string, string>[];
  readonly deletes: () => number;
  /**
   * Forget every session this server issued, as a restarted server does: a request still carrying
   * an old `mcp-session-id` is then answered HTTP 404, the streamable-HTTP answer for a session the
   * server no longer knows, while a fresh initialize (no session id) still opens a new one.
   */
  invalidateSessions(): void;
  close(): Promise<void>;
}

/**
 * The 401 a protected fixture answers when the request's `Authorization` is not the token it
 * requires, in the shape the MCP authorization spec sends it: a bare `Bearer` challenge pointing at
 * the protected-resource metadata document, whose path is fixed by RFC 9728 §3.1. A fixture with no
 * `requireBearer` never produces one.
 */
function bearerRefusal(request: Request, requireBearer: string | undefined): Response | undefined {
  if (requireBearer === undefined) return undefined;
  if (request.headers.get("authorization") === `Bearer ${requireBearer}`) return undefined;
  const origin = new URL(request.url).origin;
  return new Response(null, {
    status: 401,
    headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
  });
}

/**
 * A stateful streamable-HTTP MCP server with one `echo` tool. `requireBearer` makes it protected:
 * every request must carry `Authorization: Bearer <value>` or it answers 401 with an OAuth challenge.
 * `failCalls` makes every `tools/call` answer that JSON-RPC error instead of a result.
 */
export async function httpServer(
  opts: { requireBearer?: string; failCalls?: FixtureCallError } = {},
): Promise<HttpFixture> {
  const headers: Record<string, string>[] = [];
  let deletes = 0;
  const transports = new Map<string, WebStandardStreamableHTTPServerTransport>();
  /** Every transport this fixture built, kept so `close()` shuts them down after a restart. */
  const built: WebStandardStreamableHTTPServerTransport[] = [];
  const serve = async (request: Request): Promise<Response> => {
    headers.push(Object.fromEntries(request.headers));
    const refused = bearerRefusal(request, opts.requireBearer);
    if (refused !== undefined) return refused;
    if (request.method === "DELETE") deletes += 1;
    const id = request.headers.get("mcp-session-id");
    // A session id this server no longer knows is answered 404, as the streamable-HTTP spec says.
    // Opening a fresh transport for it would answer the request from a session nobody initialized.
    if (id !== null && !transports.has(id)) return new Response(null, { status: 404 });
    let transport = id !== null ? transports.get(id) : undefined;
    if (transport === undefined) {
      transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          if (transport !== undefined) transports.set(sid, transport);
        },
      });
      const server = new Server({ name: "http-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/list", async () => ({
        tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} } }],
      }));
      server.setRequestHandler("tools/call", async (request) => {
        if (opts.failCalls !== undefined) throw new ProtocolError(opts.failCalls.code, opts.failCalls.message);
        return { content: [{ type: "text", text: JSON.stringify(request.params.arguments ?? {}) }] };
      });
      await server.connect(transport);
      built.push(transport);
    }
    return transport.handleRequest(request);
  };
  // idleTimeout 0: the SSE streams this fixture keeps open are longer-lived than Bun's default.
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: serve });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    headers,
    deletes: () => deletes,
    invalidateSessions() {
      // The transports stay in `built` for close(): a restart forgets the sessions, it does not
      // unbuild the server objects this fixture still has to shut down.
      transports.clear();
    },
    async close() {
      for (const t of built) await t.close().catch(() => undefined);
      await http.stop(true); // drop the connections the SSE streams still hold
    },
  };
}

export interface SseRequest {
  readonly method: string;
  readonly path: string;
  /** Lowercased request headers, as the client sent them. */
  readonly headers: Record<string, string>;
}

export interface SseFixture {
  /** The stream URL, e.g. `http://127.0.0.1:<port>/sse`. */
  readonly url: string;
  /** One entry per HTTP request received, in order. */
  readonly requests: SseRequest[];
  /** Streams the client has not cancelled yet. */
  openStreams(): number;
  close(): Promise<void>;
}

/** One open event stream: the transport that writes to it and the server answering on it. */
interface SseStream {
  readonly transport: Transport;
  readonly end: () => void;
}

/**
 * A 2024-11-05 HTTP+SSE MCP server with one `echo` tool (the same one `httpServer()` serves).
 * The v2 SDK ships no SSE *server* transport, so this hand-builds the shape the deprecated client
 * transport expects: a GET answers an event stream whose first event is `endpoint`, every POST to
 * that endpoint carries one JSON-RPC message in and gets 202 back, and replies are written to the
 * stream as `message` events.
 *
 * `endpoint` overrides the `endpoint` event data (a foreign origin, say), `streamStatus` answers the
 * GET with a bare status and no stream, `redirectTo` answers it with a 302 to another origin, and
 * `requireBearer` protects both the stream GET and every POST the way `httpServer()` does.
 */
export async function sseServer(
  opts: { endpoint?: string; streamStatus?: number; redirectTo?: string; requireBearer?: string } = {},
): Promise<SseFixture> {
  const requests: SseRequest[] = [];
  const streams = new Map<string, SseStream>();
  const encoder = new TextEncoder();

  const serveStream = (request: Request): Response => {
    const sessionId = randomUUID();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      streams.delete(sessionId);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      // Bun cancels the body when the client drops the connection, and aborts `request.signal`
      // with it: either listener marks the stream closed, and the count only drops once.
      cancel() {
        end();
      },
    });
    request.signal.addEventListener("abort", end);
    const write = (chunk: string): void => {
      if (ended) return;
      try {
        controller?.enqueue(encoder.encode(chunk));
      } catch {
        // The body was cancelled under us: the stream is gone, so record it as closed rather than throw.
        end();
      }
    };
    const transport: Transport = {
      sessionId,
      async start() {},
      async send(message) {
        write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      },
      async close() {
        end();
      },
    };
    const server = new Server({ name: "sse-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({
      tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} } }],
    }));
    server.setRequestHandler("tools/call", async (request) => ({
      content: [{ type: "text", text: JSON.stringify(request.params.arguments ?? {}) }],
    }));
    streams.set(sessionId, { transport, end });
    // The endpoint event first, so the client can POST before the server has finished connecting.
    write(`event: endpoint\ndata: ${opts.endpoint ?? `/messages?sessionId=${sessionId}`}\n\n`);
    void server.connect(transport);
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" },
    });
  };

  const serve = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    requests.push({
      method: request.method,
      path: url.pathname + url.search,
      headers: Object.fromEntries(request.headers),
    });
    const refused = bearerRefusal(request, opts.requireBearer);
    if (refused !== undefined) return refused;
    if (request.method === "GET" && url.pathname === "/sse") {
      if (opts.redirectTo !== undefined) {
        return new Response(null, { status: 302, headers: { location: opts.redirectTo } });
      }
      if (opts.streamStatus !== undefined) return new Response(null, { status: opts.streamStatus });
      return serveStream(request);
    }
    if (request.method === "POST" && url.pathname === "/messages") {
      const transport = streams.get(url.searchParams.get("sessionId") ?? "")?.transport;
      let body: JSONRPCMessage;
      try {
        body = JSONRPCMessageSchema.parse(await request.json());
      } catch {
        // A malformed body is the client's bug: answer 400, as the SDK's own SSE server transport does.
        return new Response(null, { status: 400 });
      }
      transport?.onmessage?.(body);
      return new Response(null, { status: 202 });
    }
    return new Response(null, { status: 404 });
  };

  // idleTimeout 0: an SSE stream is open far longer than Bun's default request timeout.
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: serve });
  return {
    url: `http://127.0.0.1:${http.port}/sse`,
    requests,
    openStreams: () => streams.size,
    async close() {
      for (const stream of [...streams.values()]) stream.end();
      await http.stop(true); // drop the connections the event streams still hold
    },
  };
}

/** The transport seam plus the one thing it does not expose: a close nobody asked for. */
export interface TransportProbe {
  /** For `_mcpTransportDeps.create`: builds the real handle and keeps it. */
  readonly create: (config: McpTransportConfig) => TransportHandle;
  /** Closes the transport itself, which fires its `onclose`. */
  closeUnasked(): void;
}

/**
 * A pass-through for `_mcpTransportDeps.create` that keeps the handle it built, so a test can close
 * the SDK transport without the connection's `close()`: the transport half of an unasked close,
 * which `connectMcp` reports (M10). `Protocol.connect()` installs `transport.onclose` itself, so
 * after a connect this fires the client's own `onclose`. Calling only `onclose` is not enough: the
 * client then lets go of a transport that is still open, and its reconnect, a second or more later,
 * goes to the global `fetch` of whichever test runs by then. The caller restores
 * `_mcpTransportDeps.create` in `afterEach`.
 */
export function transportProbe(): TransportProbe {
  const original = _mcpTransportDeps.create;
  let latest: TransportHandle | undefined;
  return {
    create: (config: McpTransportConfig): TransportHandle => {
      latest = original(config);
      return latest;
    },
    closeUnasked: () => void latest?.transport.close(),
  };
}
