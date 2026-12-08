/**
 * US-004 — `createMcpPromptAccess` and `createMcpResourceAccess` on the public
 * `@nathapp/nax-agent/mcp` entry: the live provider gates and the prompt/resource access handles
 * `nax chat` holds, as reusable factories.
 *
 * Everything enters through the public entry, with the pool and the providers as spies: what this
 * story adds is the gate and the two contracts around it, not the pool's own behaviour. The pair is
 * asymmetric on purpose, and the tests pin the difference. The prompt side never rejects — both pool
 * accessors are read INSIDE the guard. The resource side keeps nax chat's looser behaviour: `entries`
 * reads its accessor unguarded and swallows a rejecting listing, and `read` passes a rejecting pool
 * read through to its caller.
 */
import { describe, expect, mock, test } from "bun:test";
import type { ProviderTool, ToolProvider } from "@nathapp/nax-agent";
import {
  createMcpPromptAccess,
  createMcpResourceAccess,
  type McpAccessInput,
  type McpPromptAccess,
  type McpPromptAnswer,
  type McpPromptInfo,
  type McpResourceAccess,
  type McpResourceList,
  type McpServerCallResult,
} from "@nathapp/nax-agent/mcp";
import type { McpPool } from "#src/mcp/pool";

const DOCS = "docs";
const WORKDIR = "/w";
const TIMEOUT_MS = 5000;
const URI = "mem://a";
const MAX_BYTES = 10;

/** The default fixture's attached servers: `docs` alone, at the one timeout the host configured. */
const SERVERS: McpAccessInput["servers"] = { [DOCS]: { timeoutMs: TIMEOUT_MS } };

/** One row of a server's listing, named from the exported list rather than a new package export. */
type McpResourceInfo = McpResourceList["resources"][number];

const RESOURCE: McpResourceInfo = { uri: URI, name: "a" };
const LISTING: McpResourceList = { resources: [RESOURCE], templates: [] };
const READ: McpServerCallResult = { content: "a", isError: false, bytesPreTruncation: 1 };

const PROMPT: McpPromptInfo = {
  name: "review",
  description: "Review a file",
  arguments: [{ name: "file", required: true }],
};
const PROMPTS: readonly McpPromptInfo[] = [PROMPT];
const ANSWER: McpPromptAnswer = {
  ok: true,
  result: { messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }] },
};

const NO_RESOURCES = 'MCP server "docs" offers no mentionable resources';
const NO_PROMPTS = 'MCP server "docs" offers no prompts to this chat';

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

/**
 * The default fixture's provider: `docs` offers one of its OWN tools plus both built-in resource
 * tools, so the prompt gate is open (an own tool) and the resource gate is open (the markers).
 */
function defaultProvider(id = DOCS) {
  return providerAnswering(id, async () => [
    ownTool("search"),
    builtinToolNamed("list_resources"),
    builtinToolNamed("read_resource"),
  ]);
}

/** A provider offering ONE of the server's own tools and no built-in resource tool. */
function ownToolProvider(id = DOCS) {
  return providerAnswering(id, async () => [ownTool("search")]);
}

/** A provider offering only 2a's two built-in resource tools — the ones that never authorize a prompt. */
function builtinOnlyProvider(id = DOCS) {
  return providerAnswering(id, async () => [builtinToolNamed("list_resources"), builtinToolNamed("read_resource")]);
}

/** A provider whose own tool took the built-in's NAME: `read_resource` with no marker. */
function shadowResourceProvider(id = DOCS) {
  return providerAnswering(id, async () => [ownTool("read_resource")]);
}

/** A provider whose `tools()` rejects: a connection that cannot say what it offers. */
function rejectingProvider(id = DOCS) {
  return providerAnswering(id, async () => {
    throw new Error("connect failed");
  });
}

type PoolPromptEntries = NonNullable<McpPool["promptEntries"]>;
type PoolGetPrompt = NonNullable<McpPool["getPrompt"]>;
type PoolResourceEntries = NonNullable<McpPool["resourceEntries"]>;
type PoolReadResource = NonNullable<McpPool["readResource"]>;

/** The pool the handles are wired to, with every operation these factories dispatch through. */
function stubPool() {
  const promptEntries = mock<PoolPromptEntries>(async () => PROMPTS);
  const getPrompt = mock<PoolGetPrompt>(async () => ANSWER);
  const resourceEntries = mock<PoolResourceEntries>(async () => LISTING);
  const readResource = mock<PoolReadResource>(async () => READ);
  const pool: McpPool = {
    listTools: async () => [],
    call: async () => ({ content: "", isError: false, bytesPreTruncation: 0 }),
    events: () => [],
    close: async () => {},
    promptEntries,
    getPrompt,
    resourceEntries,
    readResource,
  };
  return { pool, promptEntries, getPrompt, resourceEntries, readResource };
}

/** The pool a host wrote before prompts existed: both prompt members absent, not stubbed. */
function legacyPromptPool() {
  const stub = stubPool();
  const pool: McpPool = {
    listTools: stub.pool.listTools,
    call: stub.pool.call,
    events: stub.pool.events,
    close: stub.pool.close,
    resourceEntries: stub.pool.resourceEntries,
    readResource: stub.pool.readResource,
  };
  return { ...stub, pool };
}

/** The pool a host wrote without resource operations at all: both members absent, not stubbed. */
function resourcelessPool() {
  const stub = stubPool();
  const pool: McpPool = {
    listTools: stub.pool.listTools,
    call: stub.pool.call,
    events: stub.pool.events,
    close: stub.pool.close,
    promptEntries: stub.pool.promptEntries,
    getPrompt: stub.pool.getPrompt,
  };
  return { ...stub, pool };
}

/**
 * A pool whose member is an accessor that throws when READ. A host may implement `McpPool` with a
 * getter, so the read itself is a failure mode both contracts must survive — the method being absent
 * and the method being unreadable are one fact to a caller.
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

/** The access input: `docs` attached at its timeout, over the given providers and pool. */
function inputOf(args: {
  providers: readonly ToolProvider[];
  pool: McpPool;
  ids?: readonly string[];
  servers?: McpAccessInput["servers"];
}): McpAccessInput {
  return {
    ids: args.ids ?? [DOCS],
    servers: args.servers ?? SERVERS,
    providers: args.providers,
    pool: args.pool,
  };
}

/** The default fixture: the provider above and a stubbed pool, both gates open. */
function promptsOf(overrides: { providers?: readonly ToolProvider[]; pool?: McpPool } = {}): McpPromptAccess {
  return createMcpPromptAccess(
    inputOf({
      providers: overrides.providers ?? [defaultProvider().provider],
      pool: overrides.pool ?? stubPool().pool,
    }),
  );
}

/** The default fixture, resource side: the same provider and pool, so only the handle differs. */
function resourcesOf(overrides: { providers?: readonly ToolProvider[]; pool?: McpPool } = {}): McpResourceAccess {
  return createMcpResourceAccess(
    inputOf({
      providers: overrides.providers ?? [defaultProvider().provider],
      pool: overrides.pool ?? stubPool().pool,
    }),
  );
}

describe("createMcpPromptAccess — the handle", () => {
  test("carries the attached server ids in the host's order", () => {
    const access = createMcpPromptAccess(
      inputOf({
        ids: [DOCS, "tickets"],
        servers: { [DOCS]: { timeoutMs: TIMEOUT_MS }, tickets: { timeoutMs: TIMEOUT_MS } },
        providers: [ownToolProvider().provider],
        pool: stubPool().pool,
      }),
    );
    expect(access.ids).toEqual([DOCS, "tickets"]);
  });
});

describe("createMcpPromptAccess.entries", () => {
  test("AC-1 dispatches once with the server's configured timeout", async () => {
    const stub = stubPool();
    await promptsOf({ pool: stub.pool }).entries(DOCS, WORKDIR);
    expect(stub.promptEntries).toHaveBeenCalledTimes(1);
    expect(stub.promptEntries.mock.calls[0]).toEqual([DOCS, WORKDIR, { timeoutMs: TIMEOUT_MS }]);
  });

  test("AC-2 resolves the pool's own listing, not a rebuilt copy", async () => {
    const stub = stubPool();
    const listed = await promptsOf({ pool: stub.pool }).entries(DOCS, WORKDIR);
    expect(listed).toBe(PROMPTS);
  });

  test("AC-3 resolves undefined when the provider offers only the built-in resource tools", async () => {
    const docs = builtinOnlyProvider();
    // The precondition: the provider DOES offer tools — both of them 2a's own, so the gate is about
    // the marker rather than about an empty list.
    const offered = await docs.provider.tools(WORKDIR);
    expect(offered.map((tool) => tool.localName)).toEqual(["list_resources", "read_resource"]);
    expect(offered.every((tool) => tool.builtin === true)).toBe(true);
    expect(await promptsOf({ providers: [docs.provider] }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("AC-4 does not ask the pool when the provider offers only the built-in tools", async () => {
    const stub = stubPool();
    await promptsOf({ providers: [builtinOnlyProvider().provider], pool: stub.pool }).entries(DOCS, WORKDIR);
    expect(stub.promptEntries).not.toHaveBeenCalled();
  });

  test("AC-5 resolves undefined when reading the pool's promptEntries throws", async () => {
    const stub = poolWithThrowingGetter("promptEntries");
    // The precondition: the read really does throw, so the absence below is one the handle survived
    // rather than the answer to a member that was simply missing.
    expect(() => stub.pool.promptEntries).toThrow("promptEntries exploded on read");
    expect(await promptsOf({ pool: stub.pool }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("AC-22 resolves undefined when the pool has no promptEntries at all", async () => {
    const legacy = legacyPromptPool();
    // The precondition: absent, not a stub answering with the absence.
    expect(legacy.pool.promptEntries).toBeUndefined();
    expect(await promptsOf({ pool: legacy.pool }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("resolves undefined when the pool's listing rejects", async () => {
    const stub = stubPool();
    stub.promptEntries.mockImplementation(async () => {
      throw new Error("listing failed");
    });
    expect(await promptsOf({ pool: stub.pool }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("asks the provider's tools again on every call — the gate is asked, not remembered", async () => {
    const docs = ownToolProvider();
    const access = promptsOf({ providers: [docs.provider] });
    await access.entries(DOCS, WORKDIR);
    await access.entries(DOCS, WORKDIR);
    expect(docs.tools).toHaveBeenCalledTimes(2);
    expect(docs.tools.mock.calls).toEqual([[WORKDIR], [WORKDIR]]);
  });
});

describe("createMcpPromptAccess.get", () => {
  test("AC-6 dispatches once with the server's timeout and returns the pool's answer", async () => {
    const stub = stubPool();
    const answer = await promptsOf({ pool: stub.pool }).get(DOCS, WORKDIR, "review", { file: "a.ts" });
    expect(stub.getPrompt).toHaveBeenCalledTimes(1);
    expect(stub.getPrompt.mock.calls[0]).toEqual([
      DOCS,
      WORKDIR,
      "review",
      { file: "a.ts" },
      { timeoutMs: TIMEOUT_MS },
    ]);
    expect(answer).toBe(ANSWER);
  });

  test("AC-7 refuses when the provider offers only the built-in resource tools", async () => {
    const stub = stubPool();
    const answer = await promptsOf({ providers: [builtinOnlyProvider().provider], pool: stub.pool }).get(
      DOCS,
      WORKDIR,
      "review",
      {},
    );
    expect(answer).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });

  test("AC-8 refuses for an id the host never attached", async () => {
    expect(await promptsOf().get("absent", WORKDIR, "review", {})).toEqual({
      ok: false,
      reason: 'MCP server "absent" offers no prompts to this chat',
    });
  });

  test("AC-9 does not ask the pool for an id the host never attached", async () => {
    const stub = stubPool();
    await promptsOf({ pool: stub.pool }).get("absent", WORKDIR, "review", {});
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });

  test("AC-10 does not ask any provider's tools for an id the host never attached", async () => {
    const docs = ownToolProvider();
    await promptsOf({ providers: [docs.provider] }).get("absent", WORKDIR, "review", {});
    expect(docs.tools).not.toHaveBeenCalled();
  });

  test("AC-11 refuses rather than rejecting when the pool's getPrompt rejects", async () => {
    const stub = stubPool();
    stub.getPrompt.mockImplementation(async () => {
      throw new Error("get failed");
    });
    expect(await promptsOf({ pool: stub.pool }).get(DOCS, WORKDIR, "review", {})).toEqual({
      ok: false,
      reason: NO_PROMPTS,
    });
  });

  test("AC-23 refuses when the pool has no getPrompt at all", async () => {
    const legacy = legacyPromptPool();
    // The precondition: absent, not a stub answering with the refusal.
    expect(legacy.pool.getPrompt).toBeUndefined();
    expect(await promptsOf({ pool: legacy.pool }).get(DOCS, WORKDIR, "review", {})).toEqual({
      ok: false,
      reason: NO_PROMPTS,
    });
  });

  test("AC-23 refuses when reading the pool's getPrompt throws", async () => {
    const stub = poolWithThrowingGetter("getPrompt");
    // The precondition: the read really does throw, so the refusal is one the handle produced.
    expect(() => stub.pool.getPrompt).toThrow("getPrompt exploded on read");
    expect(await promptsOf({ pool: stub.pool }).get(DOCS, WORKDIR, "review", {})).toEqual({
      ok: false,
      reason: NO_PROMPTS,
    });
  });
});

describe("createMcpResourceAccess — the handle", () => {
  test("carries the attached server ids in the host's order", () => {
    const access = createMcpResourceAccess(
      inputOf({
        ids: [DOCS, "tickets"],
        servers: { [DOCS]: { timeoutMs: TIMEOUT_MS }, tickets: { timeoutMs: TIMEOUT_MS } },
        providers: [ownToolProvider().provider],
        pool: stubPool().pool,
      }),
    );
    expect(access.ids).toEqual([DOCS, "tickets"]);
  });
});

describe("createMcpResourceAccess.entries", () => {
  test("AC-12 dispatches once with the server's configured timeout", async () => {
    const stub = stubPool();
    await resourcesOf({ pool: stub.pool }).entries(DOCS, WORKDIR);
    expect(stub.resourceEntries).toHaveBeenCalledTimes(1);
    expect(stub.resourceEntries.mock.calls[0]).toEqual([DOCS, WORKDIR, { timeoutMs: TIMEOUT_MS }]);
  });

  test("AC-13 resolves the listing's resources", async () => {
    const stub = stubPool();
    const listed = await resourcesOf({ pool: stub.pool }).entries(DOCS, WORKDIR);
    expect(listed).toEqual([RESOURCE]);
    // The pool's own array, not a rebuilt copy: nothing between the two layers edits a listing.
    expect(listed).toBe(LISTING.resources);
  });

  test("AC-14 resolves undefined when the provider's tools() rejects", async () => {
    const stub = stubPool();
    expect(
      await resourcesOf({ providers: [rejectingProvider().provider], pool: stub.pool }).entries(DOCS, WORKDIR),
    ).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });

  test("AC-24 resolves undefined when the pool's listing rejects", async () => {
    const stub = stubPool();
    stub.resourceEntries.mockImplementation(async () => {
      throw new Error("listing failed");
    });
    expect(await resourcesOf({ pool: stub.pool }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("resolves undefined when the pool has no resourceEntries at all", async () => {
    const resourceless = resourcelessPool();
    // The precondition: absent, not a stub answering with the absence.
    expect(resourceless.pool.resourceEntries).toBeUndefined();
    expect(await resourcesOf({ pool: resourceless.pool }).entries(DOCS, WORKDIR)).toBeUndefined();
  });

  test("resolves undefined when the provider offers no built-in list_resources", async () => {
    const stub = stubPool();
    // The server's OWN tools open the prompt gate but never the resource one: the marker decides.
    expect(
      await resourcesOf({ providers: [ownToolProvider().provider], pool: stub.pool }).entries(DOCS, WORKDIR),
    ).toBeUndefined();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
  });
});

describe("createMcpResourceAccess.read", () => {
  test("AC-15 dispatches once with the server's timeout and the caller's byte cap", async () => {
    const stub = stubPool();
    const answer = await resourcesOf({ pool: stub.pool }).read(DOCS, WORKDIR, URI, MAX_BYTES);
    expect(stub.readResource).toHaveBeenCalledTimes(1);
    expect(stub.readResource.mock.calls[0]).toEqual([
      DOCS,
      WORKDIR,
      URI,
      { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES },
    ]);
    expect(answer).toBe(READ);
  });

  test("AC-16 answers isError when the server's own tool took the read_resource name", async () => {
    const docs = shadowResourceProvider();
    // The precondition: the NAME is in the listing — the marker is what the gate reads, so a name
    // that matches must still not open the door.
    const offered = await docs.provider.tools(WORKDIR);
    expect(offered.map((tool) => tool.localName)).toEqual(["read_resource"]);
    expect(offered[0]?.builtin).toBeUndefined();
    const answer = await resourcesOf({ providers: [docs.provider] }).read(DOCS, WORKDIR, URI, MAX_BYTES);
    expect(answer.isError).toBe(true);
  });

  test("AC-17 answers that shadow-tool read with the resource refusal text", async () => {
    const answer = await resourcesOf({ providers: [shadowResourceProvider().provider] }).read(
      DOCS,
      WORKDIR,
      URI,
      MAX_BYTES,
    );
    expect(answer.content).toBe(NO_RESOURCES);
  });

  test("AC-18 does not ask the pool for that shadow-tool read", async () => {
    const stub = stubPool();
    await resourcesOf({ providers: [shadowResourceProvider().provider], pool: stub.pool }).read(
      DOCS,
      WORKDIR,
      URI,
      MAX_BYTES,
    );
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-19 propagates a rejecting pool read to the caller", async () => {
    const down = new Error("down");
    const stub = stubPool();
    stub.readResource.mockImplementation(async () => {
      throw down;
    });
    // Today's behaviour, kept: the expander turns this rejection into a `refused` record, so the
    // handle must neither swallow it nor replace it with a refusal of its own.
    await expect(resourcesOf({ pool: stub.pool }).read(DOCS, WORKDIR, URI, MAX_BYTES)).rejects.toBe(down);
  });

  test("refuses when the pool has no readResource at all", async () => {
    const resourceless = resourcelessPool();
    // The precondition: absent, not a stub answering with the refusal.
    expect(resourceless.pool.readResource).toBeUndefined();
    const answer = await resourcesOf({ pool: resourceless.pool }).read(DOCS, WORKDIR, URI, MAX_BYTES);
    expect(answer).toEqual({
      content: NO_RESOURCES,
      isError: true,
      bytesPreTruncation: Buffer.byteLength(NO_RESOURCES, "utf8"),
    });
  });
});

describe("both handles — an id with no provider, and a provider that cannot answer", () => {
  test("AC-20 an id no provider has offers nothing and dispatches nothing", async () => {
    const stub = stubPool();
    // The server IS attached (it is in `servers`); what is missing is a provider of that id.
    const providers = [ownToolProvider("tickets").provider];
    const prompts = createMcpPromptAccess(inputOf({ providers, pool: stub.pool }));
    const resources = createMcpResourceAccess(inputOf({ providers, pool: stub.pool }));

    expect(await prompts.entries(DOCS, WORKDIR)).toBeUndefined();
    expect(await prompts.get(DOCS, WORKDIR, "review", {})).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(await resources.entries(DOCS, WORKDIR)).toBeUndefined();
    const read = await resources.read(DOCS, WORKDIR, URI, MAX_BYTES);
    expect(read.isError).toBe(true);
    expect(read.content).toBe(NO_RESOURCES);

    expect(stub.promptEntries).not.toHaveBeenCalled();
    expect(stub.getPrompt).not.toHaveBeenCalled();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("AC-21 a provider whose tools() rejects offers nothing and dispatches nothing", async () => {
    const stub = stubPool();
    const providers = [rejectingProvider().provider];
    const prompts = createMcpPromptAccess(inputOf({ providers, pool: stub.pool }));
    const resources = createMcpResourceAccess(inputOf({ providers, pool: stub.pool }));

    expect(await prompts.entries(DOCS, WORKDIR)).toBeUndefined();
    expect(await prompts.get(DOCS, WORKDIR, "review", {})).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(await resources.entries(DOCS, WORKDIR)).toBeUndefined();
    const read = await resources.read(DOCS, WORKDIR, URI, MAX_BYTES);
    expect(read.isError).toBe(true);
    expect(read.content).toBe(NO_RESOURCES);

    expect(stub.promptEntries).not.toHaveBeenCalled();
    expect(stub.getPrompt).not.toHaveBeenCalled();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
    expect(stub.readResource).not.toHaveBeenCalled();
  });

  test("an id absent from `servers` costs neither a pool request nor a provider question", async () => {
    const stub = stubPool();
    const docs = ownToolProvider();
    const prompts = createMcpPromptAccess(inputOf({ providers: [docs.provider], pool: stub.pool }));
    const resources = createMcpResourceAccess(inputOf({ providers: [docs.provider], pool: stub.pool }));

    expect(await prompts.entries("ghost", WORKDIR)).toBeUndefined();
    expect(await prompts.get("ghost", WORKDIR, "review", {})).toEqual({
      ok: false,
      reason: 'MCP server "ghost" offers no prompts to this chat',
    });
    expect(await resources.entries("ghost", WORKDIR)).toBeUndefined();
    expect((await resources.read("ghost", WORKDIR, URI, MAX_BYTES)).content).toBe(
      'MCP server "ghost" offers no mentionable resources',
    );
    expect(docs.tools).not.toHaveBeenCalled();
    expect(stub.promptEntries).not.toHaveBeenCalled();
    expect(stub.getPrompt).not.toHaveBeenCalled();
    expect(stub.resourceEntries).not.toHaveBeenCalled();
    expect(stub.readResource).not.toHaveBeenCalled();
  });
});

describe("both handles — only an OWN server id is attached", () => {
  /**
   * An id a plain object inherits rather than holds. `servers` is a host's record, so a lookup that
   * reads inherited members would answer `Object.prototype.constructor` (a function) and
   * `__proto__` (an object) as if a server had been attached under those names.
   */
  const INHERITED_IDS = ["constructor", "__proto__"] as const;

  for (const id of INHERITED_IDS) {
    test(`AC-8 "${id}" is not an attached server`, async () => {
      const stub = stubPool();
      // Precondition: the record really does answer this id by inheritance, and a provider answers
      // for it too — so the ONLY thing standing between the id and a pool request is the ownership
      // check, and the gate itself is open.
      expect(Object.hasOwn(SERVERS, id)).toBe(false);
      expect(SERVERS[id]).toBeDefined();
      const providers = [defaultProvider(id).provider];
      const prompts = createMcpPromptAccess(inputOf({ providers, pool: stub.pool }));
      const resources = createMcpResourceAccess(inputOf({ providers, pool: stub.pool }));

      expect(await prompts.entries(id, WORKDIR)).toBeUndefined();
      expect(await prompts.get(id, WORKDIR, "review", {})).toEqual({
        ok: false,
        reason: `MCP server "${id}" offers no prompts to this chat`,
      });
      expect(await resources.entries(id, WORKDIR)).toBeUndefined();
      const read = await resources.read(id, WORKDIR, URI, MAX_BYTES);
      expect(read.isError).toBe(true);
      expect(read.content).toBe(`MCP server "${id}" offers no mentionable resources`);

      expect(stub.promptEntries).not.toHaveBeenCalled();
      expect(stub.getPrompt).not.toHaveBeenCalled();
      expect(stub.resourceEntries).not.toHaveBeenCalled();
      expect(stub.readResource).not.toHaveBeenCalled();
    });
  }

  test("AC-8 an own server id still passes the same guard", async () => {
    // The control: the ownership check above must not refuse a server the host really attached.
    const stub = stubPool();
    expect(Object.hasOwn(SERVERS, DOCS)).toBe(true);
    const prompts = createMcpPromptAccess(inputOf({ providers: [defaultProvider().provider], pool: stub.pool }));
    expect(await prompts.get(DOCS, WORKDIR, "review", {})).toBe(ANSWER);
    expect(stub.getPrompt).toHaveBeenCalledTimes(1);
  });
});
