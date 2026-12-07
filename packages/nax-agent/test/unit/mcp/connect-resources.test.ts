/**
 * Resource reads in the connection layer (US-001): the shared connection's
 * `resources` capability flag and its `listResources`/`readResource` verbs over
 * the in-memory fixture server, and the server layer's forwarding of the same
 * three members from a stubbed shared connection.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { connectMcp } from "#src/mcp/connect";
import { McpCallError } from "#src/mcp/errors";
import { connectMcpServer } from "#src/mcp/server-connect";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type {
  ConnectMcpOptions,
  McpConnection,
  McpResourceContents,
  McpResourceList,
  McpTransportConfig,
} from "#src/mcp/types";
import { assertCaughtInstanceOf } from "#test/helpers/index";
import { type FixtureResources, type FixtureTool, inMemoryServer } from "#test/helpers/mcp-servers";

const CONFIG: McpTransportConfig = { kind: "http", url: "http://fixture.invalid/mcp", headers: {} };
const SIGNAL = new AbortController().signal;
const OPTS = { signal: SIGNAL, timeoutMs: 2000, clientInfo: { name: "t", version: "0" } };
const READ_OPTS = { signal: SIGNAL, timeoutMs: 2000 };
const DOC_A = "file:///docs/a.md";

const original = _mcpTransportDeps.create;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((close) => close()));
  } finally {
    _mcpTransportDeps.create = original;
  }
});

function serve(fixture: { server: { close(): Promise<void> }; clientTransport: TransportHandle["transport"] }): void {
  cleanups.push(() => fixture.server.close());
  _mcpTransportDeps.create = (): TransportHandle => ({
    transport: fixture.clientTransport,
    pid: () => null,
    stderrTail: () => "",
  });
}

/** Connects to a fresh in-memory fixture; `resources` absent means the server has no resources capability. */
async function connectTo(resources?: FixtureResources, tools: readonly FixtureTool[] = []) {
  const fixture = await inMemoryServer(tools, 1000, undefined, undefined, resources);
  serve(fixture);
  const connection = await connectMcp(CONFIG, OPTS);
  cleanups.push(() => connection.close());
  return { fixture, connection };
}

const LISTED: FixtureResources = {
  list: [
    { uri: DOC_A, name: "a-doc", mimeType: "text/markdown", description: "the a document" },
    { uri: "file:///docs/b.md", name: "b-doc" },
  ],
  templates: [
    { uriTemplate: "file:///docs/{name}.md", name: "docs", mimeType: "text/markdown", description: "any doc" },
  ],
  read: (uri) => ({ contents: [{ uri, mimeType: "text/markdown", text: `the body of ${uri}` }] }),
};

describe("connectMcp resources", () => {
  test("AC-1: a server given the resources option reports resources true", async () => {
    const { connection } = await connectTo(LISTED, [{ name: "search" }]);
    expect(connection.resources).toBe(true);
  });

  test("AC-2: a server with no resources option reports resources false", async () => {
    const { connection } = await connectTo(undefined, [{ name: "search" }]);
    expect(connection.resources).toBe(false);
  });

  test("AC-3: listResources returns the resources and templates the fixture listed", async () => {
    const { connection } = await connectTo(LISTED);
    const list = await connection.listResources?.(READ_OPTS);
    expect(list).toStrictEqual({
      resources: [
        { uri: DOC_A, name: "a-doc", mimeType: "text/markdown", description: "the a document" },
        { uri: "file:///docs/b.md", name: "b-doc" },
      ],
      templates: [
        { uriTemplate: "file:///docs/{name}.md", name: "docs", mimeType: "text/markdown", description: "any doc" },
      ],
    });
  });

  test("AC-4: a server with no resources/templates/list handler lists no templates", async () => {
    // `templates` omitted: the fixture registers no templates handler, so the SDK server
    // answers -32601 and the list must still succeed.
    const { connection } = await connectTo({ list: [], read: () => ({ contents: [] }) });
    expect(await connection.listResources?.(READ_OPTS)).toStrictEqual({ resources: [], templates: [] });
  });

  test("a populated list survives a server with no resources/templates/list handler", async () => {
    const { connection } = await connectTo({ list: LISTED.list, read: LISTED.read });
    const list = await connection.listResources?.(READ_OPTS);
    expect(list?.resources.map((entry) => entry.uri)).toEqual([DOC_A, "file:///docs/b.md"]);
    expect(list?.templates).toEqual([]);
  });

  test("AC-5: readResource returns one text item carrying the fixture's text", async () => {
    const { connection } = await connectTo(LISTED);
    const contents = await connection.readResource?.(DOC_A, READ_OPTS);
    expect(contents).toStrictEqual([{ uri: DOC_A, mimeType: "text/markdown", text: `the body of ${DOC_A}` }]);
  });

  test("AC-6: a blob item becomes its byte count, with the blob itself discarded", async () => {
    const bytes = Buffer.alloc(2048);
    const { connection } = await connectTo({
      list: [],
      read: (uri) => ({
        contents: [
          { uri, mimeType: "application/octet-stream", blob: bytes.toString("base64") },
          { uri: `${uri}#text`, text: "kept in order" },
        ],
      }),
    });
    const contents = await connection.readResource?.(DOC_A, READ_OPTS);
    expect(contents).toStrictEqual([
      { uri: DOC_A, mimeType: "application/octet-stream", blobBytes: 2048 },
      { uri: `${DOC_A}#text`, text: "kept in order" },
    ]);
    expect(contents?.[0]).not.toHaveProperty("blob");
  });

  test("AC-7: a cacheable read returns the server's new text on the second call", async () => {
    let reads = 0;
    const { connection } = await connectTo({
      list: [],
      read: (uri) => {
        reads += 1;
        return { contents: [{ uri, text: `version ${reads}` }], ttlMs: 60_000 };
      },
    });
    expect(await connection.readResource?.(DOC_A, READ_OPTS)).toStrictEqual([{ uri: DOC_A, text: "version 1" }]);
    expect(await connection.readResource?.(DOC_A, READ_OPTS)).toStrictEqual([{ uri: DOC_A, text: "version 2" }]);
  });

  test("AC-8: a read error throws McpCallError naming the uri and the server's message", async () => {
    const { connection } = await connectTo({
      list: [],
      read: () => {
        throw new ProtocolError(-32000, "the resource is unavailable");
      },
    });
    const error = await connection.readResource?.(DOC_A, READ_OPTS).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith(`MCP resource read ${DOC_A} failed:`)).toBe(true);
    expect(error.message).toContain("the resource is unavailable");
  });

  test("a read error keeps the server's own error as the cause", async () => {
    const { connection } = await connectTo({
      list: [],
      read: () => {
        throw new ProtocolError(-32000, "the resource is unavailable");
      },
    });
    const error = await connection.readResource?.(DOC_A, READ_OPTS).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    const cause = error.context?.cause;
    assertCaughtInstanceOf(cause, Error);
    // The wrapper's own words are the message; the original error keeps its code and message.
    expect(cause).toHaveProperty("code", -32000);
    expect(cause.message).toContain("the resource is unavailable");
  });

  test("AC-9: a read after close throws McpCallError saying the connection is closed", async () => {
    const { connection } = await connectTo(LISTED);
    await connection.close();
    const error = await connection.readResource?.(DOC_A, READ_OPTS).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message).toContain("the connection is closed");
  });

  test("AC-10: a read the server never answers times out with the call's own budget", async () => {
    const { connection } = await connectTo({ list: [], read: () => new Promise(() => {}) });
    const error = await connection.readResource?.(DOC_A, { signal: SIGNAL, timeoutMs: 200 }).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message).toContain("timed out after 200 ms");
  });

  test("a failed resource list throws McpCallError", async () => {
    const { connection } = await connectTo({
      list: [],
      read: () => ({ contents: [] }),
    });
    // A closed connection is the reachable list failure for a fixture server.
    await connection.close();
    const error = await connection.listResources?.(READ_OPTS).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP resource list failed:")).toBe(true);
  });

  test("AC-15: the fixture keeps its four-argument tool-call behaviour", async () => {
    const fixture = await inMemoryServer([{ name: "search" }], 1000, "legacy instructions", undefined);
    serve(fixture);
    const connection = await connectMcp(CONFIG, OPTS);
    cleanups.push(() => connection.close());
    const call = { signal: SIGNAL, timeoutMs: 500, maxBytes: 1000 };
    expect(await connection.call("search", {}, call)).toEqual({
      text: "ran search",
      isError: false,
      bytesBeforeCap: 10,
    });
    expect(connection.instructions).toBe("legacy instructions");
    expect(connection.resources).toBe(false);
  });
});

interface ResourceCalls {
  readonly list: { opts: { signal: AbortSignal; timeoutMs: number } }[];
  readonly read: { uri: string; opts: { signal: AbortSignal; timeoutMs: number } }[];
}

const STUB_LIST: McpResourceList = {
  resources: [{ uri: "file:///stub", name: "stub" }],
  templates: [{ uriTemplate: "file:///stub/{x}", name: "stub-template" }],
};

/** A shared-layer connection shaped like `connectMcp`'s, with the resource verbs recorded. */
function stubShared(over: { resources?: boolean } = {}): { shared: McpConnection; calls: ResourceCalls } {
  const calls: ResourceCalls = { list: [], read: [] };
  const shared: McpConnection = {
    kind: "http",
    pid: null,
    tools: [],
    resources: over.resources ?? true,
    listResources: async (opts) => {
      calls.list.push({ opts });
      return STUB_LIST;
    },
    readResource: async (uri, opts): Promise<McpResourceContents> => {
      calls.read.push({ uri, opts });
      return [{ uri, text: "stub text" }];
    },
    call: async () => ({ text: "", isError: false, bytesBeforeCap: 0 }),
    onClose: () => undefined,
    close: async () => undefined,
  };
  return { shared, calls };
}

function connectServer(shared: McpConnection) {
  return connectMcpServer(
    { serverId: "s", workdir: "/w", url: "https://mcp.example.test/mcp", args: [], env: {}, connectTimeoutMs: 1 },
    { connect: async (_config: McpTransportConfig, _opts: ConnectMcpOptions) => shared },
  );
}

describe("connectMcpServer resources", () => {
  test("AC-11: a shared connection with resources reports resources true", async () => {
    const connection = await connectServer(stubShared({ resources: true }).shared);
    expect(connection.resources).toBe(true);
  });

  test("AC-12: readResource forwards the uri, an AbortSignal and the timeout", async () => {
    const { shared, calls } = stubShared();
    const connection = await connectServer(shared);
    await connection.readResource?.("file:///a", { timeoutMs: 500 });
    expect(calls.read).toHaveLength(1);
    expect(calls.read[0]?.uri).toBe("file:///a");
    expect(calls.read[0]?.opts.signal).toBeInstanceOf(AbortSignal);
    expect(calls.read[0]?.opts.timeoutMs).toBe(500);
  });

  test("AC-13: listResources reaches the shared connection exactly once", async () => {
    const { shared, calls } = stubShared();
    const connection = await connectServer(shared);
    await connection.listResources?.({ timeoutMs: 500 });
    expect(calls.list).toHaveLength(1);
    expect(calls.list[0]?.opts.signal).toBeInstanceOf(AbortSignal);
    expect(calls.list[0]?.opts.timeoutMs).toBe(500);
  });

  test("AC-14: listResources returns the shared connection's list", async () => {
    const { shared } = stubShared();
    const connection = await connectServer(shared);
    expect(await connection.listResources?.({ timeoutMs: 500 })).toStrictEqual(STUB_LIST);
  });

  test("a shared connection with no resource verbs fails a resource call explicitly", async () => {
    const shared: McpConnection = {
      kind: "http",
      pid: null,
      tools: [],
      call: async () => ({ text: "", isError: false, bytesBeforeCap: 0 }),
      onClose: () => undefined,
      close: async () => undefined,
    };
    const connection = await connectServer(shared);
    expect(connection.resources).toBe(false);
    const error = await connection.listResources?.({ timeoutMs: 500 }).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP resource list failed:")).toBe(true);
  });
});
