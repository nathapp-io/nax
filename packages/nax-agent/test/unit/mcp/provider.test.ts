import { afterEach, describe, expect, test } from "bun:test";
import { type AgentLogger, setAgentLogger } from "#src/infra/agent-logger";
import type { McpConfig, McpServerConfig } from "#src/mcp/config-types";
import { type McpLockFile, schemaHash } from "#src/mcp/lock";
import type { McpPool } from "#src/mcp/pool";
import { createMcpProviders, type McpWithheldEntry } from "#src/mcp/provider";
import type { McpServerCallResult, McpToolDescriptor } from "#src/mcp/server-types";
import type { ToolRunContext } from "#src/tools/registry";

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

const lockOf = (tools: Record<string, string>): McpLockFile => ({ version: 1, servers: { docs: tools } });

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
      readLock: async () => lockOf({ a: schemaHash(toolA.inputSchema) }),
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
        schemaHash: schemaHash(toolB.inputSchema),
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
    const warnings: Record<string, unknown>[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_stage, _message, data) => void warnings.push(data ?? {}),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    const [provider] = createMcpProviders({
      config: { servers: { docs: server } },
      pool: fakePool([toolB]),
      projectRoot: "/repo",
      readLock: async () => undefined,
      lockRefreshHint: "approve the tools in the project's MCP settings",
    });
    await provider?.tools("/repo");
    expect(warnings.map((w) => w.refresh)).toEqual(["approve the tools in the project's MCP settings"]);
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
        return lockOf({ a: schemaHash(toolA.inputSchema) });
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
      readLock: async () => lockOf({ a: schemaHash(toolA.inputSchema), c: schemaHash(toolC.inputSchema) }),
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
  const providerFor = (config: McpServerConfig, pool: McpPool) =>
    createMcpProviders({
      config: { servers: { docs: config } },
      pool,
      projectRoot: "/repo",
      readLock: async () => undefined,
      lockRefreshHint: "hint",
    })[0];

  test("merges the server's own text with the config text, substituting {workdir}", async () => {
    const provider = providerFor(
      { ...server, instructions: "index {workdir} first, {workdir}" },
      poolWith("from server"),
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
    const warnings: string[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_stage, message) => void warnings.push(message),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    const provider = providerFor(
      { ...server, allowedTools: ["a"], instructions: "call b.x for details; c is separate" },
      { ...fakePool([toolA, toolB]), instructions: async () => undefined },
    );
    await provider?.tools("/repo");
    await provider?.tools("/repo");
    expect(warnings.filter((w) => w.includes("instructions name withheld tool"))).toEqual([
      "[provider] docs instructions name withheld tool b",
    ]);
  });

  test("does not warn when the named tool is allowed or only a substring matches", async () => {
    const warnings: string[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_stage, message) => void warnings.push(message),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    const provider = providerFor(
      { ...server, allowedTools: ["a"], instructions: "use a, then bb" },
      fakePool([toolA, toolB]),
    );
    await provider?.tools("/repo");
    expect(warnings.filter((w) => w.includes("instructions name"))).toEqual([]);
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
        version: 1,
        servers: { docs: { a: schemaHash(toolA.inputSchema) } },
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
