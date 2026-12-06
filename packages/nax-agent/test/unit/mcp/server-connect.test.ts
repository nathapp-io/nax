import { describe, expect, test } from "bun:test";
import { McpConnectError } from "#src/mcp/errors";
import { connectMcpServer } from "#src/mcp/server-connect";
import type { ConnectMcpOptions, McpCallOptions, McpConnection, McpTransportConfig } from "#src/mcp/types";

interface Seen {
  config?: McpTransportConfig;
  opts?: ConnectMcpOptions;
  callName?: string;
  callOpts?: McpCallOptions;
  closes: number;
}

function sharedConnection(seen: Seen, over: { text?: string; instructions?: string } = {}): McpConnection {
  const listeners: ((reason: string) => void)[] = [];
  return {
    kind: "stdio",
    pid: 4242,
    tools: [{ name: "t", description: "d", inputSchema: { type: "object" } }],
    ...(over.instructions === undefined ? {} : { instructions: over.instructions }),
    call: async (name, _input, callOpts) => {
      seen.callName = name;
      seen.callOpts = callOpts;
      const text = over.text ?? "hello";
      return { text, isError: true, bytesBeforeCap: Buffer.byteLength(text, "utf8") };
    },
    onClose: (listener) => {
      listeners.push(listener);
      listener("gone");
    },
    close: async () => {
      seen.closes++;
    },
  };
}

function fakeConnect(seen: Seen, over: { text?: string; instructions?: string } = {}) {
  return async (config: McpTransportConfig, opts: ConnectMcpOptions): Promise<McpConnection> => {
    seen.config = config;
    seen.opts = opts;
    return sharedConnection(seen, over);
  };
}

const callOpts = { timeoutMs: 5000, maxBytes: 1000 };

describe("connectMcpServer transport config", () => {
  test("builds a stdio config from command, args, env and workdir", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      { serverId: "s", workdir: "/w", command: "run-it", args: ["-a"], env: { K: "v" }, connectTimeoutMs: 77 },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config).toEqual({ kind: "stdio", command: "run-it", args: ["-a"], env: { K: "v" }, cwd: "/w" });
    expect(seen.opts?.timeoutMs).toBe(77);
    expect(seen.opts?.clientInfo).toEqual({ name: "nax-agent", version: "1" });
  });

  test("builds an http config and passes fetch only for http", async () => {
    const guarded: typeof fetch = Object.assign(async () => new Response(null, { status: 204 }), {
      preconnect: fetch.preconnect,
    });
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      {
        serverId: "h",
        workdir: "/w",
        url: "https://mcp.example.test/mcp",
        headers: { A: "b" },
        args: [],
        env: {},
        connectTimeoutMs: 1,
        fetch: guarded,
        clientName: "koda",
      },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config).toEqual({
      kind: "http",
      url: "https://mcp.example.test/mcp",
      headers: { A: "b" },
      fetch: guarded,
    });
    expect(seen.opts?.clientInfo.name).toBe("koda");

    const stdioSeen: Seen = { closes: 0 };
    await connectMcpServer(
      { serverId: "s", workdir: "/w", command: "c", args: [], env: {}, connectTimeoutMs: 1, fetch: guarded },
      { connect: fakeConnect(stdioSeen) },
    );
    expect(stdioSeen.config?.kind).toBe("stdio");
    expect(stdioSeen.config && "fetch" in stdioSeen.config).toBe(false);
  });

  test("an http config without headers or fetch gets empty headers and no fetch key", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      { serverId: "h", workdir: "/w", url: "https://mcp.example.test/mcp", args: [], env: {}, connectTimeoutMs: 1 },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config).toEqual({ kind: "http", url: "https://mcp.example.test/mcp", headers: {} });
  });

  test("neither command nor url is a connect error", async () => {
    const seen: Seen = { closes: 0 };
    const attempt = connectMcpServer(
      { serverId: "s", workdir: "/w", args: [], env: {}, connectTimeoutMs: 1 },
      { connect: fakeConnect(seen) },
    );
    await expect(attempt).rejects.toThrow('MCP server "s" sets neither command nor url');
    expect(seen.config).toBeUndefined();
  });

  test("forwards the signal and onSpawn", async () => {
    const seen: Seen = { closes: 0 };
    const controller = new AbortController();
    const onSpawn = (_pid: number): void => {};
    await connectMcpServer(
      {
        serverId: "s",
        workdir: "/w",
        command: "c",
        args: [],
        env: {},
        connectTimeoutMs: 1,
        signal: controller.signal,
        onSpawn,
      },
      { connect: fakeConnect(seen) },
    );
    expect(seen.opts?.signal).toBe(controller.signal);
    expect(seen.opts?.onSpawn).toBe(onSpawn);
  });
});

describe("connectMcpServer transport selection", () => {
  const guarded: typeof fetch = Object.assign(async () => new Response(null, { status: 204 }), {
    preconnect: fetch.preconnect,
  });

  test("a url server with transport sse builds an sse config with the given url and headers", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      {
        serverId: "s",
        workdir: "/w",
        url: "https://mcp.example.test/sse",
        transport: "sse",
        headers: { Authorization: "Bearer t" },
        args: [],
        env: {},
        connectTimeoutMs: 1,
      },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config).toEqual({
      kind: "sse",
      url: "https://mcp.example.test/sse",
      headers: { Authorization: "Bearer t" },
    });
  });

  test("a url server with no transport builds an http config", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      { serverId: "s", workdir: "/w", url: "https://mcp.example.test/mcp", args: [], env: {}, connectTimeoutMs: 1 },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config?.kind).toBe("http");
    expect(seen.config).toEqual({ kind: "http", url: "https://mcp.example.test/mcp", headers: {} });
  });

  test("a url server with transport http builds an http config", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      {
        serverId: "s",
        workdir: "/w",
        url: "https://mcp.example.test/mcp",
        transport: "http",
        args: [],
        env: {},
        connectTimeoutMs: 1,
      },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config?.kind).toBe("http");
    expect(seen.config).toEqual({ kind: "http", url: "https://mcp.example.test/mcp", headers: {} });
  });

  test("a url server with transport sse carries the fetch through to the sse config", async () => {
    const seen: Seen = { closes: 0 };
    await connectMcpServer(
      {
        serverId: "s",
        workdir: "/w",
        url: "https://mcp.example.test/sse",
        transport: "sse",
        args: [],
        env: {},
        connectTimeoutMs: 1,
        fetch: guarded,
      },
      { connect: fakeConnect(seen) },
    );
    expect(seen.config?.kind).toBe("sse");
    expect(seen.config).toEqual({
      kind: "sse",
      url: "https://mcp.example.test/sse",
      headers: {},
      fetch: guarded,
    });
  });
});

describe("connectMcpServer failure", () => {
  test("a rejecting connect is wrapped in an McpConnectError naming the server", async () => {
    const attempt = connectMcpServer(
      { serverId: "s", workdir: "/w", command: "c", args: [], env: {}, connectTimeoutMs: 1 },
      {
        connect: async () => {
          throw new Error("boom");
        },
      },
    );
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.code).toBe("MCP_CONNECT_FAILED");
    expect(error.message).toBe('MCP server "s" failed to connect: Error: boom');
  });

  // #3122: hosts show this message to readers on other machines, so the local directory stays out of it and is
  // carried as structured context for local logs instead.
  for (const transport of ["stdio", "http"] as const) {
    test(`a ${transport} connect failure keeps the workdir out of the message and in the context`, async () => {
      const workdir = "/home/someone/runner/threads/t1/scratch";
      const base = { serverId: "s", workdir, args: [], env: {}, connectTimeoutMs: 1 };
      const args = transport === "stdio" ? { ...base, command: "c" } : { ...base, url: "https://mcp.example.test/mcp" };
      const error = await connectMcpServer(args, {
        connect: async () => {
          throw new Error("boom");
        },
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpConnectError);
      if (!(error instanceof McpConnectError)) return;
      expect(error.message).not.toContain(workdir);
      expect(error.context).toMatchObject({ stage: "tools", workdir });
    });
  }
});

describe("connectMcpServer connection", () => {
  const connect = async (seen: Seen, over: { text?: string; instructions?: string } = {}) =>
    connectMcpServer(
      { serverId: "s", workdir: "/w", command: "c", args: [], env: {}, connectTimeoutMs: 1 },
      { connect: fakeConnect(seen, over) },
    );

  test("exposes identity, pid, instructions and the discovered tools", async () => {
    const connection = await connect({ closes: 0 }, { instructions: "use me" });
    expect(connection.serverId).toBe("s");
    expect(connection.workdir).toBe("/w");
    expect(connection.pid).toBe(4242);
    expect(connection.instructions).toBe("use me");
    expect((await connection.listTools()).map((t) => t.name)).toEqual(["t"]);
  });

  test("omits instructions when the server sent none", async () => {
    const connection = await connect({ closes: 0 });
    expect("instructions" in connection).toBe(false);
  });

  test("callTool passes the budget through and reports the pre-truncation size", async () => {
    const seen: Seen = { closes: 0 };
    const connection = await connect(seen);
    const result = await connection.callTool("echo", {}, callOpts);
    expect(result).toEqual({ content: "hello", isError: true, bytesPreTruncation: 5 });
    expect(seen.callName).toBe("echo");
    expect(seen.callOpts?.timeoutMs).toBe(5000);
    expect(seen.callOpts?.maxBytes).toBe(1000);
    expect(seen.callOpts?.signal.aborted).toBe(false);
  });

  test("callTool cuts the text to maxBytes on a character boundary", async () => {
    const connection = await connect({ closes: 0 }, { text: "aaéé" });
    const result = await connection.callTool("echo", {}, { timeoutMs: 5000, maxBytes: 3 });
    expect(result.content).toBe("aa");
    expect(result.bytesPreTruncation).toBe(6);
  });

  test("onClose reaches the shared layer and close closes it", async () => {
    const seen: Seen = { closes: 0 };
    const connection = await connect(seen);
    const reasons: string[] = [];
    connection.onClose((reason) => void reasons.push(reason));
    expect(reasons).toEqual(["gone"]);
    await connection.close();
    expect(seen.closes).toBe(1);
  });
});
