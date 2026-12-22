/**
 * US-003 — `ChatMcpState.prompts`: the attached servers' prompts, gated on that server's provider
 * offering at least one of the server's OWN tools. The pool and the providers are stubs unless a
 * test says the real `createMcpProviders` runs, because what this story adds is the gate, not 2a's
 * rules.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { ProviderTool, ToolProvider } from "@nathapp/nax-agent";
import type { McpPromptAnswer, McpPromptInfo } from "@nathapp/nax-agent/mcp";
import { assertDefined, makeNaxConfig } from "@test/helpers";
import { _chatMcpDeps, createChatMcp } from "@/chat";
import type { McpServerConfig } from "@/config";
import { MCP_LOCK_VERSION, type McpLockFile, type McpPool, toolHash } from "@/mcp";
import { buildResourceCatalog } from "@/resources";

const originals = { ..._chatMcpDeps };
afterEach(() => {
  Object.assign(_chatMcpDeps, originals);
});

const DOCS_TIMEOUT_MS = 7000;

const REVIEW: McpPromptInfo = {
  name: "review",
  description: "Review a file",
  arguments: [{ name: "file", required: true }],
};

const PROMPTS: readonly McpPromptInfo[] = [REVIEW];

const ANSWER: McpPromptAnswer = {
  ok: true,
  result: { messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }] },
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

/** A tool the SERVER discovered: no `builtin` marker, so it is one of the server's own. */
function ownTool(localName: string): ProviderTool {
  return { localName, description: localName, inputSchema: { type: "object" }, run: async () => ({ content: "" }) };
}

/** One of 2a's built-in resource tools: the marker says the PROVIDER offers it, never the server. */
function builtinToolNamed(localName: string): ProviderTool {
  return { ...ownTool(localName), builtin: true };
}

type ToolsFn = ToolProvider["tools"];

/** A stub provider whose `tools()` is the given answer, recording each workdir asked. */
function providerAnswering(id: string, tools: ToolsFn) {
  const mocked = mock<ToolsFn>(tools);
  const provider: ToolProvider = { id, kind: "discovered", stages: ["*"], tools: mocked };
  return { provider, tools: mocked };
}

/** A stub provider for a server whose own tool `search` the lock admits. */
function ownToolProvider(id: string) {
  return providerAnswering(id, async () => [ownTool("search")]);
}

/** A stub provider offering only 2a's two built-in resource tools — the ones that never authorize. */
function builtinOnlyProvider(id: string) {
  return providerAnswering(id, async () => [builtinToolNamed("list_resources"), builtinToolNamed("read_resource")]);
}

/** A stub provider that discovers nothing at all. */
function emptyProvider(id: string) {
  return providerAnswering(id, async () => []);
}

/** A stub provider whose `tools()` rejects: a connection that cannot say what it offers. */
function rejectingProvider(id: string) {
  return providerAnswering(id, async () => {
    throw new Error("connect failed");
  });
}

type PoolListTools = McpPool["listTools"];
type PoolCall = McpPool["call"];
type PoolPromptEntries = NonNullable<McpPool["promptEntries"]>;
type PoolGetPrompt = NonNullable<McpPool["getPrompt"]>;

/** The pool the chat holds, with the prompt operations this story dispatches through. */
function stubPool() {
  const promptEntries = mock<PoolPromptEntries>(async () => PROMPTS);
  const getPrompt = mock<PoolGetPrompt>(async () => ANSWER);
  const listTools = mock<PoolListTools>(async () => []);
  const call = mock<PoolCall>(async () => ({ content: "", isError: false, bytesPreTruncation: 0 }));
  const pool: McpPool = { listTools, call, events: () => [], close: async () => {}, promptEntries, getPrompt };
  return { pool, promptEntries, getPrompt, listTools };
}

/** The pool a chat written before prompts holds: both prompt operations are absent, not stubbed. */
function legacyPool() {
  const stub = stubPool();
  const pool: McpPool = { listTools: stub.listTools, call: stub.pool.call, events: () => [], close: async () => {} };
  return { ...stub, pool };
}

/**
 * A pool whose prompt member is an accessor that throws when READ. A host may implement `McpPool` with
 * a getter, so the read itself is a failure mode the chat's contracts must survive — the method being
 * absent and the method being unreadable are the same fact to a caller.
 */
function poolWithThrowingGetter(name: "promptEntries" | "getPrompt") {
  const stub = stubPool();
  Object.defineProperty(stub.pool, name, {
    configurable: true,
    get() {
      throw new Error(`${name} exploded on read`);
    },
  });
  return stub;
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

function input(servers: Record<string, McpServerConfig>) {
  return { config: makeNaxConfig({ mcp: { servers } }), catalog: buildResourceCatalog([]), repoRoot: "/r", env: {} };
}

/** A chat over one enabled `docs` server (timeout 7000) plus the given stubs, and its `prompts`. */
async function chatWith(args: { providers?: readonly ToolProvider[]; pool?: ReturnType<typeof stubPool> }) {
  install(args);
  const chat = await createChatMcp(input({ docs: server() }));
  const prompts = chat.state.prompts;
  assertDefined(prompts, "state.prompts");
  return { chat, prompts };
}

const NO_PROMPTS = 'MCP server "docs" offers no prompts to this chat';

describe("createChatMcp state.prompts — attached ids", () => {
  test("AC-1 no enabled MCP server leaves state.prompts undefined", async () => {
    install({});
    const off = await createChatMcp(input({ off: server({ enabled: false }) }));
    expect(off.state.prompts).toBeUndefined();
    // The control: the same config with the server enabled does carry the handle, so the assertion
    // above is about the absence of an attached server, not about the field never being written.
    const on = await createChatMcp(input({ docs: server() }));
    assertDefined(on.state.prompts, "state.prompts");
  });

  test("AC-2 ids lists the enabled configured servers in row order", async () => {
    install({});
    const chat = await createChatMcp(input({ docs: server(), tickets: server({ command: "tickets-mcp" }) }));
    const prompts = chat.state.prompts;
    assertDefined(prompts, "state.prompts");
    expect(prompts.ids).toEqual(["docs", "tickets"]);
    // The same list the resources handle carries: a menu row and a mention name the same servers.
    expect(prompts.ids).toEqual([...(chat.state.resources?.ids ?? [])]);
  });
});

describe("createChatMcp state.prompts.entries", () => {
  test("AC-3/4 entries dispatches once with the configured timeout and passes the listing back", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    const listed = await prompts.entries("docs", "/w");
    expect(stub.promptEntries).toHaveBeenCalledTimes(1);
    expect(stub.promptEntries.mock.calls[0]).toEqual(["docs", "/w", { timeoutMs: DOCS_TIMEOUT_MS }]);
    // The pool's own array, not a rebuilt copy: nothing between the two layers edits a listing.
    expect(listed).toBe(PROMPTS);
  });

  test("AC-5 entries asks the docs provider's tools with the workdir", async () => {
    const docs = ownToolProvider("docs");
    const { prompts } = await chatWith({ providers: [docs.provider], pool: stubPool() });
    await prompts.entries("docs", "/w");
    expect(docs.tools).toHaveBeenCalledTimes(1);
    expect(docs.tools.mock.calls[0]).toEqual(["/w"]);
  });

  test("AC-6 a provider offering only the built-in resource tools authorizes no prompts", async () => {
    const stub = stubPool();
    const docs = builtinOnlyProvider("docs");
    const { prompts } = await chatWith({ providers: [docs.provider], pool: stub });
    // The precondition: the provider DOES offer tools — both of them 2a's own. The gate is about
    // the marker, not about an empty list.
    const offered = await docs.provider.tools("/w");
    expect(offered.map((tool) => tool.localName)).toEqual(["list_resources", "read_resource"]);
    expect(offered.every((tool) => tool.builtin === true)).toBe(true);
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-7 a provider discovering no tools resolves undefined, without a pool listing", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [emptyProvider("docs").provider], pool: stub });
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-8 a provider whose tools rejects resolves undefined, without a pool listing", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [rejectingProvider("docs").provider], pool: stub });
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-9 an id no provider has resolves undefined, without a pool listing", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.entries("ghost", "/w")).toBeUndefined();
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-10 a listing that rejects resolves undefined rather than rejecting", async () => {
    const stub = stubPool();
    stub.promptEntries.mockImplementation(async () => {
      throw new Error("listing failed");
    });
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
  });

  test("AC-10 a listing that resolves undefined past its deadline resolves undefined", async () => {
    const stub = stubPool();
    // What the pool's own deadline leaves behind: no rows, no rejection.
    stub.promptEntries.mockImplementation(async () => undefined);
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
    expect(stub.promptEntries).toHaveBeenCalledTimes(1);
  });

  test("entries over a pool whose promptEntries read throws resolves undefined", async () => {
    const stub = poolWithThrowingGetter("promptEntries");
    // The precondition: reading the member really does throw, so the assertion below is about a
    // failure the chat survived rather than about a member that was simply absent.
    expect(() => stub.pool.promptEntries).toThrow("promptEntries exploded on read");
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
  });
});

describe("createChatMcp state.prompts.get", () => {
  test("AC-11/12 get dispatches once with the configured timeout and passes the answer back", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    const answer = await prompts.get("docs", "/w", "review", { file: "a.ts" });
    expect(stub.getPrompt).toHaveBeenCalledTimes(1);
    expect(stub.getPrompt.mock.calls[0]).toEqual([
      "docs",
      "/w",
      "review",
      { file: "a.ts" },
      { timeoutMs: DOCS_TIMEOUT_MS },
    ]);
    expect(answer).toBe(ANSWER);
  });

  test("AC-13 a provider offering only the built-in resource tools refuses the prompt", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [builtinOnlyProvider("docs").provider], pool: stub });
    expect(await prompts.get("docs", "/w", "review", { file: "a.ts" })).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });

  test("AC-14 a pool written before prompts refuses the prompt", async () => {
    const legacy = legacyPool();
    // The precondition: this pool carries neither prompt method at all, so the refusal is the
    // methods' absence and not a stub answering with it.
    expect(legacy.pool.getPrompt).toBeUndefined();
    expect(legacy.pool.promptEntries).toBeUndefined();
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: legacy });
    expect(await prompts.get("docs", "/w", "review", { file: "a.ts" })).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(legacy.getPrompt).not.toHaveBeenCalled();
  });

  test("get for an id this chat never attached refuses the prompt", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.get("ghost", "/w", "review", {})).toEqual({
      ok: false,
      reason: 'MCP server "ghost" offers no prompts to this chat',
    });
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });

  test("get over a provider whose tools rejects refuses the prompt", async () => {
    const stub = stubPool();
    const { prompts } = await chatWith({ providers: [rejectingProvider("docs").provider], pool: stub });
    expect(await prompts.get("docs", "/w", "review", {})).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });

  test("get over a pool whose getPrompt rejects answers the refusal rather than rejecting", async () => {
    const stub = stubPool();
    stub.getPrompt.mockImplementation(async () => {
      throw new Error("get failed");
    });
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.get("docs", "/w", "review", {})).toEqual({ ok: false, reason: NO_PROMPTS });
  });

  test("get over a pool whose getPrompt read throws refuses the prompt", async () => {
    const stub = poolWithThrowingGetter("getPrompt");
    // The precondition: reading the member really does throw, so the refusal below is one the chat
    // produced rather than the answer to a member that was simply absent.
    expect(() => stub.pool.getPrompt).toThrow("getPrompt exploded on read");
    const { prompts } = await chatWith({ providers: [ownToolProvider("docs").provider], pool: stub });
    expect(await prompts.get("docs", "/w", "review", { file: "a.ts" })).toEqual({ ok: false, reason: NO_PROMPTS });
  });
});

describe("createChatMcp state.prompts — the gate is asked, not remembered", () => {
  test("every operation asks the provider's tools again", async () => {
    const docs = ownToolProvider("docs");
    const { prompts } = await chatWith({ providers: [docs.provider], pool: stubPool() });
    await prompts.entries("docs", "/w");
    await prompts.entries("docs", "/w");
    await prompts.get("docs", "/w", "review", {});
    // One question per operation: the gate is 2a's answer for THIS call, not a decision this layer
    // remembers from an earlier one.
    expect(docs.tools).toHaveBeenCalledTimes(3);
    expect(docs.tools.mock.calls).toEqual([["/w"], ["/w"], ["/w"]]);
  });
});

describe("createChatMcp state.prompts over the real createMcpProviders", () => {
  const SCHEMA = { type: "object" };

  /** The tool this server discovered. */
  const SEARCH = { name: "search", description: "search", inputSchema: SCHEMA };

  /** The pool 2a's provider reads: one tool this server discovered, `search`. */
  function poolWithSearch() {
    const stub = stubPool();
    stub.listTools.mockImplementation(async () => [SEARCH]);
    return stub;
  }

  /** A lock listing `docs`, admitting the given names at their tool hash. */
  function lockAdmitting(...names: readonly string[]): McpLockFile {
    return {
      version: MCP_LOCK_VERSION,
      servers: { docs: Object.fromEntries(names.map((name) => [name, toolHash(SEARCH)])) },
    };
  }

  test("AC-15 a lock admitting none of the server's tools leaves the prompts unoffered", async () => {
    const stub = poolWithSearch();
    install({ pool: stub });
    _chatMcpDeps.readLock = async () => ({ version: MCP_LOCK_VERSION, servers: { docs: {} } });
    const chat = await createChatMcp(input({ docs: server() }));
    // The precondition this test is about: the pool DOES list a tool, so the refusal is the lock's.
    expect(await stub.listTools("docs", "/w")).toHaveLength(1);
    const prompts = chat.state.prompts;
    assertDefined(prompts, "state.prompts");
    expect(await prompts.entries("docs", "/w")).toBeUndefined();
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-16 a lock admitting search leaves the prompts offered and dispatched", async () => {
    const stub = poolWithSearch();
    install({ pool: stub });
    _chatMcpDeps.readLock = async () => lockAdmitting("search");
    const chat = await createChatMcp(input({ docs: server() }));
    const prompts = chat.state.prompts;
    assertDefined(prompts, "state.prompts");
    expect(await prompts.entries("docs", "/w")).toEqual(PROMPTS);
    expect(stub.promptEntries).toHaveBeenCalledTimes(1);
  });
});

describe("createChatMcp state.prompts — the resource surface is unchanged", () => {
  test("AC-17 a legacy pool still leaves state.resources in place", async () => {
    install({ pool: legacyPool() });
    const chat = await createChatMcp(input({ docs: server() }));
    const resources = chat.state.resources;
    assertDefined(resources, "state.resources");
    expect(resources.ids).toEqual(["docs"]);
    const prompts = chat.state.prompts;
    assertDefined(prompts, "state.prompts");
    expect(prompts.ids).toEqual(["docs"]);
  });
});
