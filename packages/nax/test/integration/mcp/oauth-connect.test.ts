/**
 * Signing a pool connection in with a stored session (US-008), against the fake OAuth origin.
 *
 * Every case here drives nax's own `createMcpPool` wrapper — the seam chat, `nax run`,
 * `nax mcp lock` and the memory provider all use — so what is pinned is the whole path from the
 * pool's `auth` resolver through `createNaxMcpAuth` to the tokens on the wire. The `credentials-mcp.json`
 * store is nax's real one, redirected by `test/preload.ts` into an isolated global config directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import type { McpServerEvent, McpUnauthorizedContext } from "@nathapp/nax-agent/mcp";
import {
  assertDefined,
  FAKE_OAUTH_TOOL,
  type FakeOAuthRequest,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  fakeOAuthServer,
  withConsoleCapture,
} from "@test/helpers";
import type { McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import { createNaxMcpAuth } from "@/mcp/oauth-hook";
import { mcpCredentialsPath, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp/oauth-store";
import { createMcpPool } from "@/mcp/pool";

const SERVER_ID = "s";
/** A trusted, existing directory: `test/preload.ts` trusts the filesystem root, which covers it. */
const WORKDIR = "/nax-mcp-oauth-workdir";
const RETRY = { maxAttempts: 3, baseDelayMs: 0 };
const CALL_OPTS = { timeoutMs: 5_000, maxBytes: 40_000 };

type Pool = ReturnType<typeof createMcpPool>;
type Failed = Extract<McpServerEvent, { kind: "connect-failed" }>;

const origins: FakeOAuthServer[] = [];
const pools: Pool[] = [];

afterEach(async () => {
  await Promise.allSettled(pools.splice(0).map((pool) => pool.close()));
  await Promise.allSettled(origins.splice(0).map((origin) => origin.close()));
  await rm(mcpCredentialsPath(), { force: true });
});

async function start(opts: FakeOAuthServerOptions = {}): Promise<FakeOAuthServer> {
  const origin = await fakeOAuthServer(opts);
  origins.push(origin);
  return origin;
}

function server(url: string, over: Partial<McpServerConfig> = {}): McpServerConfig {
  return { url, args: [], env: {}, stages: ["*"], timeoutMs: 5_000, enabled: true, ...over };
}

function poolFor(
  origin: FakeOAuthServer,
  over: {
    retry?: { maxAttempts: number; baseDelayMs: number };
    fetch?: typeof fetch;
    server?: Partial<McpServerConfig>;
  } = {},
): Pool {
  const created = createMcpPool({
    servers: { [SERVER_ID]: server(origin.mcpUrl, over.server) },
    retry: over.retry ?? RETRY,
    ...(over.fetch === undefined ? {} : { fetch: over.fetch }),
  });
  pools.push(created);
  return created;
}

/** Write `origin`'s seeded session to the store under the server id the pool asks for. */
async function seed(origin: FakeOAuthServer): Promise<void> {
  await writeMcpOAuthEntry(SERVER_ID, origin.seedEntry());
}

/** The connect failure the pool recorded last for this server. */
function failedEvent(pool: Pool): Failed {
  const event = pool
    .events()
    .filter((entry): entry is Failed => entry.kind === "connect-failed" && entry.serverId === SERVER_ID)
    .at(-1);
  assertDefined(event, "a connect-failed event");
  return event;
}

/**
 * How many connect attempts the pool spent on this key: it records one `connect-failed` event per
 * failed attempt, and a cached key records none on the next use.
 */
function attemptsSpent(pool: Pool): number {
  return pool.events().filter((event) => event.kind === "connect-failed" && event.serverId === SERVER_ID).length;
}

/** The `initialize` requests a server received: one per connect attempt, plus the SDK's single auth retry. */
function initializations(origin: FakeOAuthServer): number {
  return origin.requests.filter(isInitialize).length;
}

/** Whether a recorded request carried the `initialize` request every connection starts with. */
function isInitialize(request: FakeOAuthRequest): boolean {
  if (request.method !== "POST" || request.path !== "/mcp" || request.body === undefined) return false;
  const message: unknown = JSON.parse(request.body);
  if (typeof message !== "object" || message === null || !("method" in message)) return false;
  return message.method === "initialize";
}

/** The `/token` requests that asked for `grantType`, in order. */
function grants(origin: FakeOAuthServer, grantType: string) {
  return origin.tokenRequests.filter((request) => request.grant_type === grantType);
}

/** The path a stubbed request names: a `Request`'s own URL, else the string or URL it was given. */
function pathOf(input: RequestInfo | URL): string {
  return new URL(input instanceof Request ? input.url : String(input)).pathname;
}

/**
 * A `fetch` built from `handler`, carrying the real `preconnect` so it satisfies the global's type:
 * what these cases need is a fetch that fails one endpoint, not a cast.
 */
function fetchStub(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => await handler(input, init);
  return Object.assign(stub, { preconnect: globalThis.fetch.preconnect });
}

/** A `fetch` that answers every request itself, for the failures a fake server cannot be told to make. */
function answering(answer: () => Response | Promise<Response>): typeof fetch {
  return fetchStub(() => answer());
}

/**
 * A `fetch` that answers the first `times` requests to `path` with `status` and passes everything
 * else through — how a transient failure of one endpoint is produced without a fake-server option.
 */
function failingPath(path: string, status: number, times = Number.POSITIVE_INFINITY): typeof fetch {
  let seen = 0;
  return fetchStub(async (input, init) => {
    if (pathOf(input) === path && ++seen <= times) return new Response("upstream unavailable", { status });
    return await globalThis.fetch(input, init);
  });
}

/** The 401 a protected server sends, carrying the protected-resource document's URL. */
function challenge(origin: FakeOAuthServer): Response {
  return new Response(null, {
    status: 401,
    headers: {
      "www-authenticate": `Bearer resource_metadata="${origin.issuer}/.well-known/oauth-protected-resource"`,
    },
  });
}

/** The hook's `onUnauthorized` for one server: the discovery cases drive it without a pool. */
function hookFor(origin: FakeOAuthServer): (ctx: McpUnauthorizedContext) => Promise<void> {
  const hook = createNaxMcpAuth(SERVER_ID, server(origin.mcpUrl));
  assertDefined(hook, "the interactive hook");
  const onUnauthorized = hook.onUnauthorized;
  assertDefined(onUnauthorized, "the interactive hook's onUnauthorized");
  return onUnauthorized;
}

/** What a promise rejected with, described without asserting it was the error a case expects. */
async function rejection(promise: Promise<void>): Promise<{ isNaxError: boolean; code?: string }> {
  const thrown = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  return thrown instanceof NaxError ? { isNaxError: true, code: thrown.code } : { isNaxError: false };
}

describe("a stored session signs the connection in (US-008)", () => {
  test("AC-3: a seeded session lists the protected server's tool", async () => {
    const origin = await start();
    await seed(origin);
    const tools = await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    expect(tools.map((tool) => tool.name)).toEqual([FAKE_OAUTH_TOOL]);
  });

  test("AC-4: every /mcp request of that connect carries the seeded access token", async () => {
    const origin = await start();
    const entry = origin.seedEntry();
    await writeMcpOAuthEntry(SERVER_ID, entry);
    await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    const bearer = `Bearer ${String(entry.tokens?.access_token)}`;
    const sent = origin.requests.filter((request) => request.path.startsWith("/mcp"));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.map((request) => request.headers.authorization)).toEqual(sent.map(() => bearer));
  });
});

describe("a signed-out server asks a person to sign in (US-008)", () => {
  test("AC-5: with no stored session the pool lists no tools", async () => {
    const origin = await start();
    expect(await poolFor(origin).listTools(SERVER_ID, WORKDIR)).toEqual([]);
  });

  test("AC-6: that connect failure says a sign-in is needed", async () => {
    const origin = await start();
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool)).toMatchObject({
      kind: "connect-failed",
      reason: "needs sign-in: run nax mcp login s",
      attempt: 1,
      authRequired: true,
    });
  });

  test("AC-7: signing out registers nothing, authorizes nothing and requests no token", async () => {
    const origin = await start();
    await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    const signIn = origin.requests.filter(
      (request) =>
        request.path.startsWith("/register") ||
        request.path.startsWith("/authorize") ||
        request.path.startsWith("/token"),
    );
    // The decision is made by discovery, which is what the 401's challenge names: no sign-in step
    // was started, and nothing was registered, browsed or exchanged.
    const discovered = origin.requests.some((request) =>
      request.path.startsWith("/.well-known/oauth-protected-resource"),
    );
    expect({ signIn, discovered }).toEqual({ signIn: [], discovered: true });
  });

  test("AC-8: a server that advertises no OAuth reports that it advertises none", async () => {
    const origin = await start({ advertiseOAuth: false });
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toContain("answered 401 Unauthorized and advertises no OAuth sign-in");
  });

  test("AC-9: a server without protected-resource metadata still asks for a sign-in", async () => {
    const origin = await start({ protectedResourceMetadata: false });
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("needs sign-in: run nax mcp login s");
  });
});

describe("an expired stored session is refreshed once (US-008)", () => {
  test("AC-10: the refreshed session lists the protected server's tool", async () => {
    const origin = await start();
    await seed(origin);
    origin.expireAccessTokens();
    const tools = await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    expect(tools.map((tool) => tool.name)).toEqual([FAKE_OAUTH_TOOL]);
  });

  test("AC-11: that connect spends exactly one refresh_token grant", async () => {
    const origin = await start();
    await seed(origin);
    origin.expireAccessTokens();
    await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    expect(grants(origin, "refresh_token")).toHaveLength(1);
  });

  test("AC-12: the refreshed store entry holds a new access token", async () => {
    const origin = await start();
    const entry = origin.seedEntry();
    await writeMcpOAuthEntry(SERVER_ID, entry);
    origin.expireAccessTokens();
    await poolFor(origin).listTools(SERVER_ID, WORKDIR);
    const stored = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
    expect(stored?.tokens?.access_token).not.toBe(entry.tokens?.access_token);
    expect(typeof stored?.tokens?.access_token).toBe("string");
  });

  test("AC-13: a rejected refresh asks for a sign-in", async () => {
    const origin = await start({ rejectRefresh: true });
    await seed(origin);
    origin.expireAccessTokens();
    const pool = poolFor(origin, { retry: { maxAttempts: 1, baseDelayMs: 0 } });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("needs sign-in: run nax mcp login s");
  });

  test("AC-14: after signing in, the SAME pool connects on the next use", async () => {
    const origin = await start();
    const pool = poolFor(origin);
    const signedOut = await pool.listTools(SERVER_ID, WORKDIR);
    const reason = failedEvent(pool).reason;
    await seed(origin);
    const signedIn = await pool.listTools(SERVER_ID, WORKDIR);
    expect({ signedOut, reason, signedIn: signedIn.map((tool) => tool.name) }).toEqual({
      signedOut: [],
      reason: "needs sign-in: run nax mcp login s",
      signedIn: [FAKE_OAUTH_TOOL],
    });
  });
});

describe("the stored redirect URI reaches the SDK before the SDK reads it (US-007 ruling, US-008)", () => {
  test("the refresh path's provider reports the store's redirect URI, not the connect placeholder", async () => {
    const origin = await start();
    // An entry that kept its session and its redirect but lost its client: the SDK therefore has to
    // register one, which a connect refuses — and the registration it submitted says which URI the
    // provider reported when the SDK read `clientMetadata`. That getter is synchronous and reads the
    // provider's store snapshot, which `provider.ready()` is what primes; without it the placeholder
    // is what the SDK sees.
    const seeded = origin.seedEntry();
    const seededRedirectUri = seeded.redirectUri;
    assertDefined(seededRedirectUri, "the seeded entry's redirectUri");
    await writeMcpOAuthEntry(SERVER_ID, {
      url: seeded.url,
      issuer: seeded.issuer,
      redirectUri: seededRedirectUri,
      tokens: seeded.tokens,
      savedAt: seeded.savedAt,
    });
    origin.expireAccessTokens();
    const pool = poolFor(origin, { retry: { maxAttempts: 1, baseDelayMs: 0 } });

    await pool.listTools(SERVER_ID, WORKDIR);

    expect({
      reason: failedEvent(pool).reason,
      registeredRedirectUris: origin.registrations.map((entry) => entry.redirect_uris),
    }).toEqual({
      reason: "needs sign-in: run nax mcp login s",
      registeredRedirectUris: [[seededRedirectUri]],
    });
  });
});

describe("what a connect sends (US-008)", () => {
  test("AC-15: a server's static header never reaches metadata or token requests", async () => {
    const origin = await start();
    await seed(origin);
    origin.expireAccessTokens();
    await poolFor(origin, { server: { headers: { "X-Api-Key": "k1" } } }).listTools(SERVER_ID, WORKDIR);
    const sent = origin.requests.filter(
      (request) => request.path.startsWith("/.well-known/") || request.path.startsWith("/token"),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((request) => request.headers["x-api-key"] !== undefined)).toBe(false);
  });
});

describe("a pre-registered sign-in client (US-008)", () => {
  test("AC-16: an expired session for the configured client still lists the tool", async () => {
    const origin = await start({ preRegistered: { clientId: "pre-1" } });
    await seed(origin);
    origin.expireAccessTokens();
    const pool = poolFor(origin, { server: { oauth: { grant: "authorization_code", clientId: "pre-1" } } });
    const tools = await pool.listTools(SERVER_ID, WORKDIR);
    expect(tools.map((tool) => tool.name)).toEqual([FAKE_OAUTH_TOOL]);
  });

  test("AC-17: that connect spends exactly one refresh_token grant", async () => {
    const origin = await start({ preRegistered: { clientId: "pre-1" } });
    await seed(origin);
    origin.expireAccessTokens();
    await poolFor(origin, {
      server: { oauth: { grant: "authorization_code", clientId: "pre-1" } },
    }).listTools(SERVER_ID, WORKDIR);
    expect(grants(origin, "refresh_token")).toHaveLength(1);
  });
});

describe("concurrent 401s on one connection (US-008)", () => {
  test("AC-18: two 401s at once spend exactly one refresh_token grant", async () => {
    const origin = await start();
    await seed(origin);
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    origin.expireAccessTokens();
    const calls = await Promise.all([
      pool.call(SERVER_ID, WORKDIR, FAKE_OAUTH_TOOL, { n: 1 }, CALL_OPTS),
      pool.call(SERVER_ID, WORKDIR, FAKE_OAUTH_TOOL, { n: 2 }, CALL_OPTS),
    ]);
    expect(grants(origin, "refresh_token")).toHaveLength(1);
    expect(calls.map((call) => call.isError)).toEqual([false, false]);
  });
});

describe("a refresh that fails (US-008)", () => {
  test("AC-19: a rejected refresh reports a sign-in failure at attempt 1", async () => {
    const origin = await start({ rejectRefresh: true });
    await seed(origin);
    origin.expireAccessTokens();
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool)).toMatchObject({
      kind: "connect-failed",
      reason: "needs sign-in: run nax mcp login s",
      attempt: 1,
      authRequired: true,
    });
  });

  test("AC-19: a transient 5xx refresh reports the same sign-in failure", async () => {
    const origin = await start();
    await seed(origin);
    origin.expireAccessTokens();
    const pool = poolFor(origin, { fetch: failingPath("/token", 503) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool)).toMatchObject({
      kind: "connect-failed",
      reason: "needs sign-in: run nax mcp login s",
      attempt: 1,
      authRequired: true,
    });
  });

  test("AC-24: the next use after a transient failure starts a new connect attempt and recovers", async () => {
    const origin = await start();
    await seed(origin);
    origin.expireAccessTokens();
    const pool = poolFor(origin, { fetch: failingPath("/token", 503, 1) });
    const first = await pool.listTools(SERVER_ID, WORKDIR);
    const reason = failedEvent(pool).reason;
    const second = await pool.listTools(SERVER_ID, WORKDIR);
    expect({
      first,
      reason,
      second: second.map((tool) => tool.name),
      // A connection exists only if this second use opened one: the failed entry was not reused.
      connected: pool.events().filter((event) => event.kind === "connected").length,
    }).toEqual({
      first: [],
      reason: "needs sign-in: run nax mcp login s",
      second: [FAKE_OAUTH_TOOL],
      connected: 1,
    });
  });

  test("a refusal that quotes the refresh token puts it in no reason and no printed line", async () => {
    const origin = await start({ rejectRefresh: true, echoTokenError: true });
    const entry = origin.seedEntry();
    await writeMcpOAuthEntry(SERVER_ID, entry);
    origin.expireAccessTokens();
    const pool = poolFor(origin);

    const captured = await withConsoleCapture(() => pool.listTools(SERVER_ID, WORKDIR));

    const refreshToken = String(entry.tokens?.refresh_token);
    const spoken = [...pool.events().flatMap((event) => ("reason" in event ? [event.reason] : [])), ...captured.lines];
    expect({
      // Non-vacuous: the origin refused the rotation and quoted the token it was sent, which is the
      // free-form text the SDK would otherwise repeat in its warnings and in the error nax reports.
      echoed: origin.tokenErrors.some((text) => text.includes(refreshToken)),
      reason: failedEvent(pool).reason,
      leaks: spoken.filter((text) => text.includes(refreshToken)),
    }).toEqual({ echoed: true, reason: "needs sign-in: run nax mcp login s", leaks: [] });
  });
});

describe("discovery that finds no OAuth (US-008)", () => {
  /** The context one 401 hands the hook, with `fetch` as the network under it. */
  function unauthorizedCtx(origin: FakeOAuthServer, fetch: typeof globalThis.fetch): McpUnauthorizedContext {
    return { response: challenge(origin), serverUrl: new URL(origin.mcpUrl), fetch };
  }

  test("AC-20: every well-known path answering 404 rejects with MCP_OAUTH_UNSUPPORTED", async () => {
    const origin = await start({ advertiseOAuth: false });
    const threw = await rejection(hookFor(origin)(unauthorizedCtx(origin, globalThis.fetch)));
    expect(threw).toEqual({ isNaxError: true, code: "MCP_OAUTH_UNSUPPORTED" });
  });

  test("AC-20: a network error during discovery rejects with MCP_OAUTH_UNSUPPORTED", async () => {
    const origin = await start();
    const offline = answering(() => {
      throw new Error("ECONNREFUSED");
    });
    const threw = await rejection(hookFor(origin)(unauthorizedCtx(origin, offline)));
    expect(threw).toEqual({ isNaxError: true, code: "MCP_OAUTH_UNSUPPORTED" });
  });

  test("AC-20: a 5xx during discovery rejects with MCP_OAUTH_UNSUPPORTED", async () => {
    const origin = await start();
    const broken = answering(() => new Response("bad gateway", { status: 500 }));
    const threw = await rejection(hookFor(origin)(unauthorizedCtx(origin, broken)));
    expect(threw).toEqual({ isNaxError: true, code: "MCP_OAUTH_UNSUPPORTED" });
  });

  test("AC-20: a body that is not metadata rejects with MCP_OAUTH_UNSUPPORTED", async () => {
    const origin = await start();
    const malformed = answering(
      () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const threw = await rejection(hookFor(origin)(unauthorizedCtx(origin, malformed)));
    expect(threw).toEqual({ isNaxError: true, code: "MCP_OAUTH_UNSUPPORTED" });
  });
});

describe("ordinary retry and failure caching still hold (US-008)", () => {
  test("AC-21: an OAuth-unsupported failure is retried 3 times once and then cached", async () => {
    const origin = await start({ advertiseOAuth: false });
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect({ attempts: attemptsSpent(pool), initializations: initializations(origin) }).toEqual({
      attempts: 3,
      initializations: 3,
    });
  });

  test("AC-22: a 401 straight after a good sign-in is retried 3 times once and then cached", async () => {
    const origin = await start();
    await seed(origin);
    let refusals = 0;
    // Every /mcp request is refused, so the request the SDK retries after a successful sign-in is
    // refused again: the connect ends in the SDK's own "401 after re-authentication" failure.
    const refusing = fetchStub(async (input, init) => {
      if (pathOf(input) !== "/mcp") return await globalThis.fetch(input, init);
      refusals++;
      return challenge(origin);
    });
    const pool = poolFor(origin, { fetch: refusing });
    await pool.listTools(SERVER_ID, WORKDIR);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect({ attempts: attemptsSpent(pool), refusals }).toEqual({
      // Three attempts of one refused request each, plus the one retry the SDK makes after each
      // successful sign-in: the failure is retried by the pool's budget and then cached.
      attempts: 3,
      refusals: 6,
    });
    expect(grants(origin, "refresh_token").length).toBeGreaterThan(0);
  });
});

describe("a store this build cannot read (US-008)", () => {
  test("AC-23: a corrupt store still asks a person to sign in", async () => {
    const origin = await start();
    await Bun.write(mcpCredentialsPath(), "{ this is not json");
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("needs sign-in: run nax mcp login s");
  });

  test("AC-23: a store written by another version still asks a person to sign in", async () => {
    const origin = await start();
    await Bun.write(mcpCredentialsPath(), `${JSON.stringify({ version: 2, servers: {} })}\n`);
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("needs sign-in: run nax mcp login s");
  });

  test("AC-23: a store whose entry has no tokens still asks a person to sign in", async () => {
    const origin = await start();
    const entry = origin.seedEntry();
    await writeMcpOAuthEntry(SERVER_ID, { url: entry.url, savedAt: entry.savedAt });
    const pool = poolFor(origin);
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("needs sign-in: run nax mcp login s");
  });
});
