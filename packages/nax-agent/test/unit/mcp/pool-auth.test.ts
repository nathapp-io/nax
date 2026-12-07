/**
 * The pool's auth resolver and sign-in failures (spec US-003).
 *
 * A host whose sign-in runs elsewhere supplies the credential through `auth`, resolved per open and
 * only for a url server. A connect that reports a sign-in is required is answered at once — one
 * attempt, no backoff, no cached entry — so the next use tries again and chat shows the reason.
 */
import { describe, expect, test } from "bun:test";
import type { McpServerConfig } from "#src/mcp/config-types";
import { McpAuthRequiredError } from "#src/mcp/errors";
import { createMcpPool } from "#src/mcp/pool";
import type { McpAuthHook } from "#src/mcp/types";
import { type ConnectArgs, fakeConnection, stdioServer } from "#test/helpers/mcp-pool-fakes";

const retry = { maxAttempts: 3, baseDelayMs: 1 };
const budget = { timeoutMs: 1000, maxBytes: 100 };
const signInReason = "needs sign-in: run nax mcp login s";

/** A url server: stdio's `command` absent, `url` set. */
const urlServer: McpServerConfig = { ...stdioServer, command: undefined, url: "https://mcp.example.test/mcp" };

const hook: McpAuthHook = { token: async () => "tok-1" };

function noAuthKey(args: ConnectArgs | undefined): boolean {
  return args !== undefined && !Object.hasOwn(args, "auth");
}

describe("createMcpPool auth resolver", () => {
  test("asks the resolver once for a url server, with the server's id and config", async () => {
    const asked: Array<{ serverId: string; server: McpServerConfig }> = [];
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry,
      auth: (serverId, server) => {
        asked.push({ serverId, server });
        return hook;
      },
      connectServer: async (args) => fakeConnection(args).connection,
    });
    expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["t"]);
    expect(asked).toEqual([{ serverId: "s", server: urlServer }]);
    await pool.close();
  });

  test("opens the connection with the hook the resolver returned", async () => {
    const seen: ConnectArgs[] = [];
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry,
      auth: () => hook,
      connectServer: async (args) => {
        seen.push(args);
        return fakeConnection(args).connection;
      },
    });
    await pool.listTools("s", "/w");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.auth).toBe(hook);
    await pool.close();
  });

  test("never asks the resolver for a command server, though it asks it for a url one", async () => {
    const asked: string[] = [];
    const pool = createMcpPool({
      servers: { cmd: stdioServer, web: urlServer },
      retry,
      auth: (serverId) => {
        asked.push(serverId);
        return hook;
      },
      connectServer: async (args) => fakeConnection(args).connection,
    });
    expect((await pool.listTools("cmd", "/w")).map((t) => t.name)).toEqual(["t"]);
    expect(asked).toEqual([]);
    await pool.listTools("web", "/w");
    // The positive control: the resolver is wired up in this very pool, so the empty list above
    // is the command server being skipped rather than a resolver that never runs.
    expect(asked).toEqual(["web"]);
    await pool.close();
  });

  test("passes no auth key to a command server's connect, but does to a url server's", async () => {
    const seen = new Map<string, ConnectArgs>();
    const pool = createMcpPool({
      servers: { cmd: stdioServer, web: urlServer },
      retry,
      auth: () => hook,
      connectServer: async (args) => {
        seen.set(args.serverId, args);
        return fakeConnection(args).connection;
      },
    });
    await pool.listTools("cmd", "/w");
    expect(noAuthKey(seen.get("cmd"))).toBe(true);
    await pool.listTools("web", "/w");
    expect(seen.get("web")?.auth).toBe(hook);
    await pool.close();
  });

  test("passes no auth key when the resolver returns undefined, but does when it returns a hook", async () => {
    const seen = new Map<string, ConnectArgs>();
    const pool = createMcpPool({
      servers: { plain: urlServer, guarded: { ...urlServer, url: "https://mcp.example.test/other" } },
      retry,
      auth: (serverId) => (serverId === "plain" ? undefined : hook),
      connectServer: async (args) => {
        seen.set(args.serverId, args);
        return fakeConnection(args).connection;
      },
    });
    await pool.listTools("plain", "/w");
    expect(noAuthKey(seen.get("plain"))).toBe(true);
    await pool.listTools("guarded", "/w");
    expect(seen.get("guarded")?.auth).toBe(hook);
    await pool.close();
  });
});

/** A pool whose connector always rejects with `error`, counting the calls it saw. */
function failingConnectPool(
  error: () => Error,
  opts: { maxAttempts: number; baseDelayMs: number } = retry,
): { pool: ReturnType<typeof createMcpPool>; connects: () => number } {
  let connects = 0;
  const pool = createMcpPool({
    servers: { s: urlServer },
    retry: opts,
    connectServer: async () => {
      connects++;
      throw error();
    },
  });
  return { pool, connects: () => connects };
}

describe("createMcpPool sign-in required", () => {
  test("makes one attempt and no backoff when the connect needs a sign-in", async () => {
    const { pool, connects } = failingConnectPool(() => new McpAuthRequiredError(signInReason), {
      maxAttempts: 3,
      baseDelayMs: 2000,
    });
    expect(await pool.listTools("s", "/w")).toEqual([]);
    expect(connects()).toBe(1);
    await pool.close();
  });

  test("records exactly one connect-failed event for the sign-in failure", async () => {
    const { pool } = failingConnectPool(() => new McpAuthRequiredError(signInReason));
    await pool.listTools("s", "/w");
    const failures = pool.events().filter((e) => e.kind === "connect-failed" && e.serverId === "s");
    expect(failures).toHaveLength(1);
    await pool.close();
  });

  test("the sign-in event carries attempt 1, the error's reason and authRequired", async () => {
    const { pool } = failingConnectPool(() => new McpAuthRequiredError(signInReason));
    await pool.listTools("s", "/w");
    const failure = pool.events().find((e) => e.kind === "connect-failed");
    expect(failure?.kind === "connect-failed" ? { ...failure } : {}).toMatchObject({
      attempt: 1,
      reason: signInReason,
      authRequired: true,
    });
    await pool.close();
  });

  test("the next use opens again instead of reading a cached failure", async () => {
    const { pool, connects } = failingConnectPool(() => new McpAuthRequiredError(signInReason), {
      maxAttempts: 1,
      baseDelayMs: 0,
    });
    await pool.listTools("s", "/w");
    await pool.listTools("s", "/w");
    expect(connects()).toBe(2);
    await pool.close();
  });

  test("a sign-in that succeeds on the second open yields the tools", async () => {
    let connects = 0;
    const echo = { name: "echo", description: "e", inputSchema: { type: "object" } };
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry: { maxAttempts: 1, baseDelayMs: 0 },
      connectServer: async (args) => {
        connects++;
        if (connects === 1) throw new McpAuthRequiredError(signInReason);
        const fake = fakeConnection(args);
        return { ...fake.connection, listTools: async () => [echo] };
      },
    });
    expect(await pool.listTools("s", "/w")).toEqual([]);
    expect((await pool.listTools("s", "/w")).map((t) => t.name)).toEqual(["echo"]);
    await pool.close();
  });

  test("a call after the sign-in failure opens again", async () => {
    const { pool, connects } = failingConnectPool(() => new McpAuthRequiredError(signInReason), {
      maxAttempts: 1,
      baseDelayMs: 0,
    });
    await pool.listTools("s", "/w");
    const answer = await pool.call("s", "/w", "echo", {}, budget);
    expect(connects()).toBe(2);
    expect(answer.isError).toBe(true);
    await pool.close();
  });
});

describe("createMcpPool ordinary connect failure caching", () => {
  test("an ordinary failure keeps the R8 cache: the next use does not open again", async () => {
    const ordinary = failingConnectPool(() => new Error("refused"), { maxAttempts: 1, baseDelayMs: 0 });
    await ordinary.pool.listTools("s", "/w");
    await ordinary.pool.listTools("s", "/w");
    expect(ordinary.connects()).toBe(1);
    await ordinary.pool.close();
    // The contrast that gives the assertion its point: a sign-in demand is the one failure not cached.
    const signIn = failingConnectPool(() => new McpAuthRequiredError(signInReason), {
      maxAttempts: 1,
      baseDelayMs: 0,
    });
    await signIn.pool.listTools("s", "/w");
    await signIn.pool.listTools("s", "/w");
    expect(signIn.connects()).toBe(2);
    await signIn.pool.close();
  });

  test("an ordinary failure's event has no authRequired key, unlike a sign-in demand's", async () => {
    const ordinary = failingConnectPool(() => new Error("refused"), { maxAttempts: 1, baseDelayMs: 0 });
    await ordinary.pool.listTools("s", "/w");
    const failure = ordinary.pool.events().find((e) => e.kind === "connect-failed" && e.serverId === "s");
    expect(failure !== undefined && Object.hasOwn(failure, "authRequired")).toBe(false);
    await ordinary.pool.close();
    const signIn = failingConnectPool(() => new McpAuthRequiredError(signInReason));
    await signIn.pool.listTools("s", "/w");
    const marked = signIn.pool.events().find((e) => e.kind === "connect-failed" && e.serverId === "s");
    expect(marked !== undefined && Object.hasOwn(marked, "authRequired")).toBe(true);
    await signIn.pool.close();
  });
});

describe("createMcpPool concurrent open", () => {
  test("two concurrent uses of one pending open share it", async () => {
    let connects = 0;
    let asked = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: ConnectArgs[] = [];
    const pool = createMcpPool({
      servers: { s: urlServer },
      retry,
      auth: () => {
        asked++;
        return hook;
      },
      connectServer: async (args) => {
        connects++;
        seen.push(args);
        await gate;
        return fakeConnection(args).connection;
      },
    });
    const both = Promise.all([pool.listTools("s", "/w"), pool.listTools("s", "/w")]);
    release();
    const [first, second] = await both;
    expect(connects).toBe(1);
    expect(asked).toBe(1);
    expect(seen[0]?.auth).toBe(hook);
    expect(first.map((t) => t.name)).toEqual(["t"]);
    expect(second.map((t) => t.name)).toEqual(["t"]);
    await pool.close();
  });
});
