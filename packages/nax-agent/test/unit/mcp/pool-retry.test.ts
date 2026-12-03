import { describe, expect, test } from "bun:test";
import { type AgentLogger, setAgentLogger } from "#src/infra/agent-logger";
import type { McpServerConfig } from "#src/mcp/config-types";
import { createMcpPool, MCP_MAX_RECONNECTS } from "#src/mcp/pool";
import type { McpServerConnection } from "#src/mcp/server-types";
import { type ConnectArgs, type FakeConnection, fakeConnection, stdioServer } from "#test/helpers/mcp-pool-fakes";

const retry = { maxAttempts: 3, baseDelayMs: 1 };

function pidRegistry() {
  const registered: number[] = [];
  const unregistered: number[] = [];
  return {
    registered,
    unregistered,
    registry: {
      register: async (pid: number) => void registered.push(pid),
      unregister: async (pid: number) => void unregistered.push(pid),
    },
  };
}

describe("createMcpPool connect retry", () => {
  test("retries a failing connect up to maxAttempts, then degrades to an empty tool list", async () => {
    let attempts = 0;
    const secret: McpServerConfig = {
      ...stdioServer,
      command: undefined,
      url: "https://mcp.example.test/m?k=sekret99",
    };
    const pool = createMcpPool({
      servers: { s: secret },
      retry,
      connectServer: async () => {
        attempts++;
        throw new Error("down: sekret99");
      },
    });
    expect(await pool.listTools("s", "/w")).toEqual([]);
    expect(await pool.listTools("s", "/w")).toEqual([]);
    expect(attempts).toBe(3);
    const failures = pool.events().filter((e) => e.kind === "connect-failed");
    expect(failures.map((e) => (e.kind === "connect-failed" ? e.attempt : 0))).toEqual([1, 2, 3]);
    expect(JSON.stringify(pool.events())).not.toContain("sekret99");
    await pool.close();
  });

  test("a later attempt that succeeds yields the tools and a connected event", async () => {
    let attempts = 0;
    const warnings: string[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_s, message) => void warnings.push(message),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    try {
      const pool = createMcpPool({
        servers: { s: stdioServer },
        retry,
        connectServer: async (args) => {
          attempts++;
          if (attempts < 3) throw new Error("not yet");
          return fakeConnection(args, { pid: 9 }).connection;
        },
      });
      expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["t"]);
      expect(pool.events().map((e) => e.kind)).toEqual(["connect-failed", "connect-failed", "connected"]);
      expect(warnings).toEqual(["[pool] s connect failed", "[pool] s connect failed"]);
      await pool.close();
    } finally {
      setAgentLogger(null);
    }
  });

  test("an unknown or disabled server has no tools and never connects", async () => {
    let attempts = 0;
    const pool = createMcpPool({
      servers: { off: { ...stdioServer, enabled: false } },
      retry,
      connectServer: async (args) => {
        attempts++;
        return fakeConnection(args).connection;
      },
    });
    expect(await pool.listTools("off", "/w")).toEqual([]);
    expect(await pool.listTools("missing", "/w")).toEqual([]);
    expect(attempts).toBe(0);
    await pool.close();
  });

  test("a connection whose listTools fails is closed and its pid unregistered", async () => {
    const pids = pidRegistry();
    const made: FakeConnection[] = [];
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry: { maxAttempts: 1, baseDelayMs: 1 },
      pidRegistry: pids.registry,
      connectServer: async (args: ConnectArgs) => {
        args.onSpawn?.(77);
        const fake = fakeConnection(args, { pid: 77 });
        made.push(fake);
        const broken: McpServerConnection = {
          ...fake.connection,
          listTools: async () => {
            throw new Error("tools/list failed");
          },
        };
        return broken;
      },
    });
    expect(await pool.listTools("s", "/w")).toEqual([]);
    expect(pids.registered).toEqual([77]);
    expect(pids.unregistered).toEqual([77]);
    await pool.close();
  });
});

describe("createMcpPool pid registry and close", () => {
  test("registers the spawned pid and unregisters it on close, closing the connection", async () => {
    const pids = pidRegistry();
    const made: FakeConnection[] = [];
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      pidRegistry: pids.registry,
      connectServer: async (args) => {
        args.onSpawn?.(1234);
        const fake = fakeConnection(args, { pid: 1234 });
        made.push(fake);
        return fake.connection;
      },
    });
    await pool.listTools("s", "/w");
    expect(pids.registered).toEqual([1234]);
    expect(pids.unregistered).toEqual([]);
    await pool.close();
    await pool.close();
    expect(pids.unregistered).toEqual([1234]);
    expect(made[0]?.closeCalls()).toBe(1);
    expect(pool.events().map((e) => e.kind)).toEqual(["connected", "closed"]);
    expect(await pool.listTools("s", "/w")).toEqual([]);
  });

  test("a connection that exits is evicted, reaped, unregistered and replaced on the next use", async () => {
    const pids = pidRegistry();
    const made: FakeConnection[] = [];
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      pidRegistry: pids.registry,
      connectServer: async (args) => {
        args.onSpawn?.(10 + made.length);
        const fake = fakeConnection(args, { pid: 10 + made.length });
        made.push(fake);
        return fake.connection;
      },
    });
    await pool.listTools("s", "/w");
    made[0]?.exit("exit code 1");
    await pool.listTools("s", "/w");
    expect(made).toHaveLength(2);
    expect(made[0]?.closeCalls()).toBe(1);
    expect(pids.unregistered).toEqual([10]);
    const disconnected = pool.events().find((e) => e.kind === "disconnected");
    expect(disconnected?.kind === "disconnected" && disconnected.reconnect).toBe(true);
    await pool.close();
  });

  test("a pid registry that rejects never breaks connect, eviction or close", async () => {
    const made: FakeConnection[] = [];
    const failing = {
      register: async (_pid: number) => {
        throw new Error("register down");
      },
      unregister: async (_pid: number) => {
        throw new Error("unregister down");
      },
    };
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      pidRegistry: failing,
      connectServer: async (args) => {
        args.onSpawn?.(5);
        const fake = fakeConnection(args, { pid: 5 });
        made.push(fake);
        return fake.connection;
      },
    });
    expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["t"]);
    made[0]?.exit("gone");
    expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["t"]);
    await pool.close();
    expect(made).toHaveLength(2);
  });

  test("instructions come from the live connection", async () => {
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) => fakeConnection(args, { instructions: "be careful" }).connection,
    });
    expect(await pool.instructions?.("s", "/w")).toBe("be careful");
    expect(await pool.instructions?.("missing", "/w")).toBeUndefined();
    await pool.close();
  });
});

describe("createMcpPool reconnect budget", () => {
  test("a server that exits every time is pinned unavailable after its reconnect budget", async () => {
    let connects = 0;
    const pool = createMcpPool({
      servers: { s: stdioServer },
      retry,
      connectServer: async (args) => {
        connects++;
        return fakeConnection(args, { exitOnListen: "flapping" }).connection;
      },
    });
    for (let i = 0; i < MCP_MAX_RECONNECTS + 3; i++) await pool.listTools("s", "/w");
    expect(connects).toBe(1 + MCP_MAX_RECONNECTS);
    const flags = pool.events().flatMap((e) => (e.kind === "disconnected" ? [e.reconnect] : []));
    expect(flags).toEqual([true, true, true, false]);
    const answer = await pool.call("s", "/w", "t", {}, { timeoutMs: 100, maxBytes: 100 });
    expect(answer.isError).toBe(true);
    expect(answer.dispatch).toBe("never");
    expect(answer.content).toBe('MCP server "s" is unavailable; its tools cannot be called for this hop.');
    await pool.close();
  });
});
