import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { createMcpPool } from "#src/mcp/pool";
import type { connectMcpServer } from "#src/mcp/server-connect";
import type { McpServerConnection } from "#src/mcp/server-types";

type ConnectArgs = Parameters<typeof connectMcpServer>[0];

const stdio: McpServerConfig = { command: "fake", args: [], env: {}, stages: ["*"], timeoutMs: 1000, enabled: true };
const http: McpServerConfig = {
  url: "https://mcp.example.test/mcp",
  headers: {},
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

function fakeConnection(serverId: string, workdir: string): McpServerConnection {
  return {
    serverId,
    workdir,
    pid: null,
    listTools: async () => [{ name: "t", description: "d", inputSchema: { type: "object" } }],
    callTool: async () => ({ content: "ok", isError: false, bytesPreTruncation: 2 }),
    onClose: () => {},
    close: async () => {},
  };
}

function recordingConnector() {
  const calls: ConnectArgs[] = [];
  const connectServer = async (args: ConnectArgs): Promise<McpServerConnection> => {
    calls.push(args);
    return fakeConnection(args.serverId, args.workdir);
  };
  return { calls, connectServer };
}

describe("createMcpPool beforeConnect", () => {
  test("is awaited once per (server, workdir) open, with the workdir", async () => {
    const seen: string[] = [];
    const { connectServer } = recordingConnector();
    const pool = createMcpPool({
      servers: { s: stdio },
      connectServer,
      beforeConnect: async (workdir) => void seen.push(workdir),
    });
    await pool.listTools("s", "/repo/a");
    await pool.listTools("s", "/repo/a");
    await pool.listTools("s", "/repo/b");
    expect(seen).toEqual(["/repo/a", "/repo/b"]);
    await pool.close();
  });

  test("a rejection propagates from listTools and nothing connects", async () => {
    const { calls, connectServer } = recordingConnector();
    const pool = createMcpPool({
      servers: { s: stdio },
      connectServer,
      beforeConnect: async () => {
        throw new Error("folder not trusted");
      },
    });
    await expect(pool.listTools("s", "/repo")).rejects.toThrow("folder not trusted");
    expect(calls).toEqual([]);
    await pool.close();
  });

  test("retries the trust gate after it rejects once", async () => {
    let gateCalls = 0;
    const { calls, connectServer } = recordingConnector();
    const pool = createMcpPool({
      servers: { s: stdio },
      connectServer,
      beforeConnect: async () => {
        gateCalls++;
        if (gateCalls === 1) throw new Error("not trusted yet");
      },
    });
    await expect(pool.listTools("s", "/repo")).rejects.toThrow("not trusted yet");
    expect(await pool.listTools("s", "/repo")).toEqual([
      { name: "t", description: "d", inputSchema: { type: "object" } },
    ]);
    expect(gateCalls).toBe(2);
    expect(calls).toHaveLength(1);
    await pool.close();
  });

  test("asks the gate again after each sequential rejection", async () => {
    let gateCalls = 0;
    const pool = createMcpPool({
      servers: { s: stdio },
      beforeConnect: async () => {
        gateCalls++;
        throw new Error(`rejected ${gateCalls}`);
      },
    });
    await expect(pool.listTools("s", "/repo")).rejects.toThrow("rejected 1");
    await expect(pool.listTools("s", "/repo")).rejects.toThrow("rejected 2");
    expect(gateCalls).toBe(2);
    await pool.close();
  });

  test("shares one rejection among concurrent callers", async () => {
    let gateCalls = 0;
    const pool = createMcpPool({
      servers: { s: stdio },
      beforeConnect: async () => {
        gateCalls++;
        throw new Error("not trusted");
      },
    });
    const results = await Promise.allSettled([pool.listTools("s", "/repo"), pool.listTools("s", "/repo")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(results.map((result) => (result.status === "rejected" ? result.reason.message : ""))).toEqual([
      "not trusted",
      "not trusted",
    ]);
    expect(gateCalls).toBe(1);
    await pool.close();
  });

  test("a rejection for one workdir preserves another workdir's connection", async () => {
    let rejected = false;
    const { calls, connectServer } = recordingConnector();
    const pool = createMcpPool({
      servers: { s: stdio },
      connectServer,
      beforeConnect: async (workdir) => {
        if (workdir === "/repo/a" && !rejected) {
          rejected = true;
          throw new Error("not trusted");
        }
      },
    });
    await pool.listTools("s", "/repo/b");
    await expect(pool.listTools("s", "/repo/a")).rejects.toThrow("not trusted");
    await pool.listTools("s", "/repo/b");
    expect(calls.map((call) => call.workdir)).toEqual(["/repo/b"]);
    await pool.close();
  });

  test("keeps a failed connection cached after the trust gate resolves", async () => {
    let connectCalls = 0;
    const pool = createMcpPool({
      servers: { s: stdio },
      retry: { maxAttempts: 1, baseDelayMs: 0 },
      connectServer: async () => {
        connectCalls++;
        throw new Error("connect failed");
      },
      beforeConnect: async () => {},
    });
    await pool.listTools("s", "/repo");
    await pool.listTools("s", "/repo");
    expect(connectCalls).toBe(1);
    await pool.close();
  });
});

describe("createMcpPool fetch", () => {
  test("is passed to an http server's connect and not to a stdio server's", async () => {
    const { calls, connectServer } = recordingConnector();
    const guarded: typeof fetch = Object.assign(async () => new Response(null, { status: 204 }), {
      preconnect: fetch.preconnect,
    });
    const pool = createMcpPool({ servers: { h: http, s: stdio }, connectServer, fetch: guarded });
    await pool.listTools("h", "/repo");
    await pool.listTools("s", "/repo");
    expect(calls.find((c) => c.serverId === "h")?.fetch).toBe(guarded);
    expect(calls.find((c) => c.serverId === "s")?.fetch).toBeUndefined();
    await pool.close();
  });

  test("clientName reaches the connect call", async () => {
    const { calls, connectServer } = recordingConnector();
    const pool = createMcpPool({ servers: { s: stdio }, connectServer, clientName: "koda-runner" });
    await pool.listTools("s", "/repo");
    expect(calls[0]?.clientName).toBe("koda-runner");
    await pool.close();
  });
});
