/**
 * `McpPool.promptEntries` and `McpPool.getPrompt` (US-002): the two prompt operations `createMcpPool`
 * always implements, so a host can list a server's prompts before any of them is run and send exactly
 * one when a person picks one.
 *
 * The pair is asymmetric on purpose, and the tests pin the difference. A listing is a convenience for
 * a picker, so every failure costs that server its rows and nothing else — `undefined`, never a throw.
 * A single prompt is what a person asked for, so a failure is an answer that says why — never re-sent,
 * never a throw into the turn that is filling in.
 *
 * The last describe runs `getPrompt` over a real connection: `createMcpPool` over a url server, with
 * `_mcpTransportDeps.create` swapped for the in-memory fixture's client transport exactly as
 * `connect-resources.test.ts` does, so the forwarding through the shared connection layer is exercised
 * too. The final test guards the operation `pool.ts` had before any of this: a connection with no
 * prompt members changes nothing about `call`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { McpPromptAnswer, McpPromptInfo, McpPromptResult } from "@nathapp/nax-agent/mcp";
import type { McpServerConfig } from "#src/mcp/config-types";
import { McpCallError } from "#src/mcp/errors";
import { createMcpPool, type McpPool } from "#src/mcp/pool";
import type { McpServerConnection } from "#src/mcp/server-types";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import { type ConnectArgs, fakeConnection, okResult, stdioServer } from "#test/helpers/mcp-pool-fakes";
import { type FixturePrompts, inMemoryServer } from "#test/helpers/mcp-servers";

const WORKDIR = "/w";
const DOCS = "docs";
const retry = { maxAttempts: 1, baseDelayMs: 1 };
const budget = { timeoutMs: 500 };
const REVIEW = "review";

/** The review/hello listing of the validation context: one prompt with a required argument, one bare. */
const oneListing: readonly McpPromptInfo[] = [
  { name: REVIEW, description: "Review a file", arguments: [{ name: "file", required: true }] },
  { name: "hello", arguments: [] },
];
const oneResult: McpPromptResult = {
  description: "A review of a.ts",
  messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }],
};

/** The two prompt operations this pool always has; `McpPool` keeps them optional for a host's own pool. */
type PromptPool = ReturnType<typeof createMcpPool> & Required<Pick<McpPool, "promptEntries" | "getPrompt">>;

/**
 * `createMcpPool`'s pool with both prompt operations named. Asserted once here, so a pool that stopped
 * implementing them could not pass every body as "an absent capability".
 */
function narrowed(opts: Parameters<typeof createMcpPool>[0]): PromptPool {
  const pool = createMcpPool(opts);
  const { promptEntries, getPrompt } = pool;
  if (promptEntries === undefined || getPrompt === undefined) {
    throw new Error("createMcpPool must implement promptEntries and getPrompt");
  }
  return Object.assign(pool, { promptEntries, getPrompt });
}

/** A fake connection carrying the prompt members, over the shared fake every pool test uses. */
function promptConnection(
  args: ConnectArgs,
  behaviour: {
    prompts?: boolean;
    listPrompts?: McpServerConnection["listPrompts"];
    getPrompt?: McpServerConnection["getPrompt"];
  } = {},
): McpServerConnection {
  return Object.assign(fakeConnection(args).connection, {
    prompts: behaviour.prompts ?? true,
    listPrompts: behaviour.listPrompts ?? (async () => oneListing),
    getPrompt: behaviour.getPrompt ?? (async () => oneResult),
  });
}

/** A pool over one server `docs`, connected through `make`. */
function poolOver(
  make: (args: ConnectArgs) => McpServerConnection,
  servers: Record<string, McpServerConfig> = { [DOCS]: stdioServer },
): PromptPool {
  return narrowed({ servers, retry, connectServer: async (args) => make(args) });
}

describe("createMcpPool promptEntries answers the server's own listing", () => {
  test("AC-1: resolves the list the connection's listPrompts resolved", async () => {
    const pool = poolOver((args) => promptConnection(args));
    const entries = await pool.promptEntries(DOCS, WORKDIR, budget);
    expect(entries).toEqual(oneListing);
    expect(entries?.map((entry) => entry.name)).toEqual([REVIEW, "hello"]);
    await pool.close();
  });

  test("AC-2: asks the connection once, with exactly the caller's timeoutMs", async () => {
    const asked: { timeoutMs: number }[] = [];
    const pool = poolOver((args) =>
      promptConnection(args, {
        listPrompts: async (opts) => {
          asked.push(opts);
          return oneListing;
        },
      }),
    );
    await pool.promptEntries(DOCS, WORKDIR, budget);
    expect(asked).toHaveLength(1);
    expect(asked).toEqual([{ timeoutMs: 500 }]);
    await pool.close();
  });

  test("a server that lists nothing answers an empty listing, not undefined", async () => {
    const pool = poolOver((args) => promptConnection(args, { listPrompts: async () => [] }));
    expect(await pool.promptEntries(DOCS, WORKDIR, budget)).toEqual([]);
    await pool.close();
  });
});

describe("createMcpPool promptEntries answers undefined wherever no listing is reachable", () => {
  test("AC-3: a server id the pool does not know resolves undefined without connecting", async () => {
    let connects = 0;
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => {
        connects++;
        return promptConnection(args);
      },
    });
    expect(await pool.promptEntries("nope", WORKDIR, budget)).toBeUndefined();
    expect(connects).toBe(0);
    await pool.close();
  });

  test("AC-4: a connection whose prompts is false resolves undefined, its listPrompts unasked", async () => {
    let asked = 0;
    const pool = poolOver((args) =>
      // The verb is present and the capability is absent: the capability is what decides.
      promptConnection(args, {
        prompts: false,
        listPrompts: async () => {
          asked++;
          return oneListing;
        },
      }),
    );
    expect(await pool.promptEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    expect(asked).toBe(0);
    await pool.close();
  });

  test("a connection with the capability but no listPrompts verb resolves undefined", async () => {
    const pool = poolOver((args) => Object.assign(fakeConnection(args).connection, { prompts: true }));
    expect(await pool.promptEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });

  test("AC-5: a rejected listPrompts resolves undefined and does not throw", async () => {
    const pool = poolOver((args) =>
      promptConnection(args, {
        listPrompts: async () => {
          throw new McpCallError("MCP prompt list failed: the catalog is unavailable");
        },
      }),
    );
    expect(await pool.promptEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });

  test("a host pre-connect refusal resolves undefined rather than rejecting", async () => {
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => promptConnection(args),
      beforeConnect: async () => {
        throw new Error("this repository is not trusted");
      },
    });
    expect(await pool.promptEntries(DOCS, WORKDIR, budget)).toBeUndefined();
    await pool.close();
  });
});

describe("createMcpPool promptEntries deadline", () => {
  /** A connection that never answers `prompts/list`, counting the asks it received. */
  function hanging(): { pool: PromptPool; asked: () => number } {
    let asked = 0;
    return {
      pool: poolOver((args) =>
        promptConnection(args, {
          listPrompts: () => {
            asked++;
            return new Promise<readonly McpPromptInfo[]>(() => {});
          },
        }),
      ),
      asked: () => asked,
    };
  }

  test("AC-6: a never-settling listing resolves undefined after the deadline", async () => {
    const { pool, asked } = hanging();
    const started = Date.now();
    expect(await pool.promptEntries(DOCS, WORKDIR, { timeoutMs: 100 })).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(asked()).toBe(1);
    await pool.close();
  });
});

describe("createMcpPool getPrompt forwards one prompt request", () => {
  test("AC-7: calls the connection's getPrompt once with the name, the arguments and the timeoutMs", async () => {
    const asked: { name: string; args: Readonly<Record<string, string>>; opts: { timeoutMs: number } }[] = [];
    const pool = poolOver((args) =>
      promptConnection(args, {
        getPrompt: async (name, promptArgs, opts) => {
          asked.push({ name, args: promptArgs, opts });
          return oneResult;
        },
      }),
    );
    await pool.getPrompt(DOCS, WORKDIR, REVIEW, { file: "a.ts" }, budget);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.name).toBe(REVIEW);
    expect(asked[0]?.args).toEqual({ file: "a.ts" });
    expect(asked[0]?.opts).toEqual({ timeoutMs: 500 });
    await pool.close();
  });

  test("AC-8: resolves { ok: true, result } with the result the connection resolved", async () => {
    const pool = poolOver((args) => promptConnection(args, { getPrompt: async () => oneResult }));
    const answer = await pool.getPrompt(DOCS, WORKDIR, REVIEW, { file: "a.ts" }, budget);
    expect(answer).toEqual({ ok: true, result: oneResult });
    await pool.close();
  });
});

describe("createMcpPool getPrompt answers why a prompt could not be had", () => {
  test("AC-9: a server whose connect fails answers that it is unavailable", async () => {
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async () => {
        throw new Error("no");
      },
    });
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget)).toEqual({
      ok: false,
      reason: `MCP server "${DOCS}" is unavailable`,
    });
    await pool.close();
  });

  test("AC-10: a connection whose prompts is false answers that it offers no prompts, its getPrompt unasked", async () => {
    let asked = 0;
    const pool = poolOver((args) =>
      promptConnection(args, {
        prompts: false,
        getPrompt: async () => {
          asked++;
          return oneResult;
        },
      }),
    );
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget)).toEqual({
      ok: false,
      reason: `MCP server "${DOCS}" offers no prompts`,
    });
    expect(asked).toBe(0);
    await pool.close();
  });

  test("a connection with the capability but no getPrompt verb answers that it offers no prompts", async () => {
    const pool = poolOver((args) => Object.assign(fakeConnection(args).connection, { prompts: true }));
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget)).toEqual({
      ok: false,
      reason: `MCP server "${DOCS}" offers no prompts`,
    });
    await pool.close();
  });

  test("AC-11: a rejection answers the error's own message", async () => {
    const pool = poolOver((args) =>
      promptConnection(args, {
        getPrompt: async () => {
          throw new McpCallError(`MCP prompt get ${REVIEW} failed: boom`);
        },
      }),
    );
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, { file: "a.ts" }, budget)).toEqual({
      ok: false,
      reason: `MCP prompt get ${REVIEW} failed: boom`,
    });
    await pool.close();
  });

  test("AC-12: a rejection quoting an http server's header secret answers a redacted reason", async () => {
    const secret: McpServerConfig = {
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer s3cret" },
      args: [],
      env: {},
      stages: ["*"],
      timeoutMs: 1000,
      enabled: true,
    };
    const pool = poolOver(
      (args) =>
        promptConnection(args, {
          getPrompt: async () => {
            throw new McpCallError(`MCP prompt get ${REVIEW} failed: 403 from s3cret`);
          },
        }),
      { [DOCS]: secret },
    );
    const answer = await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget);
    expect(answer).toEqual({ ok: false, reason: `MCP prompt get ${REVIEW} failed: 403 from ***` });
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.reason).not.toContain("s3cret");
    await pool.close();
  });

  /**
   * The capability is read from the connection, and a connection is free to answer that read by
   * throwing. This operation owes its caller a reason either way, redacted like any other rejection.
   */
  test("a capability accessor that throws answers a redacted reason instead of rejecting", async () => {
    const secret: McpServerConfig = {
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer s3cret" },
      args: [],
      env: {},
      stages: ["*"],
      timeoutMs: 1000,
      enabled: true,
    };
    const pool = poolOver(
      (args) => {
        const connection = promptConnection(args);
        Object.defineProperty(connection, "prompts", {
          get() {
            throw new Error("the capability is s3cret");
          },
        });
        return connection;
      },
      { [DOCS]: secret },
    );
    const answer = await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget);
    expect(answer).toEqual({ ok: false, reason: "the capability is ***" });
    await pool.close();
  });

  test("a verb accessor that throws answers a reason instead of rejecting", async () => {
    const pool = poolOver((args) => {
      const connection = promptConnection(args);
      Object.defineProperty(connection, "getPrompt", {
        get() {
          throw new Error("no verb here");
        },
      });
      return connection;
    });
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, budget)).toEqual({
      ok: false,
      reason: "no verb here",
    });
    await pool.close();
  });
});

describe("createMcpPool getPrompt deadline", () => {
  /** A connection that never answers `prompts/get`, counting the asks it received. */
  function hanging(): { pool: PromptPool; asked: () => number } {
    let asked = 0;
    return {
      pool: poolOver((args) =>
        promptConnection(args, {
          getPrompt: () => {
            asked++;
            return new Promise<McpPromptResult>(() => {});
          },
        }),
      ),
      asked: () => asked,
    };
  }

  test("AC-13: a never-settling prompt answers a timeout reason after the deadline", async () => {
    const { pool } = hanging();
    const started = Date.now();
    expect(await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, { timeoutMs: 100 })).toEqual({
      ok: false,
      reason: `MCP prompt get ${REVIEW} failed: timed out after 100 ms`,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await pool.close();
  });

  test("AC-14: a prompt that ran out of time was asked exactly once and is not re-sent", async () => {
    const { pool, asked } = hanging();
    await pool.getPrompt(DOCS, WORKDIR, REVIEW, {}, { timeoutMs: 100 });
    expect(asked()).toBe(1);
    await pool.close();
  });
});

/**
 * AC-15's evidence is `bun run typecheck`: each annotation below is checked against the `./mcp` entry's
 * declarations, so a missing or mis-shaped export fails the gate rather than this body. The body asserts
 * the three values survive to runtime, so the test is not a no-op.
 */
const typedAnswer: McpPromptAnswer = { ok: false, reason: "x" };
const typedInfo: McpPromptInfo = { name: REVIEW, arguments: [{ name: "file", required: true }] };
const typedResult: McpPromptResult = { messages: [{ role: "user", content: { type: "text", text: "hi" } }] };

test("AC-15: the prompt types describe these values from @nathapp/nax-agent/mcp", () => {
  expect(typedAnswer).toEqual({ ok: false, reason: "x" });
  expect(typedInfo.arguments.map((argument) => argument.name)).toEqual(["file"]);
  expect(typedResult.messages[0]?.content).toEqual({ type: "text", text: "hi" });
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

const FIXTURE_PROMPTS: FixturePrompts = {
  list: [{ name: "hello" }],
  get: () => ({ messages: [{ role: "user", content: { type: "text", text: "hello from the fixture" } }] }),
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

describe("createMcpPool prompt operations over a real connection", () => {
  test("AC-16: answers the fixture's one message for a prompt it serves", async () => {
    const fixture = await inMemoryServer([], 1000, undefined, undefined, undefined, FIXTURE_PROMPTS);
    cleanups.push(() => fixture.server.close());
    _mcpTransportDeps.create = (): TransportHandle => ({
      transport: fixture.clientTransport,
      pid: () => null,
      stderrTail: () => "",
    });
    const pool = narrowed({ servers: { [DOCS]: URL_SERVER } });
    cleanups.push(() => pool.close());
    const answer = await pool.getPrompt(DOCS, WORKDIR, "hello", {}, { timeoutMs: 1000 });
    expect(answer).toEqual({
      ok: true,
      result: { messages: [{ role: "user", content: { type: "text", text: "hello from the fixture" } }] },
    });
    expect(fixture.promptCalls).toEqual([{ method: "prompts/get", name: "hello", args: {} }]);
  });
});

describe("createMcpPool tool calls are unchanged by the prompt operations", () => {
  test("AC-17: a connection with no prompt members still answers a call", async () => {
    const pool = narrowed({
      servers: { [DOCS]: stdioServer },
      retry,
      connectServer: async (args) => fakeConnection(args).connection,
    });
    expect(await pool.call(DOCS, WORKDIR, "t", {}, { timeoutMs: 500, maxBytes: 100 })).toEqual(okResult);
    await pool.close();
  });
});
