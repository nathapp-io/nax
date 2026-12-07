/**
 * Machine sign-in and the scope reason (US-009), against the fake OAuth origin.
 *
 * Every case drives nax's own `createMcpPool` wrapper — the seam chat, `nax run` and the memory
 * provider all use — so what is pinned is the whole path: the pool's `auth` resolver through
 * `createNaxMcpAuth` to the token on the wire, and the reason the pool reports when a connection is
 * refused. A `client_credentials` server signs in with no person and no store; the store is nax's
 * real one, redirected by `test/preload.ts` into an isolated global config directory.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setAgentLogger } from "@nathapp/nax-agent";
import type { McpServerEvent } from "@nathapp/nax-agent/mcp";
import {
  assertDefined,
  FAKE_OAUTH_TOOL,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  type FakeOAuthTokenRequest,
  fakeOAuthServer,
  type MockLogger,
  makeLogger,
  withConsoleCapture,
} from "@test/helpers";
import type { McpServerConfig } from "@/config";
import { globalConfigDir } from "@/config/paths";
import { type McpOAuthEntry, mcpCredentialsPath, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp/oauth-store";
import { createMcpPool } from "@/mcp/pool";

const SERVER_ID = "s";
/** The stored-session server AC-7 refreshes alongside the machine one, on the same origin. */
const INTERACTIVE_ID = "i";
/** A trusted, existing directory: `test/preload.ts` trusts the filesystem root, which covers it. */
const WORKDIR = "/nax-mcp-oauth-workdir";
const SECRET_VAR = "FAKE_MCP_SECRET";
const SECRET = "sec-4242";
const CLIENT_ID = "pre-1";
const RETRY = { maxAttempts: 3, baseDelayMs: 0 };

type Pool = ReturnType<typeof createMcpPool>;
type Failed = Extract<McpServerEvent, { kind: "connect-failed" }>;

const origins: FakeOAuthServer[] = [];
const pools: Pool[] = [];
/** What the environment held before this file touched it, so a machine secret never outlives a case. */
const inheritedSecret = process.env[SECRET_VAR];

beforeEach(async () => {
  await rm(mcpCredentialsPath(), { force: true });
});

afterEach(async () => {
  setAgentLogger(null);
  setSecret(inheritedSecret);
  await Promise.allSettled(pools.splice(0).map((pool) => pool.close()));
  await Promise.allSettled(origins.splice(0).map((origin) => origin.close()));
  await rm(mcpCredentialsPath(), { force: true });
});

/** Set the client secret's variable, or remove it from the environment entirely for `undefined`. */
function setSecret(value: string | undefined): void {
  if (value === undefined) delete process.env[SECRET_VAR];
  else process.env[SECRET_VAR] = value;
}

async function start(opts: FakeOAuthServerOptions = {}): Promise<FakeOAuthServer> {
  const origin = await fakeOAuthServer(opts);
  origins.push(origin);
  return origin;
}

function server(url: string, over: Partial<McpServerConfig> = {}): McpServerConfig {
  return { url, args: [], env: {}, stages: ["*"], timeoutMs: 5_000, enabled: true, ...over };
}

/** The `oauth` block of a machine server: the pre-registered client, the secret's variable and the issuer. */
function machineOAuth(origin: FakeOAuthServer): NonNullable<McpServerConfig["oauth"]> {
  return { grant: "client_credentials", clientId: CLIENT_ID, clientSecretEnv: SECRET_VAR, issuer: origin.issuer };
}

function machineServer(origin: FakeOAuthServer, over: Partial<McpServerConfig> = {}): McpServerConfig {
  return server(origin.mcpUrl, { oauth: machineOAuth(origin), ...over });
}

function poolFor(servers: Record<string, McpServerConfig>, over: { fetch?: typeof fetch } = {}): Pool {
  const created = createMcpPool({ servers, retry: RETRY, ...over });
  pools.push(created);
  return created;
}

/**
 * A `fetch` that answers every request itself, and carries the real `preconnect` so it satisfies the
 * global's type: what the no-scope case needs is a challenge the fake server cannot be told to send.
 */
function answeringScopeChallenge(): typeof fetch {
  const stub = async (): Promise<Response> =>
    new Response(null, { status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope"' } });
  return Object.assign(stub, { preconnect: globalThis.fetch.preconnect });
}

/** Write `origin`'s seeded session to the store under `serverId`. */
async function seed(origin: FakeOAuthServer, serverId: string = SERVER_ID): Promise<McpOAuthEntry> {
  const entry = origin.seedEntry();
  await writeMcpOAuthEntry(serverId, entry);
  return entry;
}

/** The connect failure the pool recorded last for `serverId`. */
function failedEvent(pool: Pool, serverId: string = SERVER_ID): Failed {
  const event = pool
    .events()
    .filter((entry): entry is Failed => entry.kind === "connect-failed" && entry.serverId === serverId)
    .at(-1);
  assertDefined(event, `a connect-failed event for ${serverId}`);
  return event;
}

/**
 * How many connect attempts the pool spent on this key: it records one `connect-failed` event per
 * failed attempt, and a cached key records none on the next use.
 */
function attemptsSpent(pool: Pool, serverId: string = SERVER_ID): number {
  return pool.events().filter((event) => event.kind === "connect-failed" && event.serverId === serverId).length;
}

/** The `/token` requests that asked for `grantType`, in order. */
function grants(origin: FakeOAuthServer, grantType: string): FakeOAuthTokenRequest[] {
  return origin.tokenRequests.filter((request) => request.grant_type === grantType);
}

/** The tool names a listing returned, the shape every "it connected" assertion compares. */
function names(tools: readonly { name: string }[]): string[] {
  return tools.map((tool) => tool.name);
}

/**
 * AC-10: with the variable holding `value`, the first use fails once — one attempt, not the retry
 * budget — and a second use, the variable now set, opens again and connects. A cached failure could
 * not do that.
 */
async function expectOneAttemptThenReopen(value: string | undefined): Promise<void> {
  setSecret(value);
  const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
  const pool = poolFor({ [SERVER_ID]: machineServer(origin) });
  const first = await pool.listTools(SERVER_ID, WORKDIR);
  const attempts = attemptsSpent(pool);
  setSecret(SECRET);
  const second = await pool.listTools(SERVER_ID, WORKDIR);
  expect({ first, attempts, second: names(second) }).toEqual({
    first: [],
    attempts: 1,
    second: [FAKE_OAUTH_TOOL],
  });
}

/** Every `at-`/`rt-` token the fake origin's recorded traffic carries: a request header or a token body. */
function tokensInTraffic(origin: FakeOAuthServer): string[] {
  const text = origin.requests
    .flatMap((request) => [request.path, request.body ?? "", ...Object.values(request.headers)])
    .join("\n");
  return text.match(/[ar]t-[0-9a-f-]{36}/g) ?? [];
}

/** The strings that must never reach a reason or a log: the client secret and every token this run saw. */
async function secretStrings(origin: FakeOAuthServer, seeded: McpOAuthEntry): Promise<string[]> {
  const refreshed = await readMcpOAuthEntry(INTERACTIVE_ID, origin.mcpUrl);
  const tokens = [seeded, refreshed].flatMap((entry) => [entry?.tokens?.access_token, entry?.tokens?.refresh_token]);
  const all = [SECRET, ...tokens, ...tokensInTraffic(origin)].filter(
    (value): value is string => typeof value === "string",
  );
  return [...new Set(all)];
}

/** Everything a case printed: every event reason, and every logger call's stage, message and data. */
function spoken(pool: Pool, logger: MockLogger): string[] {
  const reasons = pool.events().flatMap((event) => ("reason" in event ? [event.reason] : []));
  const logged = logger.calls.map((call) => `${call.stage} ${call.message} ${JSON.stringify(call.data ?? {})}`);
  return [...reasons, ...logged];
}

describe("a connect refused for scope says what to widen (US-009)", () => {
  test("AC-1: a stored session refused 403 insufficient_scope names the scope and the sign-in", async () => {
    const origin = await start({ insufficientScope: "admin" });
    await seed(origin);
    const pool = poolFor({ [SERVER_ID]: server(origin.mcpUrl) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe(
      "needs sign-in with more scope (admin): set mcp.servers.s.oauth.scope and run nax mcp login s",
    );
  });

  test("a scope refusal that names no scope omits the clause", async () => {
    const origin = await start();
    await seed(origin);
    const pool = poolFor({ [SERVER_ID]: server(origin.mcpUrl) }, { fetch: answeringScopeChallenge() });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe(
      "needs sign-in with more scope: set mcp.servers.s.oauth.scope and run nax mcp login s",
    );
  });
});

describe("a client_credentials server signs itself in (US-009)", () => {
  test("AC-2: the machine connect lists the protected server's tool", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const tools = await poolFor({ [SERVER_ID]: machineServer(origin) }).listTools(SERVER_ID, WORKDIR);
    expect(names(tools)).toEqual([FAKE_OAUTH_TOOL]);
  });

  test("AC-3: that connect spends exactly one client_credentials grant for the configured client", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    await poolFor({ [SERVER_ID]: machineServer(origin) }).listTools(SERVER_ID, WORKDIR);
    expect(grants(origin, "client_credentials").map((request) => request.client_id)).toEqual([CLIENT_ID]);
  });

  test("AC-4: a machine connect that works still writes no credentials-mcp.json", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const tools = await poolFor({ [SERVER_ID]: machineServer(origin) }).listTools(SERVER_ID, WORKDIR);
    const store = join(globalConfigDir(), "credentials-mcp.json");
    expect({ tools: names(tools), exists: await Bun.file(store).exists() }).toEqual({
      tools: [FAKE_OAUTH_TOOL],
      exists: false,
    });
  });

  test("AC-5: an unset secret variable is reported by name, never by value", async () => {
    setSecret(undefined);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const pool = poolFor({ [SERVER_ID]: machineServer(origin) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool).reason).toBe("mcp server s: oauth.clientSecretEnv FAKE_MCP_SECRET is not set");
  });

  test("AC-6: that missing-variable failure asks for a sign-in", async () => {
    setSecret(undefined);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const pool = poolFor({ [SERVER_ID]: machineServer(origin) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool)).toMatchObject({ kind: "connect-failed", serverId: SERVER_ID, authRequired: true });
  });

  test("AC-7: no reason and no log line carries the secret or any issued token", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const logger = makeLogger();
    setAgentLogger(logger);
    const pool = poolFor({
      [SERVER_ID]: machineServer(origin),
      [INTERACTIVE_ID]: server(origin.mcpUrl),
    });
    // The machine connect first, so its token is in this run's traffic before the session rotates.
    expect(names(await pool.listTools(SERVER_ID, WORKDIR))).toEqual([FAKE_OAUTH_TOOL]);
    const seeded = await seed(origin, INTERACTIVE_ID);
    origin.expireAccessTokens();
    expect(names(await pool.listTools(INTERACTIVE_ID, WORKDIR))).toEqual([FAKE_OAUTH_TOOL]);

    const secrets = await secretStrings(origin, seeded);
    const spokenText = spoken(pool, logger);
    // Non-vacuous: the harvest really holds the secret, an access token and a refresh token, and the
    // case really printed something to check.
    const leaked = spokenText.flatMap((text) => secrets.filter((secret) => text.includes(secret)));
    expect({
      secret: secrets.includes(SECRET),
      access: secrets.some((value) => value.startsWith("at-")),
      refresh: secrets.some((value) => value.startsWith("rt-")),
      spoken: spokenText.length > 0,
      leaked,
    }).toEqual({ secret: true, access: true, refresh: true, spoken: true, leaked: [] });
  });

  test("AC-8: a credential bound to another issuer sends no client_credentials grant", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const elsewhere = { ...machineOAuth(origin), issuer: "https://other.test" };
    const pool = poolFor({ [SERVER_ID]: machineServer(origin, { oauth: elsewhere }) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(grants(origin, "client_credentials")).toEqual([]);
  });

  test("AC-9: that issuer mismatch is reported as a connect failure for the server", async () => {
    setSecret(SECRET);
    const origin = await start({ preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET } });
    const elsewhere = { ...machineOAuth(origin), issuer: "https://other.test" };
    const pool = poolFor({ [SERVER_ID]: machineServer(origin, { oauth: elsewhere }) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect({
      failed: attemptsSpent(pool),
      reason: failedEvent(pool).reason.includes("Authorization server mismatch"),
      connected: pool.events().some((event) => event.kind === "connected"),
    }).toEqual({ failed: 3, reason: true, connected: false });
  });

  test("AC-10: an unset secret variable costs one attempt and is not cached", async () => {
    await expectOneAttemptThenReopen(undefined);
  });

  test("AC-10: an empty secret variable costs one attempt and is not cached", async () => {
    await expectOneAttemptThenReopen("");
  });

  test("AC-11: a machine connect refused 403 insufficient_scope asks for the wider scope only", async () => {
    setSecret(SECRET);
    const origin = await start({
      preRegistered: { clientId: CLIENT_ID, clientSecret: SECRET },
      insufficientScope: "admin",
    });
    const pool = poolFor({ [SERVER_ID]: machineServer(origin) });
    await pool.listTools(SERVER_ID, WORKDIR);
    expect(failedEvent(pool)).toMatchObject({
      kind: "connect-failed",
      serverId: SERVER_ID,
      reason: "needs more scope (admin): set mcp.servers.s.oauth.scope",
      authRequired: true,
    });
  });
});

describe("an authorization server that quotes what it was sent (US-009 AC-7)", () => {
  test("a refusal quoting the client secret puts it in no reason, no log line and no console line", async () => {
    setSecret(SECRET);
    // The origin knows a different secret, so it refuses the grant — and answers with a free-form
    // `error_description` quoting the secret the request presented. That text reaches the SDK's own
    // `console.warn` diagnostics and the error it throws before nax sees either.
    const origin = await start({
      preRegistered: { clientId: CLIENT_ID, clientSecret: "server-side-secret" },
      echoTokenError: true,
    });
    const logger = makeLogger();
    setAgentLogger(logger);
    const pool = poolFor({ [SERVER_ID]: machineServer(origin) });

    const captured = await withConsoleCapture(() => pool.listTools(SERVER_ID, WORKDIR));

    const spokenText = [...spoken(pool, logger), ...captured.lines];
    expect({
      // Non-vacuous: the origin really quoted the secret, the connect really failed, and the run
      // really printed text this case checks.
      echoed: origin.tokenErrors.some((text) => text.includes(SECRET)),
      failed: failedEvent(pool).reason.length > 0,
      spoken: spokenText.length > 0,
      leaks: spokenText.filter((text) => text.includes(SECRET)),
    }).toEqual({ echoed: true, failed: true, spoken: true, leaks: [] });
  });

  test("a refusal answered HTTP 200 leaks the secret just as little", async () => {
    setSecret(SECRET);
    // The same quoting server, but its refusal arrives as a *successful* answer: the SDK reads an
    // OAuth error document out of an HTTP 200 token response too (it tries the body as tokens,
    // fails, sees `error` and throws the description), so the status cannot be what the boundary
    // trusts. `safeOAuthFetch` reduces the answer on its body's shape instead.
    const origin = await start({
      preRegistered: { clientId: CLIENT_ID, clientSecret: "server-side-secret" },
      echoTokenError: true,
      tokenErrorStatus: 200,
    });
    const logger = makeLogger();
    setAgentLogger(logger);
    const pool = poolFor({ [SERVER_ID]: machineServer(origin) });

    const captured = await withConsoleCapture(() => pool.listTools(SERVER_ID, WORKDIR));

    const spokenText = [...spoken(pool, logger), ...captured.lines];
    expect({
      // Non-vacuous: the refusal really was a 200 carrying the quoted secret, the connect really
      // failed, and the run really printed text this case checks.
      status: origin.tokenRefusalStatuses.at(-1),
      echoed: origin.tokenErrors.some((text) => text.includes(SECRET)),
      failed: failedEvent(pool).reason.length > 0,
      spoken: spokenText.length > 0,
      leaks: spokenText.filter((text) => text.includes(SECRET)),
    }).toEqual({ status: 200, echoed: true, failed: true, spoken: true, leaks: [] });
  });
});
