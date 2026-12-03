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
