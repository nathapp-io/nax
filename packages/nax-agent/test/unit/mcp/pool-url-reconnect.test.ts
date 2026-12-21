/**
 * The pool over a url server whose session is lost: an HTTP 404 answer to a call, and a transport
 * that closes unasked. Both evict the cached connection and reconnect within the existing budget,
 * and only a replay-safe call is re-sent. `pool-retry.test.ts` covers the stdio reconnect path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { McpCallError } from "#src/mcp/errors";
import { createMcpPool, MCP_MAX_RECONNECTS, type McpPool } from "#src/mcp/pool";
import type { McpServerConnection } from "#src/mcp/server-types";
import { _mcpTransportDeps } from "#src/mcp/transport";
import { type FakeConnection, fakeConnection, okResult, stdioServer, urlServer } from "#test/helpers/mcp-pool-fakes";
import { type HttpFixture, httpServer, transportProbe } from "#test/helpers/mcp-servers";

const retry = { maxAttempts: 1, baseDelayMs: 0 };
const budget = { timeoutMs: 1000, maxBytes: 100 };
const replaySafe = { ...budget, replaySafety: "replay-safe" } as const;
const atMostOnce = { ...budget, replaySafety: "at-most-once" } as const;

/** What the connect layer turns an unknown-session answer into: a numeric status in the context. */
const reject404: McpServerConnection["callTool"] = async () => {
  throw new McpCallError("x", { status: 404 });
};

/** A 5xx is an ordinary failure an open connection answers, not a lost session. */
const reject500: McpServerConnection["callTool"] = async () => {
  throw new McpCallError("x", { status: 500 });
};

const realTransportCreate = _mcpTransportDeps.create;
let fixture: HttpFixture | undefined;
afterEach(async () => {
  _mcpTransportDeps.create = realTransportCreate;
  await fixture?.close();
  fixture = undefined;
});

interface PoolRecord {
  readonly pool: McpPool;
  /** Every connection the pool asked for, in order. */
  readonly made: FakeConnection[];
}

/** A pool over one server; `answer(index)` is the `callTool` the index-th connection gets. */
function poolWith(
  answer: (index: number) => McpServerConnection["callTool"],
  server: McpServerConfig = urlServer,
): PoolRecord {
  const made: FakeConnection[] = [];
  const pool = createMcpPool({
    servers: { s: server },
    retry,
    connectServer: async (args) => {
      const fake = fakeConnection(args, { callTool: answer(made.length) });
      made.push(fake);
      return fake.connection;
    },
  });
  return { pool, made };
}

/** The first connection answers 404 to every call, the replacement answers `okResult`. */
function lostThenLive(dispatches: number[] = []): PoolRecord {
  return poolWith((index) =>
    index === 0
      ? async () => {
          dispatches.push(0);
          throw new McpCallError("x", { status: 404 });
        }
      : async () => {
          dispatches.push(1);
          return okResult;
        },
  );
}

function disconnected(pool: McpPool) {
  return pool.events().filter((event) => event.kind === "disconnected");
}

describe("createMcpPool over a url server that answers 404", () => {
  test("re-sends a replay-safe call on a replacement connection and returns its result", async () => {
    const { pool, made } = lostThenLive();
    expect(await pool.call("s", "/w", "t", {}, replaySafe)).toEqual(okResult);
    expect(made).toHaveLength(2);
    await pool.close();
  });

  test("answers an at-most-once call as an error rather than sending it twice", async () => {
    const { pool } = lostThenLive();
    const answer = await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(answer.isError).toBe(true);
    await pool.close();
  });

  test("names the server in the at-most-once error", async () => {
    const { pool } = lostThenLive();
    const answer = await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(answer.content.startsWith('MCP server "s" is unavailable')).toBe(true);
    await pool.close();
  });

  test("connects only once for the first at-most-once call: the dead connection is not replaced eagerly", async () => {
    const { pool, made } = lostThenLive();
    await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(made).toHaveLength(1);
    await pool.close();
  });

  test("reconnects on the next call after the eviction", async () => {
    const { pool, made } = lostThenLive();
    await pool.call("s", "/w", "t", {}, atMostOnce);
    await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(made).toHaveLength(2);
    await pool.close();
  });

  test("the next call answers from the replacement connection", async () => {
    const { pool } = lostThenLive();
    await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(await pool.call("s", "/w", "t", {}, atMostOnce)).toEqual(okResult);
    await pool.close();
  });

  test("records one disconnected event for the server and workdir, naming the lost session", async () => {
    const { pool } = lostThenLive();
    await pool.call("s", "/w", "t", {}, atMostOnce);
    const events = disconnected(pool);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.serverId).toBe("s");
    expect(event?.workdir).toBe("/w");
    expect(event?.kind === "disconnected" && event.reason).toBe("HTTP 404: session lost");
    expect(event?.kind === "disconnected" && event.reconnect).toBe(true);
    await pool.close();
  });

  test("two concurrent replay-safe calls evict once and connect twice in total", async () => {
    const { pool, made } = lostThenLive();
    const [first, second] = await Promise.all([
      pool.call("s", "/w", "t", {}, replaySafe),
      pool.call("s", "/w", "t", {}, replaySafe),
    ]);
    expect(first).toEqual(okResult);
    expect(second).toEqual(okResult);
    expect(disconnected(pool)).toHaveLength(1);
    expect(made).toHaveLength(2);
    await pool.close();
  });

  test("a server that answers 404 to every call is pinned unavailable after its reconnect budget", async () => {
    const { pool, made } = poolWith(() => reject404);
    for (let i = 0; i < 1 + MCP_MAX_RECONNECTS; i++) {
      expect((await pool.call("s", "/w", "t", {}, atMostOnce)).isError).toBe(true);
    }
    expect(made).toHaveLength(1 + MCP_MAX_RECONNECTS);
    const answer = await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(answer.content.startsWith('MCP server "s" is unavailable')).toBe(true);
    expect(made).toHaveLength(1 + MCP_MAX_RECONNECTS);
    await pool.close();
  });

  test("a 404 on the replacement connection evicts it too and leaves no dead connection cached", async () => {
    const made: FakeConnection[] = [];
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry,
      connectServer: async (args) => {
        const index = made.length;
        const fake = fakeConnection(args, {
          callTool: index < 2 ? reject404 : async () => okResult,
        });
        made.push(fake);
        return fake.connection;
      },
    });

    const interrupted = await pool.call("s", "/w", "t", {}, replaySafe);
    expect(interrupted.isError).toBe(true);
    expect(made).toHaveLength(2);
    expect(disconnected(pool)).toHaveLength(2);
    expect(
      disconnected(pool).every((event) => event.kind === "disconnected" && event.reason === "HTTP 404: session lost"),
    ).toBe(true);

    expect(await pool.call("s", "/w", "t", {}, atMostOnce)).toEqual(okResult);
    expect(made).toHaveLength(3);
    await pool.close();
  });

  test("a 500 on a url server is an ordinary rejection: no eviction and the connection is reused", async () => {
    const { pool, made } = poolWith(() => reject500);
    const answer = await pool.call("s", "/w", "t", {}, replaySafe);
    expect(answer.isError).toBe(true);
    expect(made).toHaveLength(1);
    await pool.call("s", "/w", "t", {}, replaySafe);
    expect(made).toHaveLength(1);
    expect(disconnected(pool)).toEqual([]);
    await pool.close();
  });

  test("a stdio server's 404 rejection is answered as an error result", async () => {
    const { pool } = poolWith(() => reject404, stdioServer);
    const answer = await pool.call("s", "/w", "t", {}, replaySafe);
    expect(answer.isError).toBe(true);
    expect(answer.content.startsWith('MCP server "s" is unavailable')).toBe(true);
    await pool.close();
  });

  test("a stdio server's 404 rejection costs no reconnect: stdio close handling is unchanged", async () => {
    const { pool, made } = poolWith(() => reject404, stdioServer);
    await pool.call("s", "/w", "t", {}, replaySafe);
    expect(made).toHaveLength(1);
    expect(disconnected(pool)).toEqual([]);
    await pool.close();
  });
});

describe("createMcpPool over a url connection that reports an unasked close", () => {
  /** A first connection that reports its own close under the call and then rejects. */
  function closedUnderCall(answer: () => Promise<never>, dispatches: number[] = []): PoolRecord {
    const made: FakeConnection[] = [];
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry,
      connectServer: async (args) => {
        const index = made.length;
        const fake = fakeConnection(args, {
          callTool:
            index === 0
              ? async () => {
                  dispatches.push(0);
                  fake.exit("the server connection closed");
                  return await answer();
                }
              : async () => {
                  dispatches.push(1);
                  return okResult;
                },
        });
        made.push(fake);
        return fake.connection;
      },
    });
    return { pool, made };
  }

  test("a replay-safe call returns the replacement connection's result", async () => {
    const { pool, made } = closedUnderCall(async () => {
      throw new Error("connection closed");
    });
    expect(await pool.call("s", "/w", "t", {}, replaySafe)).toEqual(okResult);
    expect(made).toHaveLength(2);
    await pool.close();
  });

  test("an at-most-once call is answered as an error without being sent again", async () => {
    const dispatches: number[] = [];
    const { pool, made } = closedUnderCall(async () => {
      throw new Error("connection closed");
    }, dispatches);
    const answer = await pool.call("s", "/w", "t", {}, atMostOnce);
    expect(answer.isError).toBe(true);
    expect(answer.content).toContain("connection closed");
    expect(dispatches).toEqual([0]);
    expect(made).toHaveLength(1);
    await pool.close();
  });

  test("a real url transport that closes unasked records one disconnected event naming the connection", async () => {
    fixture = await httpServer();
    const probe = transportProbe();
    _mcpTransportDeps.create = probe.create;
    const pool = createMcpPool({ servers: { s: { ...urlServer, url: fixture.url } }, retry });
    expect((await pool.listTools("s", "/w")).map((tool) => tool.name)).toEqual(["echo"]);
    probe.closeUnasked();
    const events = disconnected(pool);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.serverId).toBe("s");
    expect(event?.workdir).toBe("/w");
    expect(event?.kind === "disconnected" && event.reason).toBe("the server connection closed");
    await pool.close();
  });
});
