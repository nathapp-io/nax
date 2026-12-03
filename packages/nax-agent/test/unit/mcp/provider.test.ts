import { afterEach, describe, expect, test } from "bun:test";
import { type AgentLogger, setAgentLogger } from "#src/infra/agent-logger";
import type { McpConfig, McpServerConfig } from "#src/mcp/config-types";
import { type McpLockFile, schemaHash } from "#src/mcp/lock";
import type { McpPool } from "#src/mcp/pool";
import { createMcpProviders, type McpWithheldEntry } from "#src/mcp/provider";
import type { McpToolDescriptor } from "#src/mcp/server-types";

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
