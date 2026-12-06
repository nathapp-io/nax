/**
 * MCP fixture servers for the shared layer's tests. The in-memory server uses
 * the SDK's low-level Server so tests control raw tool schemas and pages.
 */

import { randomUUID } from "node:crypto";
import {
  type CallToolResult,
  InMemoryTransport,
  type ListToolsResult,
  ProtocolError,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";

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
  readonly server: Server;
}

/** `pageSize` splits tools/list into pages to exercise nextCursor; `instructions` is the server's `initialize` hint (#2517). */
export async function inMemoryServer(
  tools: readonly FixtureTool[],
  pageSize = 1000,
  instructions?: string,
  listError?: FixtureListError,
): Promise<InMemoryFixture> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server(
    { name: "fixture", version: "1.0.0" },
    { capabilities: { tools: {} }, ...(instructions !== undefined ? { instructions } : {}) },
  );
  const calls: { name: string; args: Record<string, unknown> }[] = [];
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
  await server.connect(serverTransport);
  return { clientTransport, calls, server };
}

export interface HttpFixture {
  readonly url: string;
  /** Request headers, one entry per HTTP request received. */
  readonly headers: Record<string, string>[];
  readonly deletes: () => number;
  close(): Promise<void>;
}

/** A stateful streamable-HTTP MCP server with one `echo` tool. */
export async function httpServer(): Promise<HttpFixture> {
  const headers: Record<string, string>[] = [];
  let deletes = 0;
  const transports = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const serve = async (request: Request): Promise<Response> => {
    headers.push(Object.fromEntries(request.headers));
    if (request.method === "DELETE") deletes += 1;
    const id = request.headers.get("mcp-session-id");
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
      server.setRequestHandler("tools/call", async (request) => ({
        content: [{ type: "text", text: JSON.stringify(request.params.arguments ?? {}) }],
      }));
      await server.connect(transport);
    }
    return transport.handleRequest(request);
  };
  // idleTimeout 0: the SSE streams this fixture keeps open are longer-lived than Bun's default.
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: serve });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    headers,
    deletes: () => deletes,
    async close() {
      for (const t of transports.values()) await t.close().catch(() => undefined);
      await http.stop(true); // drop the connections the SSE streams still hold
    },
  };
}
