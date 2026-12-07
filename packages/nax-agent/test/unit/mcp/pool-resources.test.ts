import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { McpCallError } from "#src/mcp/errors";
import { createMcpPool, type McpPool } from "#src/mcp/pool";
import { formatResourceContents, formatResourceList } from "#src/mcp/resource-text";
import type { McpServerCallResult, McpServerConnection } from "#src/mcp/server-types";
import type { McpResourceContents, McpResourceList } from "#src/mcp/types";
import { type ConnectArgs, fakeConnection, okResult, stdioServer } from "#test/helpers/mcp-pool-fakes";

const retry = { maxAttempts: 1, baseDelayMs: 1 };
const budget = { timeoutMs: 1000, maxBytes: 1000 };
const docsUri = "file:///docs/a.md";

const oneText: McpResourceContents = [{ uri: docsUri, mimeType: "text/markdown", text: "# A" }];
const oneList: McpResourceList = {
  resources: [{ uri: docsUri, name: "a.md", mimeType: "text/markdown", description: "The first doc" }],
  templates: [{ uriTemplate: "db://users/{id}", name: "user" }],
};

/**
 * A connection carrying the resource members US-001 adds. Built over the shared fake so the rest of the
 * connection (pid, listTools, close) is the one every other pool test uses; `mcp-pool-fakes` itself keeps
 * omitting the optional members, which is what AC-18 protects.
 */
function resourceConnection(
  args: ConnectArgs,
  behaviour: {
    resources?: boolean;
    listResources?: McpServerConnection["listResources"];
    readResource?: McpServerConnection["readResource"];
  } = {},
): McpServerConnection {
  return Object.assign(fakeConnection(args).connection, {
    resources: behaviour.resources ?? true,
    listResources: behaviour.listResources ?? (async () => oneList),
    readResource: behaviour.readResource ?? (async () => oneText),
  });
}

/** The resource operations a `createMcpPool` pool actually has, for the test bodies to call directly. */
type ResourcePool = ReturnType<typeof createMcpPool> &
  Required<Pick<McpPool, "resources" | "listResources" | "readResource">>;

/**
 * `createMcpPool`'s pool with its resource operations named. They are optional on `McpPool` so a host's
 * own pool still type-checks; this pool implements all three, and that is asserted once here rather than
 * re-checked in every test body.
 */
function narrowed(opts: Parameters<typeof createMcpPool>[0]): ResourcePool {
  const pool = createMcpPool(opts);
  const { resources, listResources, readResource } = pool;
  if (resources === undefined || listResources === undefined || readResource === undefined) {
    throw new Error("createMcpPool must implement resources, listResources and readResource");
  }
  return Object.assign(pool, { resources, listResources, readResource });
}

/** A pool over one server `s`, connected through `make`. */
function poolOver(
  make: (args: ConnectArgs) => McpServerConnection,
  servers: Record<string, McpServerConfig> = { s: stdioServer },
): ResourcePool {
  return narrowed({ servers, retry, connectServer: async (args) => make(args) });
}

/** A pool whose server never connects: every request answers the pinned per-hop failure. */
function poolOverFailure(): ResourcePool {
  return narrowed({
    servers: { s: stdioServer },
    retry,
    connectServer: async () => {
      throw new Error("no");
    },
  });
}

describe("createMcpPool resources", () => {
  test("reports true for a server whose connection advertises the capability", async () => {
    const pool = poolOver((args) => resourceConnection(args, { resources: true }));
    expect(await pool.resources("s", "/w")).toBe(true);
    await pool.close();
  });

  test("reports false for a server id the pool does not know", async () => {
    const pool = poolOver((args) => resourceConnection(args));
    expect(await pool.resources("nope", "/w")).toBe(false);
    await pool.close();
  });

  test("reports false for a server whose connection did not advertise resources", async () => {
    const pool = poolOver((args) => fakeConnection(args).connection);
    expect(await pool.resources("s", "/w")).toBe(false);
    await pool.close();
  });
});

describe("createMcpPool readResource", () => {
  test("answers the formatted contents of the connection's read", async () => {
    const pool = poolOver((args) => resourceConnection(args));
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(false);
    expect(answer.content).toBe(formatResourceContents(oneText));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(formatResourceContents(oneText), "utf8"));
    await pool.close();
  });

  test("caps the text at maxBytes and reports the pre-truncation size", async () => {
    const long: McpResourceContents = [{ uri: docsUri, text: "x".repeat(500) }];
    const pool = poolOver((args) => resourceConnection(args, { readResource: async () => long }));
    const formatted = formatResourceContents(long);
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 1000, maxBytes: 20 });
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(20);
    // ASCII only, so the byte cap and the code-point cut land on the same 20 characters.
    expect(answer.content).toBe(formatted.slice(0, 20));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(formatted, "utf8"));
    await pool.close();
  });

  test("a server whose connect fails answers the pool's unavailable result", async () => {
    const pool = poolOverFailure();
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" is unavailable; its tools cannot be called for this hop.');
    await pool.close();
  });

  test("a connection without the resources capability answers that the server offers none", async () => {
    const pool = poolOver((args) => fakeConnection(args).connection);
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" offers no resources');
    await pool.close();
  });

  test("a read past its deadline answers a timeout result, sent exactly once", async () => {
    let calls = 0;
    const pool = poolOver((args) =>
      resourceConnection(args, {
        readResource: () => {
          calls++;
          return new Promise<McpResourceContents>(() => {});
        },
      }),
    );
    const started = Date.now();
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 100, maxBytes: 1000 });
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe(`MCP resource read ${docsUri} failed: timed out after 100 ms`);
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await pool.close();
  });

  test("a request on a connection that reports its exit is answered once, never re-dispatched", async () => {
    let calls = 0;
    let connects = 0;
    const pool = narrowed({
      servers: { s: stdioServer },
      retry: { maxAttempts: 3, baseDelayMs: 1 },
      connectServer: async (args) => {
        connects++;
        const fake = fakeConnection(args);
        Object.assign(fake.connection, {
          resources: true,
          readResource: async () => {
            calls++;
            fake.exit("exit code 9");
            throw new McpCallError("connection closed");
          },
        });
        return fake.connection;
      },
    });
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe("connection closed");
    expect(calls).toBe(1);
    expect(connects).toBe(1);
    await pool.close();
  });

  test("a rejection is error-as-data carrying the McpCallError's message, never a throw", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        readResource: async () => {
          throw new McpCallError(`MCP resource read ${docsUri} failed: unknown uri`);
        },
      }),
    );
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe(`MCP resource read ${docsUri} failed: unknown uri`);
    await pool.close();
  });

  test("a rejection's header secret is redacted out of the content", async () => {
    const secret: McpServerConfig = {
      ...stdioServer,
      command: undefined,
      headers: { Authorization: "Bearer res-secret-4242" },
    };
    const pool = poolOver(
      (args) =>
        resourceConnection(args, {
          readResource: async () => {
            throw new McpCallError("MCP resource read file:///docs/a.md failed: 403 from res-secret-4242");
          },
        }),
      { s: secret },
    );
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).not.toContain("res-secret-4242");
    expect(answer.content).toBe("MCP resource read file:///docs/a.md failed: 403 from ***");
    await pool.close();
  });
});

describe("createMcpPool resource errors stay inside the caller's byte cap", () => {
  /** A server-controlled rejection text of 10,000 bytes, every character two bytes in UTF-8. */
  const hugeMessage = `MCP resource read ${docsUri} failed: ${"\u00e9".repeat(5000)}`;

  test("an oversized read rejection is cut to maxBytes and still reports its full length", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        readResource: async () => {
          throw new McpCallError(hugeMessage);
        },
      }),
    );
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    // Cut on a codepoint boundary: a partial character would decode as a replacement character.
    expect(answer.content).not.toContain("\uFFFD");
    expect(hugeMessage.startsWith(answer.content)).toBe(true);
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(hugeMessage, "utf8"));
    await pool.close();
  });

  test("an oversized list rejection is cut to maxBytes and still reports its full length", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        listResources: async () => {
          throw new McpCallError(hugeMessage);
        },
      }),
    );
    const answer = await pool.listResources("s", "/w", { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    expect(answer.content).not.toContain("\uFFFD");
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(hugeMessage, "utf8"));
    await pool.close();
  });

  test("the byte cap applies after redaction, so a capped answer still hides the header secret", async () => {
    const secret: McpServerConfig = {
      ...stdioServer,
      command: undefined,
      headers: { Authorization: "Bearer res-secret-4242" },
    };
    const message = `MCP resource read ${docsUri} failed: 403 from res-secret-4242 ${"x".repeat(5000)}`;
    const pool = poolOver(
      (args) =>
        resourceConnection(args, {
          readResource: async () => {
            throw new McpCallError(message);
          },
        }),
      { s: secret },
    );
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 1000, maxBytes: 60 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(60);
    expect(answer.content).not.toContain("res-secret-4242");
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(message, "utf8") - "res-secret-4242".length + 3);
    await pool.close();
  });

  test("a read past its deadline is cut to maxBytes as well", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        readResource: () => new Promise<McpResourceContents>(() => {}),
      }),
    );
    const longUri = `file:///docs/${"a".repeat(500)}.md`;
    const answer = await pool.readResource("s", "/w", longUri, { timeoutMs: 20, maxBytes: 16 });
    const full = `MCP resource read ${longUri} failed: timed out after 20 ms`;
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe(full.slice(0, 16));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(full, "utf8"));
    await pool.close();
  });

  test("a failure under the cap is returned whole", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        readResource: async () => {
          throw new McpCallError(`MCP resource read ${docsUri} failed: unknown uri`);
        },
      }),
    );
    const answer = await pool.readResource("s", "/w", docsUri, budget);
    expect(answer.content).toBe(`MCP resource read ${docsUri} failed: unknown uri`);
    expect(answer.bytesPreTruncation).toBe(
      Buffer.byteLength(`MCP resource read ${docsUri} failed: unknown uri`, "utf8"),
    );
    await pool.close();
  });
});

/**
 * The two answers the POOL builds itself — no connection took the request, and a live connection that
 * offers no resources — are answered on the same call as a server failure, so they obey the same
 * `maxBytes` (B1). Neither reached the wire, so both stay `isError` and report their FULL length.
 */
describe("createMcpPool resource answers it builds itself stay inside the caller's byte cap", () => {
  const noResources = 'MCP server "s" offers no resources';
  const unavailable = 'MCP server "s" is unavailable; its tools cannot be called for this hop.';

  test("readResource cuts the no-resources answer to maxBytes and still reports its full length", async () => {
    const pool = poolOver((args) => fakeConnection(args).connection);
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    expect(answer.content).toBe(noResources.slice(0, 16));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(noResources, "utf8"));
    await pool.close();
  });

  test("listResources cuts the no-resources answer to maxBytes and still reports its full length", async () => {
    const pool = poolOver((args) => fakeConnection(args).connection);
    const answer = await pool.listResources("s", "/w", { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    expect(answer.content).toBe(noResources.slice(0, 16));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(noResources, "utf8"));
    await pool.close();
  });

  test("readResource cuts the unavailable answer to maxBytes and keeps its never-dispatched marker", async () => {
    const pool = poolOverFailure();
    const answer = await pool.readResource("s", "/w", docsUri, { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    expect(answer.content).toBe(unavailable.slice(0, 16));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(unavailable, "utf8"));
    expect(answer.dispatch).toBe("never");
    await pool.close();
  });

  test("listResources cuts the unavailable answer to maxBytes and keeps its never-dispatched marker", async () => {
    const pool = poolOverFailure();
    const answer = await pool.listResources("s", "/w", { timeoutMs: 1000, maxBytes: 16 });
    expect(answer.isError).toBe(true);
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(16);
    expect(answer.content).toBe(unavailable.slice(0, 16));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(unavailable, "utf8"));
    expect(answer.dispatch).toBe("never");
    await pool.close();
  });

  test("an early answer under the cap is returned whole, cut on a codepoint boundary when it is not", async () => {
    const wide = poolOver((args) => fakeConnection(args).connection);
    const whole = await wide.readResource("s", "/w", docsUri, budget);
    expect(whole.content).toBe(noResources);
    expect(whole.bytesPreTruncation).toBe(Buffer.byteLength(noResources, "utf8"));
    // The server id occupies the tail, so a cap that lands inside a 2-byte character would leave a
    // replacement character behind: the cut lands on a codepoint boundary instead.
    const twoByte: McpServerConfig = { ...stdioServer };
    const pool = poolOver((args) => fakeConnection(args).connection, { "s\u00e9": twoByte });
    const answer = await pool.readResource("s\u00e9", "/w", docsUri, { timeoutMs: 1000, maxBytes: 33 });
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(33);
    expect(answer.content).not.toContain("\uFFFD");
    await pool.close();
    await wide.close();
  });
});

describe("createMcpPool listResources", () => {
  test("answers the formatted list of the connection's resources and templates", async () => {
    const pool = poolOver((args) => resourceConnection(args));
    const answer = await pool.listResources("s", "/w", budget);
    expect(answer.isError).toBe(false);
    expect(answer.content).toBe(formatResourceList(oneList));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(formatResourceList(oneList), "utf8"));
    await pool.close();
  });

  test("caps the text at maxBytes and reports the pre-truncation size", async () => {
    const wide: McpResourceList = {
      resources: Array.from({ length: 40 }, (_, index) => ({ uri: `file:///docs/${index}.md`, name: `doc ${index}` })),
      templates: [],
    };
    const pool = poolOver((args) => resourceConnection(args, { listResources: async () => wide }));
    const formatted = formatResourceList(wide);
    const answer = await pool.listResources("s", "/w", { timeoutMs: 1000, maxBytes: 30 });
    expect(Buffer.byteLength(answer.content, "utf8")).toBeLessThanOrEqual(30);
    // ASCII only, so the byte cap and the code-point cut land on the same 30 characters.
    expect(answer.content).toBe(formatted.slice(0, 30));
    expect(answer.bytesPreTruncation).toBe(Buffer.byteLength(formatted, "utf8"));
    await pool.close();
  });

  test("a list past its deadline answers a timeout result", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        listResources: () => new Promise<McpResourceList>(() => {}),
      }),
    );
    const answer = await pool.listResources("s", "/w", { timeoutMs: 100, maxBytes: 1000 });
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe("MCP resource list failed: timed out after 100 ms");
    await pool.close();
  });

  test("a connection without the resources capability answers that the server offers none", async () => {
    const pool = poolOver((args) => fakeConnection(args).connection);
    const answer = await pool.listResources("s", "/w", budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" offers no resources');
    await pool.close();
  });

  test("an unavailable server answers the pool's unavailable result", async () => {
    const pool = poolOverFailure();
    const answer = await pool.listResources("s", "/w", budget);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" is unavailable; its tools cannot be called for this hop.');
    await pool.close();
  });
});

describe("createMcpPool tool calls beside resource members", () => {
  test("a legacy connection with no resource members still answers a tool call unchanged", async () => {
    let seen: McpServerConnection | undefined;
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) => {
        seen = fakeConnection(args).connection;
        return seen;
      },
    });
    const answer: McpServerCallResult = await pool.call("s", "/w", "t", {}, { timeoutMs: 500, maxBytes: 1000 });
    expect(answer).toEqual({ content: "ok", isError: false, bytesPreTruncation: 2 });
    expect(answer).toEqual(okResult);
    expect(seen?.resources).toBeUndefined();
    expect(seen?.listResources).toBeUndefined();
    expect(seen?.readResource).toBeUndefined();
    await pool.close();
  });
});
