/**
 * `McpPool.resourceEntries` (US-001): the pool's resource listing as structured data, for a host
 * whose picker lists the resources instead of spending a turn reading them as text.
 *
 * Kept apart from `pool-resources.test.ts` because it protects a different contract. The three 2a
 * operations answer model-facing text and are asserted unchanged there; this one answers the
 * server's own {@link McpResourceList}, never a throw, and never a second dispatch — so its failures
 * are absences (`undefined`) rather than error results, and the tests below pin every path that can
 * produce one.
 *
 * The last describe runs the same call over a real connection: `createMcpPool` over a url server,
 * with `_mcpTransportDeps.create` swapped for the in-memory fixture's client transport exactly as
 * `connect.test.ts` does, so the forwarding through the shared connection layer is exercised too.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { McpCallError } from "#src/mcp/errors";
import { createMcpPool, type McpPool } from "#src/mcp/pool";
import { formatResourceContents, formatResourceList } from "#src/mcp/resource-text";
import type { McpServerConnection } from "#src/mcp/server-types";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type { McpResourceContents, McpResourceList } from "#src/mcp/types";
import { type ConnectArgs, fakeConnection, stdioServer } from "#test/helpers/mcp-pool-fakes";
import { type FixtureResources, inMemoryServer } from "#test/helpers/mcp-servers";

const WORKDIR = "/w";
const DOCS = "docs";
const retry = { maxAttempts: 1, baseDelayMs: 1 };
const budget = { timeoutMs: 500 };
const docsUri = "file:///docs/a.md";

const oneList: McpResourceList = {
  resources: [{ uri: docsUri, name: "a.md", mimeType: "text/markdown", description: "The first doc" }],
  templates: [{ uriTemplate: "db://users/{id}", name: "user" }],
};
const oneContents: McpResourceContents = [{ uri: docsUri, mimeType: "text/markdown", text: "# A" }];

/** The listing operation this pool always has; `McpPool` keeps it optional for a host's own pool. */
type ListingPool = ReturnType<typeof createMcpPool> & Required<Pick<McpPool, "resourceEntries">>;

/** The same pool with all three text resource operations named, for the tests that read them. */
type ResourcePool = ReturnType<typeof createMcpPool> &
  Required<Pick<McpPool, "resourceEntries" | "resources" | "listResources" | "readResource">>;

/**
 * `createMcpPool`'s pool with `resourceEntries` named. Asserted once here, so that a pool which
 * stopped implementing the listing could not pass every body as "an absent capability".
 */
function narrowed(opts: Parameters<typeof createMcpPool>[0]): ListingPool {
  const pool = createMcpPool(opts);
  const { resourceEntries } = pool;
  if (resourceEntries === undefined) throw new Error("createMcpPool must implement resourceEntries");
  return Object.assign(pool, { resourceEntries });
}

/**
 * The same pool with the three 2a operations named as well, for the tests that compare their answers
 * either side of a `resourceEntries` call: they are optional on `McpPool`, this pool implements them.
 */
function textOps(opts: Parameters<typeof createMcpPool>[0]): ResourcePool {
  const pool = narrowed(opts);
  const { resources, listResources, readResource } = pool;
  if (resources === undefined || listResources === undefined || readResource === undefined) {
    throw new Error("createMcpPool must implement resources, listResources and readResource");
  }
  return Object.assign(pool, { resources, listResources, readResource });
}

/** A fake connection carrying the resource members, over the shared fake every pool test uses. */
function resourceConnection(
  args: ConnectArgs,
  behaviour: {
    resources?: boolean;
    listResources?: McpServerConnection["listResources"];
    readResource?: McpServerConnection["readResource"];
  } = {},
): McpServerConnection {
  return Object.assign(fakeConnection(args).connection, {
    resources: behaviour.resources ?? true,
    listResources: behaviour.listResources ?? (async () => oneList),
    readResource: behaviour.readResource ?? (async () => oneContents),
  });
}

/** A pool over one server `docs`, connected through `make`. */
function poolOver(
  make: (args: ConnectArgs) => McpServerConnection,
  servers: Record<string, McpServerConfig> = { [DOCS]: stdioServer },
): ListingPool {
  return narrowed({ servers, retry, connectServer: async (args) => make(args) });
}

/** The connecting pool the tests need to count: how many times a connection was attempted. */
function countingPool(make: (args: ConnectArgs) => McpServerConnection): { pool: ListingPool; connects: () => number } {
  let connects = 0;
  return {
    pool: narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => {
        connects++;
        return make(args);
      },
    }),
    connects: () => connects,
  };
}

describe("createMcpPool resourceEntries answers the structured listing", () => {
  test("AC-1: answers the connection's own list, resource uri and name with the template's uriTemplate", async () => {
    const pool = poolOver((args) => resourceConnection(args));
    const entries = await pool.resourceEntries(DOCS, WORKDIR, budget);
    expect(entries).toEqual(oneList);
    expect(entries?.resources[0]?.uri).toBe(docsUri);
    expect(entries?.resources[0]?.name).toBe("a.md");
    expect(entries?.templates[0]?.uriTemplate).toBe("db://users/{id}");
    await pool.close();
  });

  test("AC-2: asks the connection once, with exactly the caller's timeoutMs", async () => {
    const asked: { timeoutMs: number }[] = [];
    const pool = poolOver((args) =>
      resourceConnection(args, {
        listResources: async (opts) => {
          asked.push(opts);
          return oneList;
        },
      }),
    );
    await pool.resourceEntries(DOCS, WORKDIR, budget);
    expect(asked).toHaveLength(1);
    expect(asked).toEqual([{ timeoutMs: 500 }]);
    await pool.close();
  });

  test("a server that lists nothing answers an empty listing, not undefined", async () => {
    const empty: McpResourceList = { resources: [], templates: [] };
    const pool = poolOver((args) => resourceConnection(args, { listResources: async () => empty }));
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toEqual(empty);
    await pool.close();
  });
});

describe("createMcpPool resourceEntries answers undefined wherever no listing is reachable", () => {
  test("AC-3: a server id the pool does not know resolves undefined without connecting", async () => {
    const { pool, connects } = countingPool((args) => resourceConnection(args));
    expect(await pool.resourceEntries("nope", WORKDIR, budget)).toBeUndefined();
    expect(connects()).toBe(0);
    await pool.close();
  });

  test("AC-4: a server whose connect fails resolves undefined and does not throw", async () => {
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async () => {
        throw new Error("no");
      },
    });
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });

  test("a host pre-connect refusal resolves undefined rather than rejecting", async () => {
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => resourceConnection(args),
      beforeConnect: async () => {
        throw new Error("this repository is not trusted");
      },
    });
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });

  test("AC-5: a connection without the resources capability resolves undefined, its listResources unasked", async () => {
    let asked = 0;
    const pool = poolOver((args) =>
      // The verb is present and the capability is absent: the capability is what decides.
      Object.assign(fakeConnection(args).connection, {
        listResources: async () => {
          asked++;
          return oneList;
        },
      }),
    );
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    expect(asked).toBe(0);
    await pool.close();
  });

  test("a connection advertising resources but carrying no listResources verb resolves undefined", async () => {
    const pool = poolOver((args) => Object.assign(fakeConnection(args).connection, { resources: true }));
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });

  test("AC-6: a rejected listResources resolves undefined and does not throw", async () => {
    const pool = poolOver((args) =>
      resourceConnection(args, {
        listResources: async () => {
          throw new McpCallError("MCP resource list failed: the catalog is unavailable");
        },
      }),
    );
    expect(await pool.resourceEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });
});

describe("createMcpPool resourceEntries deadline", () => {
  /** A connection that never answers `resources/list`, counting the asks it received. */
  function hanging(): { pool: ListingPool; asked: () => number } {
    let asked = 0;
    return {
      pool: poolOver((args) =>
        resourceConnection(args, {
          listResources: () => {
            asked++;
            return new Promise<McpResourceList>(() => {});
          },
        }),
      ),
      asked: () => asked,
    };
  }

  test("AC-7: a never-settling listing resolves undefined after the deadline", async () => {
    const { pool } = hanging();
    const started = Date.now();
    expect(await pool.resourceEntries(DOCS, WORKDIR, { timeoutMs: 100 })).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await pool.close();
  });

  test("AC-8: a listing that ran out of time was asked exactly once and is not re-sent", async () => {
    const { pool, asked } = hanging();
    await pool.resourceEntries(DOCS, WORKDIR, { timeoutMs: 100 });
    expect(asked()).toBe(1);
    await pool.close();
  });
});

describe("createMcpPool's three text resource operations are unchanged by resourceEntries", () => {
  test("AC-9: listResources answers what it answered before, formatResourceList of the same list", async () => {
    const pool = textOps({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => resourceConnection(args),
    });
    const before = await pool.listResources(DOCS, WORKDIR, { timeoutMs: 1000, maxBytes: 1000 });
    await pool.resourceEntries(DOCS, WORKDIR, budget);
    const after = await pool.listResources(DOCS, WORKDIR, { timeoutMs: 1000, maxBytes: 1000 });
    expect(after).toEqual(before);
    expect(after.isError).toBe(false);
    expect(after.content).toBe(formatResourceList(oneList));
    await pool.close();
  });

  test("AC-10: readResource answers what it answered before, isError false with the formatted contents", async () => {
    const pool = textOps({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => resourceConnection(args),
    });
    const readBudget = { timeoutMs: 1000, maxBytes: 1000 };
    const before = await pool.readResource(DOCS, WORKDIR, docsUri, readBudget);
    await pool.resourceEntries(DOCS, WORKDIR, budget);
    const after = await pool.readResource(DOCS, WORKDIR, docsUri, readBudget);
    expect(after).toEqual(before);
    expect(after.isError).toBe(false);
    expect(after.content).toBe(formatResourceContents(oneContents));
    await pool.close();
  });

  test("AC-11: resources still reports true for the same server and workdir", async () => {
    const pool = textOps({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => resourceConnection(args),
    });
    const before = await pool.resources(DOCS, WORKDIR);
    await pool.resourceEntries(DOCS, WORKDIR, budget);
    expect(await pool.resources(DOCS, WORKDIR)).toBe(before);
    expect(before).toBe(true);
    await pool.close();
  });
});

/** A url server: the fixture's in-memory transport is reached through `_mcpTransportDeps.create`. */
const URL_SERVER: McpServerConfig = {
  url: "https://mcp.example.test/mcp",
  headers: {},
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

const DOC_B = "file:///docs/b.md";
const FIXTURE_RESOURCES: FixtureResources = {
  list: [
    { uri: docsUri, name: "a.md", mimeType: "text/markdown", description: "The first doc" },
    { uri: DOC_B, name: "b.md" },
  ],
  read: (uri) => ({ contents: [{ uri, mimeType: "text/markdown", text: `the body of ${uri}` }] }),
};

const originalCreate = _mcpTransportDeps.create;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  } finally {
    _mcpTransportDeps.create = originalCreate;
  }
});

describe("createMcpPool resourceEntries over a real connection", () => {
  test("AC-12: answers the fixture's two resources, in the order the fixture serves them", async () => {
    const fixture = await inMemoryServer([], 1000, undefined, undefined, FIXTURE_RESOURCES);
    cleanups.push(() => fixture.server.close());
    _mcpTransportDeps.create = (): TransportHandle => ({
      transport: fixture.clientTransport,
      pid: () => null,
      stderrTail: () => "",
    });
    const pool = narrowed({ servers: { [DOCS]: URL_SERVER } });
    cleanups.push(() => pool.close());
    const entries = await pool.resourceEntries(DOCS, WORKDIR, { timeoutMs: 2000 });
    expect(entries?.resources.map((resource) => resource.uri)).toEqual([docsUri, DOC_B]);
  });
});
