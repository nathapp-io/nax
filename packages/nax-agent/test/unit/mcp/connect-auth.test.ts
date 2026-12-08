/**
 * The per-request auth hook (US-002). A host whose sign-in runs elsewhere supplies a token through
 * `McpAuthHook`: the transports send it as `Authorization: Bearer <token>` on every request, hand the
 * hook a 401 with a fetch that carries none of the server's static headers, and let an
 * auth-required failure reach the host unwrapped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { McpAuthRequiredError } from "@nathapp/nax-agent/mcp";
import { NaxError } from "#src/infra/nax-error";
import { connectMcp } from "#src/mcp/connect";
import { McpConnectError } from "#src/mcp/errors";
import { connectMcpServer } from "#src/mcp/server-connect";
import type { ConnectMcpOptions, McpAuthHook, McpTransportConfig } from "#src/mcp/types";
import { type HttpFixture, httpServer, type SseFixture, sseServer } from "#test/helpers/mcp-servers";

const OPTS: ConnectMcpOptions = {
  signal: new AbortController().signal,
  timeoutMs: 5000,
  clientInfo: { name: "t", version: "0" },
};
const CALL = { signal: new AbortController().signal, timeoutMs: 5000, maxBytes: 10_000 };
const realFetch = globalThis.fetch;

/** A loopback endpoint that records the headers of every request it is sent, and answers 204. */
interface Recorder {
  readonly url: string;
  readonly headers: Record<string, string>[];
  close(): Promise<void>;
}

let httpFixtures: HttpFixture[] = [];
let sseFixtures: SseFixture[] = [];
let recorders: Recorder[] = [];

afterEach(async () => {
  for (const fixture of httpFixtures) await fixture.close();
  for (const fixture of sseFixtures) await fixture.close();
  for (const recorder of recorders) await recorder.close();
  httpFixtures = [];
  sseFixtures = [];
  recorders = [];
});

async function http(opts: Parameters<typeof httpServer>[0] = {}): Promise<HttpFixture> {
  const fixture = await httpServer(opts);
  httpFixtures.push(fixture);
  return fixture;
}

async function sse(opts: Parameters<typeof sseServer>[0] = {}): Promise<SseFixture> {
  const fixture = await sseServer(opts);
  sseFixtures.push(fixture);
  return fixture;
}

function recorder(): Recorder {
  const headers: Record<string, string>[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      headers.push(Object.fromEntries(request.headers));
      return new Response(null, { status: 204 });
    },
  });
  const created: Recorder = {
    url: `http://127.0.0.1:${server.port}/record`,
    headers,
    close: () => server.stop(true),
  };
  recorders.push(created);
  return created;
}

/** A hook that hands out `bad` until its `onUnauthorized` has run, then `good`. */
function improvingHook(good: string, bad: string, onUnauthorized: McpAuthHook["onUnauthorized"]): McpAuthHook {
  let authorised = false;
  return {
    token: async () => (authorised ? good : bad),
    onUnauthorized: async (ctx) => {
      await onUnauthorized?.(ctx);
      authorised = true;
    },
  };
}

/**
 * The same behaviour as a class: the token lives in `#token` and is replaced from `onUnauthorized`
 * through `this`. A `McpAuthHook` is an interface, so a class is a legal implementation — and one
 * whose 401 recovery is written in terms of its own fields is where a detached call shows up.
 */
class RotatingHook implements McpAuthHook {
  #token: string;
  readonly #renewed: string;
  #renewals = 0;

  constructor(initial: string, renewed: string) {
    this.#token = initial;
    this.#renewed = renewed;
  }

  renewals(): number {
    return this.#renewals;
  }

  async token(): Promise<string | undefined> {
    return this.#token;
  }

  async onUnauthorized(): Promise<void> {
    this.#renewals += 1;
    this.#token = this.#renewed;
  }
}

/**
 * `connectMcpServer`'s transport config, read through a connect that records it and then fails: the
 * config is built before the connect, so recording it needs no full connection mock.
 */
async function seenConfig(args: Parameters<typeof connectMcpServer>[0]): Promise<McpTransportConfig | undefined> {
  const seen: { config?: McpTransportConfig } = {};
  await connectMcpServer(args, {
    connect: async (config) => {
      seen.config = config;
      throw new Error("stub connect");
    },
  }).catch(() => undefined);
  return seen.config;
}

describe("the hook's token on the wire", () => {
  test("an http connect to a server requiring a bearer token connects when the hook returns it", async () => {
    const server = await http({ requireBearer: "tok-1" });
    const connection = await connectMcp(
      { kind: "http", url: server.url, headers: {}, auth: { token: async () => "tok-1" } },
      OPTS,
    );
    expect(connection.kind).toBe("http");
    await connection.close();
  });

  test("every request of that http connection carries authorization Bearer tok-1", async () => {
    const server = await http({ requireBearer: "tok-1" });
    const connection = await connectMcp(
      { kind: "http", url: server.url, headers: {}, auth: { token: async () => "tok-1" } },
      OPTS,
    );
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    await connection.close();
    // The handshake, the initialized notification's stream, the call and the session DELETE.
    expect(server.headers.length).toBeGreaterThanOrEqual(3);
    for (const seen of server.headers) expect(seen.authorization).toBe("Bearer tok-1");
  });

  test("an sse connect to a server requiring a bearer token connects when the hook returns it", async () => {
    const server = await sse({ requireBearer: "tok-1" });
    const connection = await connectMcp(
      { kind: "sse", url: server.url, headers: {}, auth: { token: async () => "tok-1" } },
      OPTS,
    );
    expect(connection.kind).toBe("sse");
    await connection.close();
  });

  test("the sse stream GET and every POST carry authorization Bearer tok-1", async () => {
    const server = await sse({ requireBearer: "tok-1" });
    const connection = await connectMcp(
      { kind: "sse", url: server.url, headers: {}, auth: { token: async () => "tok-1" } },
      OPTS,
    );
    expect((await connection.call("echo", { a: 1 }, CALL)).text).toBe('{"a":1}');
    await connection.close();
    const methods = server.requests.map((request) => request.method);
    expect(methods).toContain("GET");
    expect(methods.filter((method) => method === "POST").length).toBeGreaterThanOrEqual(2);
    for (const request of server.requests) expect(request.headers.authorization).toBe("Bearer tok-1");
  });

  test("an http connect whose hook returns undefined connects to a server that needs no token", async () => {
    const server = await http();
    const tokens: (string | undefined)[] = [];
    const auth: McpAuthHook = {
      token: async () => {
        tokens.push(undefined);
        return undefined;
      },
    };
    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, auth }, OPTS);
    expect(connection.kind).toBe("http");
    await connection.close();
    // The hook is the connection's credential source: it was consulted, and answered "no token".
    expect(tokens.length).toBeGreaterThan(0);
  });

  test("an undefined token sends no authorization header on any request", async () => {
    const server = await http();
    const connection = await connectMcp(
      { kind: "http", url: server.url, headers: {}, auth: { token: async () => undefined } },
      OPTS,
    );
    await connection.close();
    expect(server.headers.length).toBeGreaterThan(0);
    for (const seen of server.headers) expect("authorization" in seen).toBe(false);
  });
});

describe("401 recovery through the hook", () => {
  test("a hook whose token improves after onUnauthorized connects on the retry", async () => {
    const server = await http({ requireBearer: "good" });
    const connection = await connectMcp(
      { kind: "http", url: server.url, headers: {}, auth: improvingHook("good", "bad", undefined) },
      OPTS,
    );
    expect(connection.tools.map((tool) => tool.name)).toEqual(["echo"]);
    await connection.close();
  });

  test("onUnauthorized is called exactly once for that connection", async () => {
    const server = await http({ requireBearer: "good" });
    let calls = 0;
    const auth = improvingHook("good", "bad", async () => {
      calls++;
    });
    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, auth }, OPTS);
    await connection.close();
    expect(calls).toBe(1);
  });

  test("the context's response is the 401 the server answered", async () => {
    const server = await http({ requireBearer: "good" });
    let status = 0;
    const auth = improvingHook("good", "bad", async (ctx) => {
      status = ctx.response.status;
    });
    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, auth }, OPTS);
    await connection.close();
    expect(status).toBe(401);
  });

  test("the context's serverUrl is the connection's configured url", async () => {
    const server = await http({ requireBearer: "good" });
    let href = "";
    const auth = improvingHook("good", "bad", async (ctx) => {
      href = ctx.serverUrl.href;
    });
    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, auth }, OPTS);
    await connection.close();
    expect(href).toBe(server.url);
  });

  test("the context's fetch is the connection's injected fetch", async () => {
    const server = await http({ requireBearer: "good" });
    const endpoint = recorder();
    const seen: string[] = [];
    const injected: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        seen.push(String(input instanceof Request ? input.url : input));
        return await realFetch(input, init);
      },
      { preconnect: realFetch.preconnect },
    );
    const auth = improvingHook("good", "bad", async (ctx) => {
      await ctx.fetch(endpoint.url);
    });
    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, fetch: injected, auth }, OPTS);
    await connection.close();
    // Nothing else asked the recorder, so the entry is the hook's own request.
    expect(endpoint.headers.length).toBe(1);
    expect(seen).toContain(endpoint.url);
  });

  test("the context's fetch carries none of the server's static headers", async () => {
    const server = await http({ requireBearer: "good" });
    const endpoint = recorder();
    const auth = improvingHook("good", "bad", async (ctx) => {
      await ctx.fetch(endpoint.url);
    });
    const connection = await connectMcp({ kind: "http", url: server.url, headers: { "X-Api-Key": "k1" }, auth }, OPTS);
    await connection.close();
    expect(endpoint.headers.length).toBe(1);
    expect("x-api-key" in endpoint.headers[0]).toBe(false);
    // The static header did ride the MCP connection itself: only the hook's own fetch is clean.
    expect(server.headers.some((seen) => seen["x-api-key"] === "k1")).toBe(true);
  });
});

describe("a hook implemented as a class answers its own 401", () => {
  test("an http 401 reaches the class hook's own onUnauthorized, so the renewed token connects", async () => {
    const server = await http({ requireBearer: "good" });
    const hook = new RotatingHook("bad", "good");

    const connection = await connectMcp({ kind: "http", url: server.url, headers: {}, auth: hook }, OPTS);

    expect({ tools: connection.tools.map((tool) => tool.name), renewals: hook.renewals() }).toEqual({
      tools: ["echo"],
      renewals: 1,
    });
    await connection.close();
  });

  test("an sse 401 reaches it the same way", async () => {
    const server = await sse({ requireBearer: "good" });
    const hook = new RotatingHook("bad", "good");

    const connection = await connectMcp({ kind: "sse", url: server.url, headers: {}, auth: hook }, OPTS);

    expect({ tools: connection.tools.map((tool) => tool.name), renewals: hook.renewals() }).toEqual({
      tools: ["echo"],
      renewals: 1,
    });
    await connection.close();
  });
});

describe("a connect failure keeps its cause", () => {
  /** The failure of a connect whose hook's `token` rejects with `boom`. */
  async function tokenRejectionFailure(boom: Error): Promise<unknown> {
    const server = await http({ requireBearer: "good" });
    return await connectMcp(
      {
        kind: "http",
        url: server.url,
        headers: {},
        auth: {
          token: async () => {
            throw boom;
          },
        },
      },
      OPTS,
    ).catch((cause: unknown) => cause);
  }

  test("a rejecting token is a connect failure, not a pass-through", async () => {
    const error = await tokenRejectionFailure(new Error("boom-7"));
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.message.startsWith("MCP connect failed:")).toBe(true);
  });

  test("that McpConnectError carries the original error as context.cause", async () => {
    const boom = new Error("boom-7");
    const error = await tokenRejectionFailure(boom);
    expect(error).toBeInstanceOf(McpConnectError);
    if (!(error instanceof McpConnectError)) return;
    expect(error.context?.cause).toBe(boom);
  });
});

describe("the auth-required failure passes through both layers", () => {
  test("an onUnauthorized rejection with McpAuthRequiredError comes out of connectMcp as that error", async () => {
    const server = await http({ requireBearer: "good" });
    const error = await connectMcp(
      {
        kind: "http",
        url: server.url,
        headers: {},
        auth: {
          token: async () => "bad",
          onUnauthorized: async () => {
            throw new McpAuthRequiredError("needs sign-in: run nax mcp login s");
          },
        },
      },
      OPTS,
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpAuthRequiredError);
    if (!(error instanceof McpAuthRequiredError)) return;
    expect(error.message).toBe("needs sign-in: run nax mcp login s");
  });

  test("connectMcpServer rethrows an McpAuthRequiredError from its connect as that same instance", async () => {
    const required = new McpAuthRequiredError("needs sign-in", { serverId: "s" });
    const error = await connectMcpServer(
      { serverId: "s", workdir: "/w", url: "https://mcp.example.test/mcp", args: [], env: {}, connectTimeoutMs: 1 },
      {
        connect: async () => {
          throw required;
        },
      },
    ).catch((cause: unknown) => cause);
    expect(error).toBe(required);
  });

  test("McpAuthRequiredError from the mcp entry is a NaxError with the auth code", async () => {
    const error = new McpAuthRequiredError("needs sign-in");
    expect(error).toBeInstanceOf(NaxError);
    expect(error.code).toBe("MCP_AUTH_REQUIRED");
    expect(error.name).toBe("McpAuthRequiredError");
  });
});

describe("the hook through connectMcpServer", () => {
  test("an sse server's connect config carries the auth hook", async () => {
    const hook: McpAuthHook = { token: async () => "tok" };
    const config = await seenConfig({
      serverId: "s",
      workdir: "/w",
      url: "https://mcp.example.test/sse",
      transport: "sse",
      args: [],
      env: {},
      connectTimeoutMs: 1,
      auth: hook,
    });
    expect(config?.kind).toBe("sse");
    if (config?.kind !== "sse") return;
    expect(config.auth).toBe(hook);
  });

  test("a url server with no transport gets an http config carrying the auth hook", async () => {
    const hook: McpAuthHook = { token: async () => "tok" };
    const config = await seenConfig({
      serverId: "s",
      workdir: "/w",
      url: "https://mcp.example.test/mcp",
      args: [],
      env: {},
      connectTimeoutMs: 1,
      auth: hook,
    });
    expect(config?.kind).toBe("http");
    if (config?.kind !== "http") return;
    expect(config.auth).toBe(hook);
  });

  test("a command server's config has no auth key, even when a hook is passed", async () => {
    const config = await seenConfig({
      serverId: "s",
      workdir: "/w",
      command: "c",
      args: [],
      env: {},
      connectTimeoutMs: 1,
      auth: { token: async () => "tok" },
    });
    expect(config?.kind).toBe("stdio");
    expect(config !== undefined && "auth" in config).toBe(false);
  });
});

describe("static headers without a hook", () => {
  test("an unprotected http connection keeps its static headers on every request", async () => {
    const server = await http();
    const connection = await connectMcp({ kind: "http", url: server.url, headers: { "X-Api-Key": "k1" } }, OPTS);
    await connection.close();
    expect(server.headers.length).toBeGreaterThan(0);
    for (const seen of server.headers) expect(seen["x-api-key"]).toBe("k1");
  });

  test("an unprotected sse connection keeps its static headers on the stream and every POST", async () => {
    const server = await sse();
    const connection = await connectMcp({ kind: "sse", url: server.url, headers: { "X-Api-Key": "k1" } }, OPTS);
    await connection.close();
    expect(server.requests.map((request) => request.method)).toContain("GET");
    for (const request of server.requests) expect(request.headers["x-api-key"]).toBe("k1");
  });
});
