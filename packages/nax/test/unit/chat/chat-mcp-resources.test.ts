/**
 * US-002 — `ChatMcpState.resources`: the attached server ids, and a read/listing gated through the
 * chat's own MCP provider for that server. The pool and the providers are stubs unless a test says
 * the real `createMcpProviders` runs, because what this story adds is the gate, not 2a's rules.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { ProviderTool, ToolProvider } from "@nathapp/nax-agent";
import type { McpResourceList, McpServerCallResult } from "@nathapp/nax-agent/mcp";
import { assertDefined, makeNaxConfig } from "@test/helpers";
import { _chatMcpDeps, createChatMcp } from "@/chat";
import type { McpServerConfig } from "@/config";
import { MCP_LOCK_VERSION, type McpLockFile, type McpPool, toolHash } from "@/mcp";
import { buildResourceCatalog, type McpServerResource, type ResourcePackage } from "@/resources";

const originals = { ..._chatMcpDeps };
afterEach(() => {
  Object.assign(_chatMcpDeps, originals);
});

const DOCS_TIMEOUT_MS = 7000;

const ANSWER: McpServerCallResult = { content: "hello from the resource", isError: false, bytesPreTruncation: 23 };

const LISTING: McpResourceList = {
  resources: [{ uri: "mem://a", name: "a" }],
  templates: [{ uriTemplate: "mem://{id}", name: "t" }],
};

function server(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    command: "docs-mcp",
    args: [],
    env: {},
    stages: ["run"],
    timeoutMs: DOCS_TIMEOUT_MS,
    enabled: true,
    ...overrides,
  };
}

/**
 * One of the built-in resource tools as 2a's `createMcpProviders` emits it: the name, and the marker
 * that says the provider itself offers it.
 */
function builtinToolNamed(localName: string): ProviderTool {
  return {
    localName,
    description: localName,
    inputSchema: { type: "object" },
    builtin: true,
    run: async () => ({ content: "" }),
  };
}

/**
 * A tool the SERVER discovered, carrying no built-in marker. A server's own tool named `read_resource`
 * or `list_resources` takes the name over and 2a then omits its built-in entirely, so the name is
 * present while the built-in is not — which is why `localName` alone cannot answer the gate.
 */
function discoveredToolNamed(localName: string): ProviderTool {
  return {
    localName,
    description: localName,
    inputSchema: { type: "object" },
    run: async () => ({ content: "" }),
  };
}

type ToolsFn = ToolProvider["tools"];

/** A stub provider whose `tools()` answers the chosen built-in local names, recording each workdir asked. */
function offeringProvider(id: string, names: readonly string[]) {
  const tools = mock<ToolsFn>(async () => names.map(builtinToolNamed));
  const provider: ToolProvider = { id, kind: "discovered", stages: ["*"], tools };
  return { provider, tools };
}

/** A stub provider whose `tools()` answers the chosen names as the SERVER's own tools, never the built-ins. */
function shadowingProvider(id: string, names: readonly string[]) {
  const tools = mock<ToolsFn>(async () => names.map(discoveredToolNamed));
  const provider: ToolProvider = { id, kind: "discovered", stages: ["*"], tools };
  return { provider, tools };
}

/** A stub provider whose `tools()` rejects: a connection that cannot say what it offers. */
function rejectingProvider(id: string) {
  const tools = mock<ToolsFn>(async () => {
    throw new Error("connect failed");
  });
  const provider: ToolProvider = { id, kind: "discovered", stages: ["*"], tools };
  return { provider, tools };
}

type PoolCall = McpPool["call"];
type PoolListTools = McpPool["listTools"];
type PoolReadResource = NonNullable<McpPool["readResource"]>;
type PoolResourceEntries = NonNullable<McpPool["resourceEntries"]>;

/** The pool the chat holds, with the resource operations this story dispatches through. */
function stubPool() {
  const readResource = mock<PoolReadResource>(async () => ANSWER);
  const resourceEntries = mock<PoolResourceEntries>(async () => LISTING);
  const listTools = mock<PoolListTools>(async () => []);
  const call = mock<PoolCall>(async () => ({ content: "", isError: false, bytesPreTruncation: 0 }));
  const pool: McpPool = {
    listTools,
    call,
    events: () => [],
    close: async () => {},
    readResource,
    resourceEntries,
  };
  return { pool, readResource, resourceEntries, listTools };
}

function install(args: { providers?: readonly ToolProvider[]; pool?: ReturnType<typeof stubPool> }) {
  const stub = args.pool ?? stubPool();
  _chatMcpDeps.createMcpPool = mock(() => stub.pool);
  _chatMcpDeps.readLock = async () => undefined;
  if (args.providers !== undefined) {
    const providers = args.providers;
    _chatMcpDeps.createMcpProviders = mock(() => providers);
  }
  return stub;
}

function input(servers: Record<string, McpServerConfig>, catalog = buildResourceCatalog([])) {
  return { config: makeNaxConfig({ mcp: { servers } }), catalog, repoRoot: "/r", env: {} };
}

/** One project-scope catalog server, for the "not listed by the lock" case. */
function projectCatalog(name: string) {
  const entry: McpServerResource = {
    kind: "mcp",
    name,
    transport: "stdio",
    scope: "project",
    server: { transport: "stdio", command: "npx", args: [], env: {} },
    path: "/r/.mcp.json",
    origin: { kind: "claude-project" },
  };
  const pkg: ResourcePackage = {
    id: "claude-project",
    origin: { kind: "claude-project" },
    root: "/r",
    skills: [],
    commands: [],
    agents: [],
    mcpServers: [entry],
    hooks: [],
    diagnostics: [],
  };
  return buildResourceCatalog([pkg]);
}

/** A chat over one enabled `docs` server (timeout 7000) plus the given stubs, and its `resources`. */
async function chatWith(args: { providers?: readonly ToolProvider[]; pool?: ReturnType<typeof stubPool> }) {
  install(args);
  const chat = await createChatMcp(input({ docs: server() }));
  const resources = chat.state.resources;
  assertDefined(resources, "state.resources");
  return { chat, resources };
}

describe("createChatMcp state.resources — attached ids", () => {
  test("AC-1 no enabled MCP server leaves state.resources undefined", async () => {
    install({});
    const off = await createChatMcp(input({ off: server({ enabled: false }) }));
    expect(off.state.resources).toBeUndefined();
    // The control: the same config with the server enabled does carry the handle, so the assertion
    // above is about the absence of an attached server, not about the field never being written.
    const on = await createChatMcp(input({ docs: server() }));
    assertDefined(on.state.resources, "state.resources");
  });

  test("AC-2 ids lists the enabled configured servers in row order", async () => {
    install({});
    const chat = await createChatMcp(input({ docs: server(), tickets: server({ command: "tickets-mcp" }) }));
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    expect(resources.ids).toEqual(["docs", "tickets"]);
  });

  test("AC-3 a catalog server the lock does not list is not one of the ids", async () => {
    install({});
    _chatMcpDeps.readLock = async () => ({ version: MCP_LOCK_VERSION, servers: {} });
    const chat = await createChatMcp(input({ docs: server() }, projectCatalog("ctx")));
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    expect(resources.ids).toEqual(["docs"]);
    expect(resources.ids).not.toContain("ctx");
  });
});

describe("createChatMcp state.resources.read", () => {
  test("AC-4/5 read dispatches once with the configured timeout and passes the answer back", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["read_resource"]).provider],
      pool: stub,
    });
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(stub.readResource).toHaveBeenCalledTimes(1);
    expect(stub.readResource.mock.calls[0]).toEqual([
      "docs",
      "/w",
      "mem://a",
      { timeoutMs: DOCS_TIMEOUT_MS, maxBytes: 1000 },
    ]);
    expect(answer).toBe(ANSWER);
  });

  test("AC-6 read asks the docs provider's tools with the workdir", async () => {
    const docs = offeringProvider("docs", ["read_resource"]);
    const { resources } = await chatWith({ providers: [docs.provider], pool: stubPool() });
    await resources.read("docs", "/w", "mem://a", 1000);
    expect(docs.tools).toHaveBeenCalledTimes(1);
    expect(docs.tools.mock.calls[0]).toEqual(["/w"]);
  });

  test("AC-7/8 a provider offering no read_resource is refused, without a pool read", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "docs" offers no mentionable resources');
    expect(answer.bytesPreTruncation).toBe('MCP server "docs" offers no mentionable resources'.length);
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-9/10 an id no provider has is refused, without a pool read", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["read_resource"]).provider],
      pool: stub,
    });
    const answer = await resources.read("ghost", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "ghost" offers no mentionable resources');
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-11 a provider whose tools rejects is refused rather than thrown", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({ providers: [rejectingProvider("docs").provider], pool: stub });
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "docs" offers no mentionable resources');
    expect(stub.readResource).not.toHaveBeenCalled();
  });
});

describe("createChatMcp state.resources.entries", () => {
  test("AC-12/13 entries dispatches once with the configured timeout and returns the listed resources", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    const listed = await resources.entries("docs", "/w");
    expect(stub.resourceEntries).toHaveBeenCalledTimes(1);
    expect(stub.resourceEntries.mock.calls[0]).toEqual(["docs", "/w", { timeoutMs: DOCS_TIMEOUT_MS }]);
    expect(listed).toEqual(LISTING.resources);
  });

  test("AC-14/15 a provider offering no list_resources resolves undefined, without a pool listing", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["read_resource"]).provider],
      pool: stub,
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });

  test("AC-16 a pool listing that resolves undefined resolves undefined", async () => {
    const stub = stubPool();
    stub.resourceEntries.mockImplementation(async () => undefined);
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
  });

  test("AC-17 a pool with no resourceEntries resolves undefined", async () => {
    const stub = stubPool();
    const bare: McpPool = {
      listTools: stub.pool.listTools,
      call: stub.pool.call,
      events: () => [],
      close: async () => {},
    };
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: { ...stub, pool: bare },
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
  });

  test("AC-18/19 a provider whose tools rejects resolves undefined, without a pool listing", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({ providers: [rejectingProvider("docs").provider], pool: stub });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });

  test("AC-23 a listing that rejects resolves undefined rather than rejecting", async () => {
    const stub = stubPool();
    stub.resourceEntries.mockImplementation(async () => {
      throw new Error("listing failed");
    });
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
  });

  test("AC-23 a listing that resolves undefined past its deadline resolves undefined", async () => {
    const stub = stubPool();
    // What the pool's own deadline leaves behind: no rows, no rejection.
    stub.resourceEntries.mockImplementation(async () => undefined);
    const { resources } = await chatWith({
      providers: [offeringProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
    expect(stub.resourceEntries).toHaveBeenCalledTimes(1);
  });
});

describe("createChatMcp state.resources — a server tool that takes a built-in's name", () => {
  test("a tool named read_resource that does not carry the built-in marker leaves the read refused", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [shadowingProvider("docs", ["read_resource"]).provider],
      pool: stub,
    });
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "docs" offers no mentionable resources');
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("a tool named list_resources that does not carry the built-in marker leaves the listing undefined", async () => {
    const stub = stubPool();
    const { resources } = await chatWith({
      providers: [shadowingProvider("docs", ["list_resources"]).provider],
      pool: stub,
    });
    expect(await resources.entries("docs", "/w")).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });
});

describe("createChatMcp state.resources over the real createMcpProviders", () => {
  const SCHEMA = { type: "object" };

  /** The tool a scenario's pool advertises: `search`, or a server's own tool of that name. */
  const toolNamed = (name: string) =>
    name === "search"
      ? { name: "search", description: "search", inputSchema: SCHEMA }
      : { name, description: `${name} of its own`, inputSchema: SCHEMA };

  /** The pool 2a's `resourcePoolOf` needs all of: tool discovery, the capability, and its verbs. */
  function resourceCapablePool() {
    const stub = stubPool();
    stub.listTools.mockImplementation(async () => [toolNamed("search")]);
    const listResources = mock<NonNullable<McpPool["listResources"]>>(async () => ANSWER);
    return { ...stub, pool: { ...stub.pool, resources: async () => true, listResources } };
  }

  /** The same pool, for a server that ALSO discovered a tool of its own named `name`. */
  function poolWithOwnTool(name: string) {
    const stub = stubPool();
    stub.listTools.mockImplementation(async () => [toolNamed("search"), toolNamed(name)]);
    const listResources = mock<NonNullable<McpPool["listResources"]>>(async () => ANSWER);
    return { ...stub, pool: { ...stub.pool, resources: async () => true, listResources } };
  }

  /** A lock admitting the named tools for `docs`, at their tool hash. */
  function lockAdmitting(...names: readonly string[]): McpLockFile {
    return {
      version: MCP_LOCK_VERSION,
      servers: { docs: Object.fromEntries(names.map((name) => [name, toolHash(toolNamed(name))])) },
    };
  }

  /** The local names the chat's own provider advertises, as a precondition reads them. */
  async function advertisedNames(chat: Awaited<ReturnType<typeof createChatMcp>>): Promise<string[]> {
    const provider = chat.providers[0];
    assertDefined(provider, "providers[0]");
    return (await provider.tools("/w")).map((tool) => tool.localName);
  }

  test("AC-20/21 a lock admitting none of the server's tools leaves read_resource unoffered", async () => {
    const stub = resourceCapablePool();
    install({ pool: stub });
    const lock: McpLockFile = { version: MCP_LOCK_VERSION, servers: { docs: {} } };
    _chatMcpDeps.readLock = async () => lock;
    const chat = await createChatMcp(input({ docs: server() }));
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "docs" offers no mentionable resources');
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-22 a lock admitting search offers read_resource and the read reaches the pool", async () => {
    const stub = resourceCapablePool();
    install({ pool: stub });
    const lock: McpLockFile = {
      version: MCP_LOCK_VERSION,
      servers: { docs: { search: toolHash(toolNamed("search")) } },
    };
    _chatMcpDeps.readLock = async () => lock;
    const chat = await createChatMcp(input({ docs: server() }));
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    await resources.read("docs", "/w", "mem://a", 1000);
    expect(stub.readResource).toHaveBeenCalledTimes(1);
  });

  test("AC-24 the server's own read_resource shadows the built-in, so the mention read is refused", async () => {
    const stub = poolWithOwnTool("read_resource");
    install({ pool: stub });
    _chatMcpDeps.readLock = async () => lockAdmitting("search", "read_resource");
    const chat = await createChatMcp(input({ docs: server() }));
    // The precondition this test is about: `read_resource` IS advertised — as the server's own tool,
    // which dispatched through `call`. The built-in of that name is omitted, and only its marker says so.
    expect(await advertisedNames(chat)).toEqual(["search", "read_resource", "list_resources"]);
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    const answer = await resources.read("docs", "/w", "mem://a", 1000);
    expect(answer.isError).toBe(true);
    expect(answer.content).toBe('MCP server "docs" offers no mentionable resources');
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-25 the server's own list_resources shadows the built-in, so the mention listing is undefined", async () => {
    const stub = poolWithOwnTool("list_resources");
    install({ pool: stub });
    _chatMcpDeps.readLock = async () => lockAdmitting("search", "list_resources");
    const chat = await createChatMcp(input({ docs: server() }));
    // Again: the name is advertised, the built-in is not; read_resource, unshadowed, still is.
    expect(await advertisedNames(chat)).toEqual(["search", "list_resources", "read_resource"]);
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    expect(await resources.entries("docs", "/w")).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });
});
