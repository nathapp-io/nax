import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { createMcpPool, MCP_MAX_RECONNECTS } from "#src/mcp/pool";
import { connectMcpServer } from "#src/mcp/server-connect";
import type { McpServerCallResult } from "#src/mcp/server-types";
import {
  type ConnectArgs,
  type FakeConnection,
  fakeConnection,
  okResult,
  stdioServer,
} from "#test/helpers/mcp-pool-fakes";
import { type SseFixture, sseServer } from "#test/helpers/mcp-servers";

const retry = { maxAttempts: 2, baseDelayMs: 1 };
const budget = { timeoutMs: 1000, maxBytes: 100 };

describe("createMcpPool call", () => {
  test("an unavailable server answers error-as-data marked as never dispatched", async () => {
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async () => {
        throw new Error("no");
      },
    });
    const answer = await pool.call("s", "/w", "t", {}, budget);
    expect(answer).toEqual({
      content: 'MCP server "s" is unavailable; its tools cannot be called for this hop.',
      isError: true,
      bytesPreTruncation: 71,
      dispatch: "never",
    });
    await pool.close();
  });

  test("a call returns the connection's result and forwards the budget", async () => {
    const seen: unknown[] = [];
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) =>
        fakeConnection(args, {
          callTool: async (name, input, opts) => {
            seen.push([name, input, opts]);
            return okResult;
          },
        }).connection,
    });
    expect(await pool.call("s", "/w", "t", { q: 1 }, { ...budget, replaySafety: "replay-safe" })).toEqual(okResult);
    expect(seen).toEqual([["t", { q: 1 }, budget]]);
    await pool.close();
  });

  test("a rejection on an open connection answers a redacted error and is not retried", async () => {
    let calls = 0;
    const secret: McpServerConfig = {
      ...stdioServer,
      command: undefined,
      headers: { Authorization: "Bearer tok12345" },
    };
    const pool = createMcpPool({
      servers: { s: secret },
      retry,
      connectServer: async (args) =>
        fakeConnection(args, {
          callTool: async () => {
            calls++;
            throw new Error("denied tok12345");
          },
        }).connection,
    });
    const answer = await pool.call("s", "/w", "t", {}, { ...budget, replaySafety: "replay-safe" });
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" is unavailable: Error: denied ***');
    expect(calls).toBe(1);
    await pool.close();
  });

  test("a rejection for a server the pool does not know is not redacted", async () => {
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) =>
        fakeConnection(args, {
          callTool: async () => {
            throw new Error("plain");
          },
        }).connection,
    });
    const answer = await pool.call("s", "/w", "t", {}, budget);
    expect(answer.content).toBe('MCP server "s" is unavailable: Error: plain');
    await pool.close();
  });

  test("a call past its deadline answers a timeout result and is not retried", async () => {
    let calls = 0;
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) =>
        fakeConnection(args, {
          callTool: () => {
            calls++;
            return new Promise<McpServerCallResult>(() => {});
          },
        }).connection,
    });
    const answer = await pool.call("s", "/w", "slow", {}, { timeoutMs: 5, maxBytes: 100, replaySafety: "replay-safe" });
    expect(answer).toEqual({ content: "MCP call s__slow exceeded 5ms", isError: true, bytesPreTruncation: 0 });
    expect(calls).toBe(1);
    await pool.close();
  });
});

/** A connector whose first connection closes under its call; later ones answer from `next`. */
function interruptedPool(next: (n: number) => FakeConnection["connection"]["callTool"]) {
  const made: FakeConnection[] = [];
  const dispatches: number[] = [];
  const pool = createMcpPool({
    servers: { s: stdioServer },
    retry,
    connectServer: async (args) => {
      const index = made.length;
      const holder: { fake?: FakeConnection } = {};
      const fake = fakeConnection(args, {
        callTool:
          index === 0
            ? async () => {
                dispatches.push(index);
                holder.fake?.exit("exit code 9");
                throw new Error("connection closed");
              }
            : async (name, input, opts) => {
                dispatches.push(index);
                return next(index)(name, input, opts);
              },
      });
      holder.fake = fake;
      made.push(fake);
      return fake.connection;
    },
  });
  return { pool, made, dispatches };
}

describe("createMcpPool transport pass-through", () => {
  const sseConfig: McpServerConfig = {
    url: "https://mcp.example.test/sse",
    transport: "sse",
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: 1000,
    enabled: true,
  };

  test("a server that sets a transport passes it to the connector, once, with its url", async () => {
    const seen: ConnectArgs[] = [];
    const pool = createMcpPool({
      servers: { s: sseConfig },
      retry,
      connectServer: async (args) => {
        seen.push(args);
        return fakeConnection(args).connection;
      },
    });
    expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["t"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.transport).toBe("sse");
    expect(seen[0]?.url).toBe("https://mcp.example.test/sse");
    await pool.close();
  });

  test("a server that sets no transport passes none: the connector keeps its own default", async () => {
    const seen: ConnectArgs[] = [];
    const pool = createMcpPool({
      servers: { s: { ...sseConfig, transport: undefined } },
      retry,
      connectServer: async (args) => {
        seen.push(args);
        return fakeConnection(args).connection;
      },
    });
    await pool.listTools("s", "/w");
    expect(seen[0]?.transport).toBeUndefined();
    await pool.close();
  });

  test("a refused SSE stream is retried like any other connect failure", async () => {
    const server: SseFixture = await sseServer({ streamStatus: 404 });
    try {
      const seen: ConnectArgs[] = [];
      const pool = createMcpPool({
        servers: { s: { ...sseConfig, url: server.url } },
        retry: { maxAttempts: 2, baseDelayMs: 0 },
        connectServer: async (args) => {
          seen.push(args);
          // The real connector: the failure this test counts has to be the transport's own.
          return await connectMcpServer(args);
        },
      });
      expect(await pool.listTools("s", "/w")).toEqual([]);
      expect(seen).toHaveLength(2);
      for (const args of seen) {
        expect(args.transport).toBe("sse");
        expect(args.url).toBe(server.url);
      }
      // Each attempt really opened the stream, and the fixture refused both.
      expect(server.requests.map((r) => r.method)).toEqual(["GET", "GET"]);
      await pool.close();
    } finally {
      await server.close();
    }
  });
});

describe("createMcpPool interrupted call", () => {
  test("a replay-safe call is re-dispatched once on a replacement connection", async () => {
    const { pool, made, dispatches } = interruptedPool(() => async () => okResult);
    const answer = await pool.call("s", "/w", "t", {}, { ...budget, replaySafety: "replay-safe" });
    expect(answer).toEqual(okResult);
    expect(dispatches).toEqual([0, 1]);
    expect(made).toHaveLength(2);
    await pool.close();
  });

  test("an at-most-once call is answered as an error and never re-sent", async () => {
    const { pool, made, dispatches } = interruptedPool(() => async () => okResult);
    const answer = await pool.call("s", "/w", "t", {}, { ...budget, replaySafety: "at-most-once" });
    expect(answer.isError).toBe(true);
    expect(answer.content).toContain("connection closed");
    expect(dispatches).toEqual([0]);
    expect(made).toHaveLength(1);
    await pool.close();
  });

  test("a call that declares nothing is treated as at-most-once", async () => {
    const { pool, dispatches } = interruptedPool(() => async () => okResult);
    const answer = await pool.call("s", "/w", "t", {}, budget);
    expect(answer.isError).toBe(true);
    expect(dispatches).toEqual([0]);
    await pool.close();
  });

  test("the replacement failing is answered as an error, without a third dispatch", async () => {
    const { pool, dispatches } = interruptedPool(() => async () => {
      throw new Error("second failure");
    });
    const answer = await pool.call("s", "/w", "t", {}, { ...budget, replaySafety: "replay-safe" });
    expect(answer.isError).toBe(true);
    expect(answer.content).toContain("second failure");
    expect(dispatches).toEqual([0, 1]);
    await pool.close();
  });

  test("a replay-safe call whose replacement cannot connect answers pinned-unavailable without the never marker", async () => {
    let connects = 0;
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry: { maxAttempts: 1, baseDelayMs: 1 },
      connectServer: async (args) => {
        connects++;
        if (connects > 1) throw new Error("cannot reconnect");
        const holder: { fake?: FakeConnection } = {};
        const fake = fakeConnection(args, {
          callTool: async () => {
            holder.fake?.exit("exit code 9");
            throw new Error("connection closed");
          },
        });
        holder.fake = fake;
        return fake.connection;
      },
    });
    const answer = await pool.call("s", "/w", "t", {}, { ...budget, replaySafety: "replay-safe" });
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "s" is unavailable; its tools cannot be called for this hop.');
    expect(answer.dispatch).toBeUndefined();
    expect(MCP_MAX_RECONNECTS).toBeGreaterThan(0);
    await pool.close();
  });
});
