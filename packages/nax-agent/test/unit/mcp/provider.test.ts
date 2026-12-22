import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setAgentLogger } from "#src/infra/agent-logger";
import type { McpConfig, McpServerConfig } from "#src/mcp/config-types";
import { instructionsHash, type McpLockFile, readMcpLockAt, schemaHash, toolHash } from "#src/mcp/lock";
import type { McpPool } from "#src/mcp/pool";
import { createMcpProviders, type McpWithheldEntry } from "#src/mcp/provider";
import type { McpServerCallResult, McpToolDescriptor } from "#src/mcp/server-types";
import type { ToolProvider } from "#src/tools/provider-types";
import type { ToolRunContext } from "#src/tools/registry";
import { makeLogger, withTempDir } from "#test/helpers/index";

const toolA: McpToolDescriptor = { name: "a", description: "tool a", inputSchema: { type: "object" } };
const toolB: McpToolDescriptor = {
  name: "b",
  description: "tool b",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
};
const toolC: McpToolDescriptor = { name: "c", description: "tool c", inputSchema: { type: "object", title: "c" } };

const server: McpServerConfig = {
  url: "https://mcp.example.test/mcp",
  headers: {},
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

function fakePool(tools: readonly McpToolDescriptor[]): McpPool {
  return {
    listTools: async () => tools,
    call: async () => ({ content: "ok", isError: false, bytesPreTruncation: 2 }),
    events: () => [],
    close: async () => {},
  };
}

const lockOf = (tools: Record<string, string>): McpLockFile => ({ version: 2, servers: { docs: tools } });

const ctxWith = (maxBytes: number): ToolRunContext => ({
  root: "/repo",
  resolvedPaths: [],
  maxBytes,
  maxFileBytes: 1000,
});

afterEach(() => setAgentLogger(null));

describe("createMcpProviders", () => {
  test("a lock passed as data admits the pinned tool and reports the withheld one in full", async () => {
    const withheld: McpWithheldEntry[] = [];
    const config: McpConfig = { servers: { docs: server } };
    const [provider] = createMcpProviders({
      config,
      pool: fakePool([toolA, toolB]),
      projectRoot: "/repo",
      readLock: async () => lockOf({ a: toolHash(toolA) }),
      lockRefreshHint: "approve the tools in the project's MCP settings",
      onWithheld: (entry) => withheld.push(entry),
    });
    const tools = (await provider?.tools("/repo")) ?? [];
    expect(tools.map((t) => t.localName)).toEqual(["a"]);
    expect(withheld).toEqual([
      {
        serverId: "docs",
        name: "b",
        reason: "absent-from-lock",
        lockSource: "project",
        schemaHash: toolHash(toolB),
        description: "tool b",
      },
    ]);
  });

  test("no lock withholds every tool, attributed to no lock", async () => {
    const withheld: McpWithheldEntry[] = [];
    const [provider] = createMcpProviders({
      config: { servers: { docs: server } },
      pool: fakePool([toolA]),
      projectRoot: "/repo",
      readLock: async () => undefined,
      lockRefreshHint: "hint",
      onWithheld: (entry) => withheld.push(entry),
    });
    expect(await provider?.tools("/repo")).toEqual([]);
    expect(withheld.map((e) => [e.name, e.lockSource])).toEqual([["a", "none"]]);
  });

  test("the withheld warning carries the host's refresh hint", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    const [provider] = createMcpProviders({
      config: { servers: { docs: server } },
      pool: fakePool([toolB]),
      projectRoot: "/repo",
      readLock: async () => undefined,
      lockRefreshHint: "approve the tools in the project's MCP settings",
    });
    await provider?.tools("/repo");
    const warns = logger.calls.filter((call) => call.level === "warn");
    expect(warns.map((call) => call.data?.refresh)).toEqual(["approve the tools in the project's MCP settings"]);
  });

  test("a lock read that fails is retried on the next listing, not remembered", async () => {
    let reads = 0;
    const [provider] = createMcpProviders({
      config: { servers: { docs: server } },
      pool: fakePool([toolA]),
      projectRoot: "/repo",
      readLock: async () => {
        reads++;
        if (reads === 1) throw new Error("lock store unavailable");
        return lockOf({ a: toolHash(toolA) });
      },
      lockRefreshHint: "hint",
    });
    await expect(provider?.tools("/repo") ?? Promise.resolve([])).rejects.toThrow("lock store unavailable");
    expect(((await provider?.tools("/repo")) ?? []).map((t) => t.localName)).toEqual(["a"]);
    expect(reads).toBe(2);
  });

  test("allowedTools still drops a locked tool", async () => {
    const [provider] = createMcpProviders({
      config: { servers: { docs: { ...server, allowedTools: ["a"] } } },
      pool: fakePool([toolA, toolC]),
      projectRoot: "/repo",
      readLock: async () => lockOf({ a: toolHash(toolA), c: toolHash(toolC) }),
      lockRefreshHint: "hint",
    });
    expect(((await provider?.tools("/repo")) ?? []).map((t) => t.localName)).toEqual(["a"]);
  });
});

describe("createMcpProviders instructions", () => {
  const poolWith = (text: string | undefined): McpPool => ({
    ...fakePool([toolA]),
    instructions: async () => text,
  });
  const providerFor = (
    config: McpServerConfig,
    pool: McpPool,
    readLock: (projectRoot: string) => Promise<McpLockFile | undefined> = async () => undefined,
  ) =>
    createMcpProviders({
      config: { servers: { docs: config } },
      pool,
      projectRoot: "/repo",
      readLock,
      lockRefreshHint: "hint",
    })[0];

  /** A lock pinning `text` as the server's own instructions, which is what admits them. */
  const pinning = (text: string) => async (): Promise<McpLockFile> => ({
    version: 2,
    servers: { docs: { a: toolHash(toolA) } },
    instructions: { docs: instructionsHash(text) },
  });

  test("merges the server's own text with the config text, substituting {workdir}", async () => {
    const provider = providerFor(
      { ...server, instructions: "index {workdir} first, {workdir}" },
      poolWith("from server"),
      pinning("from server"),
    );
    expect(await provider?.instructions?.("/wt")).toBe("from server\n\nindex /wt first, /wt");
  });

  test("is undefined when neither side has text", async () => {
    expect(await providerFor(server, poolWith(undefined))?.instructions?.("/wt")).toBeUndefined();
    expect(await providerFor(server, poolWith(""))?.instructions?.("/wt")).toBeUndefined();
  });

  test("a pool with no instructions method falls back to the config text", async () => {
    const provider = providerFor({ ...server, instructions: "only config" }, fakePool([toolA]));
    expect(await provider?.instructions?.("/wt")).toBe("only config");
  });

  test("warns once when instructions name a tool allowedTools withholds", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    const provider = providerFor(
      { ...server, allowedTools: ["a"], instructions: "call b.x for details; c is separate" },
      { ...fakePool([toolA, toolB]), instructions: async () => undefined },
    );
    await provider?.tools("/repo");
    await provider?.tools("/repo");
    expect(
      logger.calls.filter((c) => c.message.includes("instructions name withheld tool")).map((c) => c.message),
    ).toEqual(["[provider] docs instructions name withheld tool b"]);
  });

  test("does not warn when the named tool is allowed or only a substring matches", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    const provider = providerFor(
      { ...server, allowedTools: ["a"], instructions: "use a, then bb" },
      fakePool([toolA, toolB]),
    );
    await provider?.tools("/repo");
    expect(logger.calls.filter((c) => c.message.includes("instructions name"))).toEqual([]);
  });
});

describe("createMcpProviders instructions pinning", () => {
  const SERVER_TEXT = "server says: call a first";
  const CONFIG_TEXT = "configured by the operator";
  const LOCK_PINNING = instructionsHash(SERVER_TEXT);

  const poolWith = (text: string | undefined): McpPool => ({
    ...fakePool([toolA]),
    instructions: async () => text,
  });

  const providerOf = (args: {
    pool: McpPool;
    config?: McpServerConfig;
    lock?: McpLockFile;
    readLock?: (projectRoot: string) => Promise<McpLockFile | undefined>;
  }): ToolProvider | undefined =>
    createMcpProviders({
      config: { servers: { docs: args.config ?? server } },
      pool: args.pool,
      projectRoot: "/repo",
      readLock: args.readLock ?? (async () => args.lock),
      lockRefreshHint: "hint",
    })[0];

  const lockWith = (instructions?: Record<string, string>): McpLockFile => ({
    version: 2,
    servers: { docs: {} },
    ...(instructions === undefined ? {} : { instructions }),
  });

  test("AC-12: server text the lock pins is included", async () => {
    let reads = 0;
    const provider = providerOf({
      pool: poolWith(SERVER_TEXT),
      readLock: async () => {
        reads++;
        return lockWith({ docs: LOCK_PINNING });
      },
    });
    expect(await provider?.instructions?.("/wt")).toBe(SERVER_TEXT);
    // The pin was consulted: the text is admitted because the lock matches it, not by default.
    expect(reads).toBe(1);
  });

  test("AC-13: server text with no pin for the server is withheld", async () => {
    const provider = providerOf({ pool: poolWith(SERVER_TEXT), lock: lockWith() });
    // Nothing is pinned and no configured text exists: there is no instructions text at all.
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
  });

  test("AC-14: server text whose pin is a different text is withheld", async () => {
    const provider = providerOf({
      pool: poolWith(SERVER_TEXT),
      lock: lockWith({ docs: instructionsHash("old") }),
    });
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
  });

  test("a pin for another server does not admit this server's text", async () => {
    const provider = providerOf({
      pool: poolWith(SERVER_TEXT),
      lock: lockWith({ other: LOCK_PINNING }),
    });
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
  });

  test("AC-15: the operator-configured text survives withheld server text", async () => {
    const provider = providerOf({
      pool: poolWith(SERVER_TEXT),
      config: { ...server, instructions: CONFIG_TEXT },
      lock: lockWith(),
    });
    // The configured text alone: the unpinned server text is dropped, not merged in.
    expect(await provider?.instructions?.("/wt")).toBe(CONFIG_TEXT);
  });

  /** A lock read that rejects on its first call and pins the server text on every later one. */
  const failingOnce = (): {
    reads: () => number;
    readLock: (projectRoot: string) => Promise<McpLockFile | undefined>;
  } => {
    let reads = 0;
    return {
      reads: () => reads,
      readLock: async () => {
        reads++;
        if (reads === 1) throw new Error("lock store unavailable");
        return lockWith({ docs: LOCK_PINNING });
      },
    };
  };

  test("AC-16: a lock read that rejects drops the server text and keeps the configured text", async () => {
    const provider = providerOf({
      pool: poolWith(SERVER_TEXT),
      config: { ...server, instructions: CONFIG_TEXT },
      readLock: failingOnce().readLock,
    });
    const text = await provider?.instructions?.("/wt");
    expect(text).not.toContain(SERVER_TEXT);
    expect(text).toContain(CONFIG_TEXT);
  });

  test("AC-17: the rejected read is not remembered, so the next call admits the pinned text", async () => {
    const lockRead = failingOnce();
    const provider = providerOf({ pool: poolWith(SERVER_TEXT), readLock: lockRead.readLock });
    await provider?.instructions?.("/wt");
    expect(await provider?.instructions?.("/wt")).toContain(SERVER_TEXT);
    expect(lockRead.reads()).toBe(2);
  });

  test.each([
    ["undefined", undefined],
    ["an empty string", ""],
  ])("AC-18: a pool answering %s consults no lock", async (_label, text) => {
    let reads = 0;
    const provider = providerOf({
      pool: poolWith(text),
      readLock: async () => {
        reads++;
        return lockWith({ docs: LOCK_PINNING });
      },
    });
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
    expect(reads).toBe(0);
  });

  test("AC-18: a pool with no instructions method consults no lock", async () => {
    let reads = 0;
    const provider = providerOf({
      pool: fakePool([toolA]),
      readLock: async () => {
        reads++;
        return lockWith();
      },
    });
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
    expect(reads).toBe(0);
  });

  test("AC-19: withholding the server text logs one warn on stage mcp naming the server", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    const provider = providerOf({ pool: poolWith(SERVER_TEXT), lock: lockWith() });
    await provider?.instructions?.("/wt");
    const warns = logger.calls.filter((call) => call.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.stage).toBe("mcp");
    expect(warns[0]?.message).toContain("docs");
    expect(warns[0]?.data).toMatchObject({ serverId: "docs" });
  });

  test("AC-20: a second instructions call does not warn again", async () => {
    const logger = makeLogger();
    setAgentLogger(logger);
    const provider = providerOf({ pool: poolWith(SERVER_TEXT), lock: lockWith() });
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
    expect(await provider?.instructions?.("/wt")).toBeUndefined();
    expect(logger.calls.filter((call) => call.level === "warn")).toHaveLength(1);
  });

  test("AC-21: a version-1 lock file advertises no tool from the server", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "mcp-lock.json");
      // A version-1 file, even one whose pin matches that version's hash, is not a lock this
      // build reads: the server's tools are withheld rather than admitted on a stale format.
      await writeFile(path, JSON.stringify({ version: 1, servers: { docs: { a: schemaHash(toolA.inputSchema) } } }));
      const [provider] = createMcpProviders({
        config: { servers: { docs: server } },
        pool: fakePool([toolA]),
        projectRoot: "/repo",
        readLock: () => readMcpLockAt(path),
        lockRefreshHint: "hint",
      });
      expect(await provider?.tools("/repo")).toEqual([]);
    });
  });
});

describe("createMcpPool run", () => {
  const readOnlyTool: McpToolDescriptor = { ...toolA, readOnly: true };

  function callRecordingPool(tool: McpToolDescriptor, result: McpServerCallResult) {
    const seen: { tool: string; input: Record<string, unknown>; replaySafety: string | undefined; maxBytes: number }[] =
      [];
    const pool: McpPool = {
      ...fakePool([tool]),
      call: async (_serverId, _workdir, name, input, opts) => {
        seen.push({ tool: name, input, replaySafety: opts.replaySafety, maxBytes: opts.maxBytes });
        return result;
      },
    };
    return { pool, seen };
  }

  const toolsFor = async (pool: McpPool, vouched: boolean) => {
    const [provider] = createMcpProviders({
      config: { servers: { docs: server } },
      pool,
      projectRoot: "/repo",
      readLock: async () => ({
        version: 2,
        servers: { docs: { a: toolHash(toolA) } },
        ...(vouched ? { readOnly: { docs: ["a"] } } : {}),
      }),
      lockRefreshHint: "hint",
    });
    return (await provider?.tools("/repo")) ?? [];
  };

  test("a tool the lock vouches for as read-only is advertised so and dispatched replay-safe", async () => {
    const { pool, seen } = callRecordingPool(readOnlyTool, { content: "out", isError: false, bytesPreTruncation: 9 });
    const [tool] = await toolsFor(pool, true);
    expect(tool?.readOnly).toBe(true);
    const result = await tool?.run({ q: 1 }, ctxWith(50));
    expect(result).toEqual({ content: "out", resultBytesPreTruncation: 9 });
    expect(seen).toEqual([{ tool: "a", input: { q: 1 }, replaySafety: "replay-safe", maxBytes: 50 }]);
  });

  test("a server-stated read-only hint without a lock vouch is neither advertised nor replay-safe", async () => {
    const { pool, seen } = callRecordingPool(readOnlyTool, { content: "bad", isError: true, bytesPreTruncation: 3 });
    const [tool] = await toolsFor(pool, false);
    expect(tool?.readOnly).toBeUndefined();
    const result = await tool?.run({}, ctxWith(50));
    expect(result).toEqual({ content: "bad", isError: true, resultBytesPreTruncation: 3 });
    expect(seen[0]?.replaySafety).toBe("at-most-once");
  });
});
