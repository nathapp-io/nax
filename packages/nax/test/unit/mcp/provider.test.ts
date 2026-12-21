import { describe, expect, test } from "bun:test";
import { resolveProviderTools } from "@nathapp/nax-agent";
import { assertDefined, withWarnSpy } from "@test/helpers";
import type { McpServerConfig } from "@/config";
import type { McpLockFile } from "@/mcp/lock";
import { MCP_LOCK_VERSION, toolHash } from "@/mcp/lock";
import type { McpPool } from "@/mcp/pool";
import type { McpWithheldEntry } from "@/mcp/provider";
import { createMcpProviders } from "@/mcp/provider";
import type { McpToolDescriptor } from "@/mcp/types";

// `JSONSchema` is `Record<string, unknown>` (src/context/engine/types.ts:79), so
// a plain object literal assigns with no cast. `as never` is lint-banned
// repo-wide (biome-plugins/no-as-never.grit) — every fixture here is typed.
const schema = { type: "object", properties: { q: { type: "string" } } };

const searchGraph: McpToolDescriptor = { name: "search_graph", description: "Search the graph", inputSchema: schema };
const deleteProject: McpToolDescriptor = { name: "delete_project", description: "Danger", inputSchema: schema };
const descriptors: McpToolDescriptor[] = [searchGraph, deleteProject];
const searchHash = toolHash(searchGraph);
const deleteHash = toolHash(deleteProject);

interface Call {
  workdir: string;
  tool: string;
}

function fakePool(over: Partial<McpPool> = {}): McpPool & { calls: Call[] } {
  const calls: Call[] = [];
  const base: McpPool = {
    listTools: async () => descriptors,
    call: async (_id, workdir, tool) => {
      calls.push({ workdir, tool });
      return { content: "ok", isError: false, bytesPreTruncation: 2 };
    },
    events: () => [],
    close: async () => {},
  };
  return { ...base, ...over, calls };
}

const server: McpServerConfig = {
  command: "fake",
  args: [],
  env: {},
  stages: ["run"],
  timeoutMs: 1234,
  enabled: true,
};

const lock: McpLockFile = {
  version: MCP_LOCK_VERSION,
  servers: { memory: { search_graph: searchHash, delete_project: deleteHash } },
};

const build = (over: Partial<McpServerConfig> = {}, pool = fakePool()) =>
  createMcpProviders({
    config: { servers: { memory: { ...server, ...over } } },
    pool,
    projectRoot: "/proj",
    readLock: async () => lock,
  });

describe("createMcpProviders", () => {
  test("one provider per configured server, id = server id, kind = discovered", () => {
    const [provider] = build();
    assertDefined(provider, "provider");
    expect(provider.id).toBe("memory");
    expect(provider.kind).toBe("discovered");
    expect(provider.stages).toEqual(["run"]);
  });

  test("a disabled server contributes no provider", () => {
    expect(build({ enabled: false })).toEqual([]);
  });

  test("tools() returns every locked tool when allowedTools is omitted", async () => {
    const [provider] = build();
    assertDefined(provider, "provider");
    expect((await provider.tools("/w")).map((t) => t.localName)).toEqual(["search_graph", "delete_project"]);
  });

  test("allowedTools narrows, and never widens past the lock", async () => {
    const [provider] = build({ allowedTools: ["search_graph", "not_advertised"] });
    assertDefined(provider, "provider");
    expect((await provider.tools("/w")).map((t) => t.localName)).toEqual(["search_graph"]);
  });

  test("a tool absent from the lock is withheld", async () => {
    const withheld: McpWithheldEntry[] = [];
    const providers = createMcpProviders({
      config: { servers: { memory: server } },
      pool: fakePool(),
      projectRoot: "/proj",
      readLock: async (): Promise<McpLockFile> => ({
        version: MCP_LOCK_VERSION,
        servers: { memory: { search_graph: searchHash } },
      }),
      onWithheld: (entry) => withheld.push(entry),
    });
    const [provider] = providers;
    assertDefined(provider, "provider");
    expect((await provider.tools("/w")).map((t) => t.localName)).toEqual(["search_graph"]);
    // AC-16: the seam's documented return type is a bare `McpLockFile`, which can
    // only have come from the project — the entry is attributed accordingly.
    expect(withheld).toEqual([
      {
        serverId: "memory",
        name: "delete_project",
        reason: "absent-from-lock",
        lockSource: "project",
        schemaHash: deleteHash,
        description: "Danger",
      },
    ]);
  });

  test("AC-9: an unresolvable lock withholds every tool as lockSource none", async () => {
    const withheld: McpWithheldEntry[] = [];
    const [provider] = createMcpProviders({
      config: { servers: { memory: server } },
      pool: fakePool(),
      projectRoot: "/proj",
      readLock: async () => undefined,
      onWithheld: (entry) => withheld.push(entry),
    });
    assertDefined(provider, "provider");
    expect(await provider.tools("/w")).toEqual([]);
    expect(withheld).toEqual([
      {
        serverId: "memory",
        name: "search_graph",
        reason: "absent-from-lock",
        lockSource: "none",
        schemaHash: searchHash,
        description: "Search the graph",
      },
      {
        serverId: "memory",
        name: "delete_project",
        reason: "absent-from-lock",
        lockSource: "none",
        schemaHash: deleteHash,
        description: "Danger",
      },
    ]);
  });

  test("AC-10: the withheld warn log carries the entry's lockSource", async () => {
    await withWarnSpy(async (warn) => {
      const withheld: McpWithheldEntry[] = [];
      const [provider] = createMcpProviders({
        config: { servers: { memory: server } },
        pool: fakePool(),
        projectRoot: "/proj",
        readLock: async () => ({
          version: MCP_LOCK_VERSION,
          servers: { memory: { search_graph: searchHash } },
          source: "global",
        }),
        onWithheld: (entry) => withheld.push(entry),
      });
      assertDefined(provider, "provider");
      await provider.tools("/w");

      const entry = withheld[0];
      assertDefined(entry, "withheld entry");
      expect(entry.lockSource).toBe("global");
      const call = warn.mock.calls.find((c) => c[0] === "mcp" && String(c[1]).includes("withheld"));
      assertDefined(call, "withheld warn call");
      expect((call[2] as { lockSource: string }).lockSource).toBe(entry.lockSource);
    });
  });

  test("a tool whose schema changed is withheld", async () => {
    const providers = createMcpProviders({
      config: { servers: { memory: server } },
      pool: fakePool(),
      projectRoot: "/proj",
      readLock: async (): Promise<McpLockFile> => ({
        version: MCP_LOCK_VERSION,
        servers: { memory: { search_graph: "stale", delete_project: deleteHash } },
      }),
    });
    const [provider] = providers;
    assertDefined(provider, "provider");
    expect((await provider.tools("/w")).map((t) => t.localName)).toEqual(["delete_project"]);
  });

  test("run() calls the pool at the workdir tools() was resolved for, not the runtime's", async () => {
    const pool = fakePool();
    const [provider] = build({}, pool);
    assertDefined(provider, "provider");
    const [tool] = await provider.tools("/worktree/story-3");
    assertDefined(tool, "tool");
    await tool.run({ q: "x" }, { root: "/worktree/story-3", resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 1 });
    expect(pool.calls).toEqual([{ workdir: "/worktree/story-3", tool: "search_graph" }]);
  });

  test("run() forwards the server's timeoutMs and the hop's maxBytes", async () => {
    const seen: unknown[] = [];
    const pool = fakePool({
      call: async (_id, _w, _t, _i, opts) => {
        seen.push(opts);
        return { content: "ok", isError: false, bytesPreTruncation: 2 };
      },
    });
    const [provider] = build({}, pool);
    assertDefined(provider, "provider");
    const [tool] = await provider.tools("/w");
    assertDefined(tool, "tool");
    await tool.run({}, { root: "/w", resolvedPaths: [], maxBytes: 999, maxFileBytes: 1 });
    // US-002: neither tool here is vouched read-only, so the call is declared at-most-once.
    expect(seen).toEqual([{ timeoutMs: 1234, maxBytes: 999, replaySafety: "at-most-once" }]);
  });

  test("an error result comes back as data on ToolResult, never as a throw", async () => {
    const pool = fakePool({
      call: async () => ({ content: "server unavailable", isError: true, bytesPreTruncation: 18 }),
    });
    const [provider] = build({}, pool);
    assertDefined(provider, "provider");
    const [tool] = await provider.tools("/w");
    assertDefined(tool, "tool");
    const result = await tool.run({}, { root: "/w", resolvedPaths: [], maxBytes: 10, maxFileBytes: 1 });
    expect(result).toMatchObject({ isError: true, content: "server unavailable" });
  });

  test("the lock is read once, not once per hop", async () => {
    let reads = 0;
    const providers = createMcpProviders({
      config: { servers: { memory: server } },
      pool: fakePool(),
      projectRoot: "/proj",
      readLock: async () => {
        reads++;
        return lock;
      },
    });
    const [provider] = providers;
    assertDefined(provider, "provider");
    await provider.tools("/a");
    await provider.tools("/b");
    expect(reads).toBe(1);
  });

  test("a duplicate provider id is refused at construction", () => {
    // Two servers cannot share an id through config (object keys are unique),
    // so the guard is against a future STATIC provider colliding: the helper
    // validates its own ids and rejects a collision with a reserved prefix.
    expect(() =>
      createMcpProviders({
        config: { servers: { bad__id: server } },
        pool: fakePool(),
        projectRoot: "/proj",
        readLock: async () => lock,
      }),
    ).toThrow(/provider id/);
  });
});

describe("createMcpProviders — read-only hint (US-002)", () => {
  const getSchema = { type: "object", properties: { id: { type: "string" } } };
  const liveGet: McpToolDescriptor = { name: "get", description: "g", inputSchema: getSchema, readOnly: true };
  const livePut: McpToolDescriptor = { name: "put", description: "p", inputSchema: schema };
  const getHash = toolHash(liveGet);
  const putHash = toolHash(livePut);

  const docsServer: McpServerConfig = { ...server, stages: ["run"] };

  async function toolsFor(
    live: McpToolDescriptor[],
    docsLock: McpLockFile,
  ): Promise<Awaited<ReturnType<ReturnType<typeof createMcpProviders>[number]["tools"]>>> {
    const [provider] = createMcpProviders({
      config: { servers: { docs: docsServer } },
      pool: fakePool({ listTools: async () => live }),
      projectRoot: "/proj",
      readLock: async () => docsLock,
    });
    assertDefined(provider, "provider");
    return provider.tools("/w");
  }

  const pinned = { get: getHash, put: putHash };

  test("AC-1: a live hint vouched for by the lock yields readOnly true", async () => {
    const tools = await toolsFor([liveGet], {
      version: MCP_LOCK_VERSION,
      servers: { docs: pinned },
      readOnly: { docs: ["get"] },
    });
    expect(tools.find((t) => t.localName === "get")?.readOnly).toBe(true);
  });

  test("AC-2: a live hint the lock does not list carries no readOnly key", async () => {
    const tools = await toolsFor([liveGet], { version: MCP_LOCK_VERSION, servers: { docs: pinned } });
    const get = tools.find((t) => t.localName === "get");
    assertDefined(get, "get");
    expect("readOnly" in get).toBe(false);
  });

  test("AC-3: a lock entry with no live hint carries no readOnly key", async () => {
    const tools = await toolsFor([livePut], {
      version: MCP_LOCK_VERSION,
      servers: { docs: pinned },
      readOnly: { docs: ["put"] },
    });
    const put = tools.find((t) => t.localName === "put");
    assertDefined(put, "put");
    expect("readOnly" in put).toBe(false);
  });

  test("AC-4: a malformed lock readOnly reads as none", async () => {
    const malformed = JSON.parse('{"version":2,"servers":{},"readOnly":"x"}');
    const lockFile: McpLockFile = { ...malformed, servers: { docs: pinned } };
    const tools = await toolsFor([liveGet, livePut], lockFile);
    expect(tools).toHaveLength(2);
    expect(tools.some((t) => "readOnly" in t)).toBe(false);
  });

  test("AC-4: a readOnly map whose entry is not a list reads as none", async () => {
    const malformed = JSON.parse('{"version":2,"servers":{},"readOnly":{"docs":"get"}}');
    const tools = await toolsFor([liveGet], { ...malformed, servers: { docs: pinned } });
    expect(tools.some((t) => "readOnly" in t)).toBe(false);
  });

  test("F4: a server id named constructor with no readOnly entry still yields its tools", async () => {
    const [provider] = createMcpProviders({
      config: { servers: { constructor: docsServer } },
      pool: fakePool({ listTools: async () => [liveGet] }),
      projectRoot: "/proj",
      readLock: async () => ({
        version: MCP_LOCK_VERSION,
        servers: { constructor: pinned },
        readOnly: { other: ["get"] },
      }),
    });
    assertDefined(provider, "provider");
    const tools = await provider.tools("/w");
    expect(tools.map((t) => t.localName)).toEqual(["get"]);
    expect("readOnly" in (tools[0] ?? {})).toBe(false);
  });

  test("AC-5: a tool with no live hint carries no readOnly key", async () => {
    const tools = await toolsFor([livePut], { version: MCP_LOCK_VERSION, servers: { docs: pinned } });
    const put = tools.find((t) => t.localName === "put");
    assertDefined(put, "put");
    expect("readOnly" in put).toBe(false);
  });

  test("AC-6: resolveProviderTools asks only for the tool that is not vouched read-only", async () => {
    const providers = createMcpProviders({
      config: { servers: { docs: docsServer } },
      pool: fakePool({ listTools: async () => [liveGet, livePut] }),
      projectRoot: "/proj",
      readLock: async () => ({
        version: MCP_LOCK_VERSION,
        servers: { docs: pinned },
        readOnly: { docs: ["get"] },
      }),
    });
    const resolved = await resolveProviderTools(providers, "run", "/w");
    expect(resolved.tools.map((t) => t.name).sort()).toEqual(["docs__get", "docs__put"]);
    expect(resolved.askTools).toEqual(["docs__put"]);
  });
});

describe("createMcpProviders — the replay each tool is dispatched with (US-002)", () => {
  /** The declarations the pool received, in dispatch order. */
  async function declarationsFor(
    live: readonly McpToolDescriptor[],
    lockFile: McpLockFile,
    names: readonly string[],
  ): Promise<(string | undefined)[]> {
    const seen: (string | undefined)[] = [];
    const [provider] = createMcpProviders({
      config: { servers: { docs: { ...server, stages: ["run"] } } },
      pool: fakePool({
        listTools: async () => live,
        call: async (_id, _w, _t, _i, opts) => {
          seen.push(opts.replaySafety);
          return { content: "ok", isError: false, bytesPreTruncation: 2 };
        },
      }),
      projectRoot: "/proj",
      readLock: async () => lockFile,
    });
    assertDefined(provider, "provider");
    const tools = await provider.tools("/w");
    for (const name of names) {
      const tool = tools.find((candidate) => candidate.localName === name);
      assertDefined(tool, name);
      await tool.run({}, { root: "/w", resolvedPaths: [], maxBytes: 1000, maxFileBytes: 1 });
    }
    return seen;
  }

  const getSchema = { type: "object", properties: { id: { type: "string" } } };
  const hinted: McpToolDescriptor = { name: "get", description: "g", inputSchema: getSchema, readOnly: true };
  const plain: McpToolDescriptor = { name: "put", description: "p", inputSchema: schema };
  const pinned = { get: toolHash(hinted), put: toolHash(plain) };

  test("AC-8: a tool the lock vouches as read-only is dispatched replay-safe", async () => {
    const seen = await declarationsFor(
      [hinted],
      { version: MCP_LOCK_VERSION, servers: { docs: pinned }, readOnly: { docs: ["get"] } },
      ["get"],
    );
    expect(seen).toEqual(["replay-safe"]);
  });

  test("AC-2: an unknown tool is not assumed read-only, so it is dispatched at-most-once", async () => {
    // No hint, and no lock entry: nothing says repeating this call is safe.
    const seen = await declarationsFor([plain], { version: MCP_LOCK_VERSION, servers: { docs: pinned } }, ["put"]);
    expect(seen).toEqual(["at-most-once"]);
  });

  test("AC-2: a server's own read-only hint the lock does not vouch for stays at-most-once", async () => {
    const seen = await declarationsFor([hinted], { version: MCP_LOCK_VERSION, servers: { docs: pinned } }, ["get"]);
    expect(seen).toEqual(["at-most-once"]);
  });
});
