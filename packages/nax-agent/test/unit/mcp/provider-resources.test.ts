/**
 * The two built-in resource tools an MCP provider appends for a server that offers resources
 * (US-003): the gating rules that decide whether they are offered at all, the dispatch of a call
 * through the pool's resource methods, and both paths over a real `createMcpPool` — one connected
 * to the in-memory fixture server, one whose connection never answers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { type AgentLogger, setAgentLogger } from "#src/infra/agent-logger";
import type { McpServerConfig } from "#src/mcp/config-types";
import { type McpLockFile, toolHash } from "#src/mcp/lock";
import { createMcpPool, type McpPool, type McpServerEvent } from "#src/mcp/pool";
import { createMcpProviders, type McpWithheldEntry } from "#src/mcp/provider";
import type { McpServerCallResult, McpToolDescriptor } from "#src/mcp/server-types";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type { ProviderTool, ToolProvider } from "#src/tools/provider-types";
import type { ToolRunContext } from "#src/tools/registry";
import { fakeConnection, fakeTool } from "#test/helpers/mcp-pool-fakes";
import { type FixtureResources, type FixtureTool, inMemoryServer } from "#test/helpers/mcp-servers";

const WORKDIR = "/repo";
const DOC_A = "file:///docs/a.md";
const DOC_B = "file:///docs/b.md";
const SHADOW_SUFFIX = "shadows the built-in resource tool";

const SERVER: McpServerConfig = {
  url: "https://mcp.example.test/mcp",
  headers: {},
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

/** The stub pool's one server tool; `search` is the name every AC pins in the lock. */
const search: McpToolDescriptor = { name: "search", description: "search", inputSchema: { type: "object" } };
/**
 * The descriptor the in-memory fixture lists for a tool that declares none of its own: the
 * fixture server answers `description: ""` for a bare `{ name }` entry, and the lock pins the
 * description, so the fixture's lock has to hash exactly what the server sends.
 */
const FIXTURE_SEARCH: McpToolDescriptor = {
  name: "search",
  description: "",
  inputSchema: { type: "object", properties: {} },
};

const LIST_TEXT = "Resources (1):\n- file:///docs/a.md  a.md";
const READ_TEXT = `--- ${DOC_A} ---\n# A`;
const LIST_RESULT: McpServerCallResult = {
  content: LIST_TEXT,
  isError: false,
  bytesPreTruncation: Buffer.byteLength(LIST_TEXT, "utf8"),
};
const READ_RESULT: McpServerCallResult = {
  content: READ_TEXT,
  isError: false,
  bytesPreTruncation: Buffer.byteLength(READ_TEXT, "utf8"),
};

const lockOf = (...tools: readonly McpToolDescriptor[]): McpLockFile => ({
  version: 2,
  servers: { docs: Object.fromEntries(tools.map((tool) => [tool.name, toolHash(tool)])) },
});

const ctxWith = (maxBytes: number): ToolRunContext => ({
  root: WORKDIR,
  resolvedPaths: [],
  maxBytes,
  maxFileBytes: 10_000,
});

interface ResourceCalls {
  readonly list: { serverId: string; workdir: string; opts: { timeoutMs: number; maxBytes: number } }[];
  readonly read: { serverId: string; workdir: string; uri: string; opts: { timeoutMs: number; maxBytes: number } }[];
  readonly call: string[];
}

/** The tool calls a stub pool answers, so an assertion can say which verb a run reached. */
function basePool(tools: readonly McpToolDescriptor[], callLog: string[]): McpPool {
  return {
    listTools: async () => tools,
    call: async (_serverId, _workdir, name) => {
      callLog.push(name);
      return { content: "ok", isError: false, bytesPreTruncation: 2 };
    },
    events: () => [],
    close: async () => {},
  };
}

/** A pool whose three resource operations are recording stubs; `pool` without them is AC-6. */
function stubPool(
  opts: {
    tools?: readonly McpToolDescriptor[];
    resources?: boolean;
    listResult?: McpServerCallResult;
    readResult?: McpServerCallResult;
  } = {},
): { pool: McpPool; calls: ResourceCalls } {
  const calls: ResourceCalls = { list: [], read: [], call: [] };
  const pool: McpPool = {
    ...basePool(opts.tools ?? [search], calls.call),
    resources: async () => opts.resources ?? true,
    listResources: async (serverId, workdir, budget) => {
      calls.list.push({ serverId, workdir, opts: budget });
      return opts.listResult ?? LIST_RESULT;
    },
    readResource: async (serverId, workdir, uri, budget) => {
      calls.read.push({ serverId, workdir, uri, opts: budget });
      return opts.readResult ?? READ_RESULT;
    },
  };
  return { pool, calls };
}

/** One provider for the single enabled server `docs`. */
function providerOf(args: {
  pool: McpPool;
  server?: Partial<McpServerConfig>;
  lock?: McpLockFile;
  onWithheld?: (entry: McpWithheldEntry) => void;
}): ToolProvider {
  const [provider] = createMcpProviders({
    config: { servers: { docs: { ...SERVER, ...args.server } } },
    pool: args.pool,
    projectRoot: WORKDIR,
    readLock: async () => args.lock ?? lockOf(search),
    lockRefreshHint: "hint",
    ...(args.onWithheld === undefined ? {} : { onWithheld: args.onWithheld }),
  });
  if (provider === undefined) throw new Error("expected one provider for one enabled server");
  return provider;
}

const namesOf = async (provider: ToolProvider): Promise<string[]> =>
  (await provider.tools(WORKDIR)).map((tool) => tool.localName);

async function toolNamed(provider: ToolProvider, name: string): Promise<ProviderTool> {
  const tool = (await provider.tools(WORKDIR)).find((entry) => entry.localName === name);
  if (tool === undefined) throw new Error(`expected a tool named ${name}`);
  return tool;
}

describe("createMcpProviders resource tools", () => {
  test("AC-1: a resource-capable server with a locked tool offers both built-ins after its own tool", async () => {
    const { pool } = stubPool({ resources: true });
    expect(await namesOf(providerOf({ pool, lock: lockOf(search) }))).toEqual([
      "search",
      "list_resources",
      "read_resource",
    ]);
  });

  test("AC-2: both built-ins are advertised read-only", async () => {
    const { pool } = stubPool();
    const tools = await providerOf({ pool, lock: lockOf(search) }).tools(WORKDIR);
    expect(tools.filter((tool) => tool.localName !== "search").map((tool) => tool.readOnly)).toEqual([true, true]);
  });

  test("AC-24: a built-in carries the provider's own marker, and a server tool of its name does not", async () => {
    const own: McpToolDescriptor = { name: "read_resource", description: "own", inputSchema: { type: "object" } };
    const { pool } = stubPool({ tools: [search, own] });
    const tools = await providerOf({ pool, lock: lockOf(search, own) }).tools(WORKDIR);
    const marked = tools.map((tool) => [tool.localName, tool.builtin] as const);
    // The listing carries the name either way. `list_resources` is the built-in, so it says so;
    // `read_resource` is the server's own tool that took the name, so the built-in is omitted and the
    // marker is absent. That marker is the only thing a caller (nax chat's `@server:uri` gate) can
    // read to tell "the built-in is offered" from "a server tool happens to carry its name".
    expect(marked).toEqual([
      ["search", undefined],
      ["read_resource", undefined],
      ["list_resources", true],
    ]);
  });

  test("AC-3: read_resource requires a string uri and admits no other property", async () => {
    const { pool } = stubPool();
    const tool = await toolNamed(providerOf({ pool, lock: lockOf(search) }), "read_resource");
    expect(tool.inputSchema).toEqual({
      type: "object",
      properties: {
        uri: { type: "string", description: "The resource URI, from list_resources or a filled-in template" },
      },
      required: ["uri"],
      additionalProperties: false,
    });
  });

  test("AC-4: a server that does not advertise resources is offered no built-ins", async () => {
    const { pool } = stubPool({ resources: false });
    expect(await namesOf(providerOf({ pool, lock: lockOf(search) }))).toEqual(["search"]);
  });

  test("AC-5: a lock admitting none of the server's tools offers no built-ins, resources capability or not", async () => {
    const { pool } = stubPool({ resources: true });
    expect(await namesOf(providerOf({ pool, lock: { version: 2, servers: { docs: {} } } }))).toEqual([]);
  });

  test("AC-6: a pool with no resource methods is offered no built-ins", async () => {
    const pool = basePool([search], []);
    expect(await namesOf(providerOf({ pool, lock: lockOf(search) }))).toEqual(["search"]);
  });

  test("AC-6: one resource method short of three is also no built-ins", async () => {
    const { pool } = stubPool();
    const legacy: McpPool = { ...pool, listResources: undefined };
    expect(await namesOf(providerOf({ pool: legacy, lock: lockOf(search) }))).toEqual(["search"]);
  });

  test("AC-7: allowedTools gates a built-in by its local name", async () => {
    const { pool } = stubPool();
    const provider = providerOf({ pool, lock: lockOf(search), server: { allowedTools: ["search", "read_resource"] } });
    expect(await namesOf(provider)).toEqual(["search", "read_resource"]);
  });

  test("AC-8: a server tool named list_resources takes the name and dispatches through call", async () => {
    const own: McpToolDescriptor = { name: "list_resources", description: "own", inputSchema: { type: "object" } };
    const { pool, calls } = stubPool({ tools: [search, own] });
    const provider = providerOf({ pool, lock: lockOf(search, own) });
    const listed = (await provider.tools(WORKDIR)).filter((tool) => tool.localName === "list_resources");
    expect(listed).toHaveLength(1);
    const tool = await toolNamed(provider, "list_resources");
    await tool.run({}, ctxWith(50));
    expect(calls.call).toEqual(["list_resources"]);
    expect(calls.list).toEqual([]);
  });

  test("AC-11: a server tool named read_resource the lock withholds still reserves the name", async () => {
    const own: McpToolDescriptor = { name: "read_resource", description: "own", inputSchema: { type: "object" } };
    const { pool } = stubPool({ tools: [search, own] });
    const provider = providerOf({ pool, lock: lockOf(search) });
    // The name is taken, so no built-in of it is offered: the listing has no read_resource at all.
    expect(await namesOf(provider)).toEqual(["search", "list_resources"]);
  });

  test("AC-12: two listings warn once that a server tool shadows the built-in", async () => {
    const warnings: string[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_stage, message) => void warnings.push(message),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    const own: McpToolDescriptor = { name: "list_resources", description: "own", inputSchema: { type: "object" } };
    const { pool } = stubPool({ tools: [search, own] });
    const provider = providerOf({ pool, lock: lockOf(search, own) });
    await provider.tools(WORKDIR);
    await provider.tools(WORKDIR);
    expect(warnings.filter((message) => message.includes(SHADOW_SUFFIX))).toEqual([
      "[provider] docs tool list_resources shadows the built-in resource tool",
    ]);
  });

  test("a shadowing collision is diagnosed even for a pool with no resource methods", async () => {
    const warnings: string[] = [];
    const logger: AgentLogger = {
      error: () => {},
      warn: (_stage, message) => void warnings.push(message),
      info: () => {},
      debug: () => {},
    };
    setAgentLogger(logger);
    const own: McpToolDescriptor = { name: "read_resource", description: "own", inputSchema: { type: "object" } };
    const pool = basePool([search, own], []);
    const provider = providerOf({ pool, lock: lockOf(search, own) });
    expect(await namesOf(provider)).toEqual(["search", "read_resource"]);
    expect(warnings.filter((message) => message.includes(SHADOW_SUFFIX))).toEqual([
      "[provider] docs tool read_resource shadows the built-in resource tool",
    ]);
  });

  test("AC-18: the withheld report names server tools only, never a built-in", async () => {
    const withheld: McpWithheldEntry[] = [];
    const { pool } = stubPool({ resources: true });
    const provider = providerOf({
      pool,
      lock: { version: 2, servers: { docs: {} } },
      onWithheld: (entry) => withheld.push(entry),
    });
    await provider.tools(WORKDIR);
    expect(withheld.length).toBeGreaterThan(0);
    expect(withheld.every((entry) => entry.name === "search")).toBe(true);
    expect(withheld.map((entry) => entry.name)).not.toContain("list_resources");
    expect(withheld.map((entry) => entry.name)).not.toContain("read_resource");
  });
});

describe("createMcpProviders resource tool run", () => {
  test("AC-9: read_resource sends the server id, workdir, uri, timeout and the context's byte cap", async () => {
    const { pool, calls } = stubPool();
    await (await toolNamed(providerOf({ pool, lock: lockOf(search) }), "read_resource")).run(
      { uri: DOC_A },
      ctxWith(50),
    );
    expect(calls.read).toEqual([
      { serverId: "docs", workdir: WORKDIR, uri: DOC_A, opts: { timeoutMs: 1000, maxBytes: 50 } },
    ]);
  });

  test("AC-10: read_resource returns the pool's text and its pre-truncation byte count", async () => {
    const { pool } = stubPool();
    const result = await (await toolNamed(providerOf({ pool, lock: lockOf(search) }), "read_resource")).run(
      { uri: DOC_A },
      ctxWith(50),
    );
    expect(result).toEqual({ content: READ_TEXT, resultBytesPreTruncation: READ_RESULT.bytesPreTruncation });
  });

  test.each([
    ["no uri at all", {}],
    ["a non-string uri", { uri: 42 }],
    ["an empty uri", { uri: "" }],
  ])("AC-13/14/15: %s answers the caller error without a request", async (_label, input) => {
    const { pool, calls } = stubPool();
    const result = await (await toolNamed(providerOf({ pool, lock: lockOf(search) }), "read_resource")).run(
      input,
      ctxWith(50),
    );
    expect(result).toEqual({ content: "read_resource needs a non-empty uri", isError: true });
    expect(calls.read).toEqual([]);
  });

  test("AC-16: list_resources sends the server id, workdir, timeout and the context's byte cap", async () => {
    const { pool, calls } = stubPool();
    await (await toolNamed(providerOf({ pool, lock: lockOf(search) }), "list_resources")).run({}, ctxWith(50));
    expect(calls.list).toEqual([{ serverId: "docs", workdir: WORKDIR, opts: { timeoutMs: 1000, maxBytes: 50 } }]);
  });

  test("AC-17: a pool answer that is an error is returned as one, with the pool's content", async () => {
    const failure: McpServerCallResult = {
      content: `MCP resource read ${DOC_A} failed: unknown uri`,
      isError: true,
      bytesPreTruncation: 40,
    };
    const { pool } = stubPool({ readResult: failure });
    const result = await (await toolNamed(providerOf({ pool, lock: lockOf(search) }), "read_resource")).run(
      { uri: DOC_A },
      ctxWith(50),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toBe(failure.content);
    expect(result.resultBytesPreTruncation).toBe(failure.bytesPreTruncation);
  });
});

/**
 * A host pool written as a class — the shape a different embedder may bring. Its resource methods read
 * instance state, so a copy of them that loses its receiver answers `undefined` from `resources()` and
 * throws in the two dispatches.
 */
class ClassPool implements McpPool {
  readonly listCalls: { maxBytes: number }[] = [];
  readonly readCalls: { uri: string; maxBytes: number }[] = [];

  constructor(
    private readonly capability: boolean,
    private readonly tools: readonly McpToolDescriptor[] = [search],
  ) {}

  async listTools(): Promise<readonly McpToolDescriptor[]> {
    return this.tools;
  }

  async call(): Promise<McpServerCallResult> {
    return { content: "ok", isError: false, bytesPreTruncation: 2 };
  }

  events(): readonly McpServerEvent[] {
    return [];
  }

  async close(): Promise<void> {}

  async resources(): Promise<boolean> {
    return this.capability;
  }

  async listResources(_serverId: string, _workdir: string, opts: { maxBytes: number }): Promise<McpServerCallResult> {
    this.listCalls.push({ maxBytes: opts.maxBytes });
    return LIST_RESULT;
  }

  async readResource(
    _serverId: string,
    _workdir: string,
    uri: string,
    opts: { maxBytes: number },
  ): Promise<McpServerCallResult> {
    this.readCalls.push({ uri, maxBytes: opts.maxBytes });
    return READ_RESULT;
  }
}

describe("createMcpProviders resource tools over a class-based pool", () => {
  test("a pool whose methods read instance state is discovered and both dispatches reach it", async () => {
    const pool = new ClassPool(true);
    const provider = providerOf({ pool, lock: lockOf(search) });
    expect(await namesOf(provider)).toEqual(["search", "list_resources", "read_resource"]);

    const listed = await (await toolNamed(provider, "list_resources")).run({}, ctxWith(50));
    expect(listed).toEqual({ content: LIST_TEXT, resultBytesPreTruncation: LIST_RESULT.bytesPreTruncation });

    const read = await (await toolNamed(provider, "read_resource")).run({ uri: DOC_A }, ctxWith(50));
    expect(read).toEqual({ content: READ_TEXT, resultBytesPreTruncation: READ_RESULT.bytesPreTruncation });

    expect(pool.listCalls).toEqual([{ maxBytes: 50 }]);
    expect(pool.readCalls).toEqual([{ uri: DOC_A, maxBytes: 50 }]);
  });

  test("a class-based pool that does not advertise resources offers no built-ins", async () => {
    const pool = new ClassPool(false);
    expect(await namesOf(providerOf({ pool, lock: lockOf(search) }))).toEqual(["search"]);
  });
});

const originalCreate = _mcpTransportDeps.create;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  } finally {
    _mcpTransportDeps.create = originalCreate;
    setAgentLogger(null);
  }
});

const FIXTURE_RESOURCES: FixtureResources = {
  list: [
    { uri: DOC_A, name: "a.md", mimeType: "text/markdown", description: "The first doc" },
    { uri: DOC_B, name: "b.md" },
  ],
  read: (uri) => ({ contents: [{ uri, mimeType: "text/markdown", text: `the body of ${uri}` }] }),
};

/** A provider over a real pool connected to the in-memory fixture, with one fixture tool locked. */
async function fixtureProvider(
  opts: { resources?: FixtureResources; tools?: readonly FixtureTool[]; lock?: McpLockFile } = {},
): Promise<ToolProvider> {
  const fixture = await inMemoryServer(
    opts.tools ?? [{ name: "search" }],
    1000,
    undefined,
    undefined,
    opts.resources ?? FIXTURE_RESOURCES,
  );
  cleanups.push(() => fixture.server.close());
  _mcpTransportDeps.create = (): TransportHandle => ({
    transport: fixture.clientTransport,
    pid: () => null,
    stderrTail: () => "",
  });
  const pool = createMcpPool({ servers: { docs: SERVER } });
  cleanups.push(() => pool.close());
  return providerOf({ pool, lock: opts.lock ?? lockOf(FIXTURE_SEARCH) });
}

describe("createMcpProviders resource tools over a real pool", () => {
  test("AC-19: a connected resources-capable server lists read_resource", async () => {
    const provider = await fixtureProvider();
    expect(await namesOf(provider)).toEqual(["search", "list_resources", "read_resource"]);
  });

  test("AC-20: read_resource returns the fixture's text for a listed uri", async () => {
    const provider = await fixtureProvider();
    const result = await (await toolNamed(provider, "read_resource")).run({ uri: DOC_A }, ctxWith(10_000));
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain(`the body of ${DOC_A}`);
  });

  test("AC-21: list_resources returns the fixture's resources in the list format", async () => {
    const provider = await fixtureProvider();
    const result = await (await toolNamed(provider, "list_resources")).run({}, ctxWith(10_000));
    const lines = result.content.split("\n");
    expect(lines[0]).toBe(`Resources (${FIXTURE_RESOURCES.list.length}):`);
    expect(result.content).toContain(DOC_A);
    expect(result.content).toContain(DOC_B);
  });

  test("AC-22: a resources/read JSON-RPC error is an error result naming the uri and the server's message", async () => {
    const provider = await fixtureProvider({
      resources: {
        list: FIXTURE_RESOURCES.list,
        read: (_uri) => {
          throw new ProtocolError(-32002, "no such resource");
        },
      },
    });
    const result = await (await toolNamed(provider, "read_resource")).run(
      { uri: "file:///docs/missing.md" },
      ctxWith(10_000),
    );
    expect(result.isError).toBe(true);
    expect(result.content.startsWith("MCP resource read file:///docs/missing.md failed:")).toBe(true);
    expect(result.content).toContain("no such resource");
  });

  test("AC-23: a resource request past the server's timeoutMs is an error result, never a throw", async () => {
    // The connection never answers, so the pool's own deadline is the only timer that fires.
    const server: McpServerConfig = { ...SERVER, timeoutMs: 100 };
    const pool = createMcpPool({
      servers: { docs: server },
      retry: { maxAttempts: 1, baseDelayMs: 1 },
      connectServer: async (args) =>
        Object.assign(fakeConnection(args).connection, {
          resources: true,
          listResources: () => new Promise<never>(() => {}),
          readResource: () => new Promise<never>(() => {}),
        }),
    });
    cleanups.push(() => pool.close());
    const provider = providerOf({ pool, lock: lockOf(fakeTool), server });

    const listed = await (await toolNamed(provider, "list_resources")).run({}, ctxWith(1000));
    expect(listed.isError).toBe(true);
    expect(listed.content).toBe("MCP resource list failed: timed out after 100 ms");

    const read = await (await toolNamed(provider, "read_resource")).run({ uri: DOC_A }, ctxWith(1000));
    expect(read.isError).toBe(true);
    expect(read.content).toBe(`MCP resource read ${DOC_A} failed: timed out after 100 ms`);
  });
});
