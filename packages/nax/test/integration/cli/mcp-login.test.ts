/**
 * `nax mcp login` against the fake OAuth origin (US-010): the browser sign-in with a loopback
 * callback, what it prints, and what it stores.
 *
 * Every case drives nax's own `runMcpLoginCommand`, so what is pinned is the whole path from the
 * resolved server through the SDK `auth()` orchestrator to the `credentials-mcp.json` store: the
 * loopback redirect URI, dynamic registration, the PKCE authorization request, the code exchange
 * and the single write that makes the next connection signed in. The store is nax's real one,
 * redirected by `test/preload.ts` into an isolated global config directory.
 *
 * A test "browser" is the `openUrl` stub the fixture documents: it fetches the authorization URL
 * with `redirect: "manual"` and then requests the `Location` it got — the loopback callback.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
  assertDefined,
  FAKE_OAUTH_TOOL,
  type FakeOAuthServer,
  fakeOAuthServer,
  makeNaxConfig,
  waitForAsyncCondition,
  withDepsRestore,
} from "@test/helpers";
import { _mcpLoginDeps, runMcpLoginCommand } from "@/cli/mcp-login";
import type { McpServerConfig } from "@/config";
import { mcpCredentialsPath, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp/oauth-store";
import { createMcpPool } from "@/mcp/pool";

const SERVER_ID = "s";
/** A trusted, existing directory: `test/preload.ts` trusts the filesystem root, which covers it. */
const WORKDIR = "/nax-mcp-login-workdir";
const RETRY = { maxAttempts: 1, baseDelayMs: 0 };
/** What a login prints before the browser is asked to open anything. */
const REDIRECT_PREFIX = "Redirect URI: ";

type Pool = ReturnType<typeof createMcpPool>;

/** What the test browser saw and did, so a case can assert on the order the login printed in. */
interface Browser {
  /** The `openUrl` stub: fetch the authorization URL, then request the callback it redirects to. */
  readonly open: (url: string) => Promise<void>;
  /** Every authorization URL the login handed the browser, in order. */
  readonly opened: string[];
  /** The loopback callback URL the fake authorization server redirected to, in order. */
  readonly callbacks: string[];
  /** What stdout held at the moment `open` was called. */
  readonly atOpen: string[];
}

const origins: FakeOAuthServer[] = [];
const pools: Pool[] = [];
let origin: FakeOAuthServer;
let stdout: string[] = [];
let stderr: string[] = [];
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;
let savedExitCode: typeof process.exitCode;

/** The config a login resolves its server from: one url server, no catalog to read. */
function stubConfig(over: Partial<McpServerConfig> = {}): void {
  const server: McpServerConfig = {
    url: origin.mcpUrl,
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: 5_000,
    enabled: true,
    ...over,
  };
  _mcpLoginDeps.loadConfig = async () =>
    makeNaxConfig({ resources: { claudeCode: false }, mcp: { servers: { [SERVER_ID]: server } } });
}

/** A fresh test browser: what a person with a working browser does with the URL the login prints. */
function testBrowser(): Browser {
  const opened: string[] = [];
  const callbacks: string[] = [];
  const atOpen: string[] = [];
  const open = async (url: string): Promise<void> => {
    opened.push(url);
    atOpen.push(...stdout);
    const authorize = await fetch(url, { redirect: "manual" });
    const location = authorize.headers.get("location");
    if (location === null) throw new Error(`the fake authorization server sent no Location for ${url}`);
    callbacks.push(location);
    // What a browser does next: follow the redirect to the loopback callback this sign-in announced.
    await (await fetch(location)).text();
  };
  return { open, opened, callbacks, atOpen };
}

/** Run one login with `over` as the server config, using the test browser unless one is given. */
async function login(over: { server?: Partial<McpServerConfig>; openUrl?: Browser["open"] } = {}): Promise<Browser> {
  const browser = testBrowser();
  _mcpLoginDeps.openUrl = over.openUrl ?? browser.open;
  stubConfig(over.server ?? {});
  await runMcpLoginCommand(WORKDIR, SERVER_ID);
  return browser;
}

/** The redirect URI the login printed: what a pre-registered client must allow, and what everything else is checked against. */
function printedRedirectUri(): string {
  const line = stdout.find((entry) => entry.startsWith(REDIRECT_PREFIX));
  assertDefined(line, "the printed Redirect URI line");
  return line.slice(REDIRECT_PREFIX.length);
}

/** The one `/authorize` request the fake origin recorded, as a parsed URL with its query. */
function authorizationRequest(): URL {
  const request = origin.requests.find((entry) => entry.path.startsWith("/authorize"));
  assertDefined(request, "an /authorize request");
  return new URL(request.path, origin.issuer);
}

/** The `code_verifier` the token exchange presented: the value a login must never print. */
function presentedVerifier(): string {
  const request = origin.requests.find((entry) => entry.path.startsWith("/token"));
  assertDefined(request, "a /token request");
  const verifier = new URLSearchParams(request.body ?? "").get("code_verifier");
  assertDefined(verifier, "the token request's code_verifier");
  return verifier;
}

describe("nax mcp login (US-010)", () => {
  withDepsRestore(_mcpLoginDeps);

  beforeEach(async () => {
    origin = await fakeOAuthServer();
    origins.push(origin);
    stdout = [];
    stderr = [];
    // Five minutes is the command's own default; a case here finishes in milliseconds, and a login
    // that hangs must not leave that timer armed in the worker process the other test files share.
    _mcpLoginDeps.timeoutMs = 15_000;
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
    logSpy = spyOn(console, "log").mockImplementation((line: unknown) => {
      stdout.push(String(line));
    });
    errorSpy = spyOn(console, "error").mockImplementation((line: unknown) => {
      stderr.push(String(line));
    });
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    logSpy = undefined;
    errorSpy = undefined;
    process.exitCode = savedExitCode;
    await Promise.allSettled(pools.splice(0).map((pool) => pool.close()));
    await Promise.allSettled(origins.splice(0).map((server) => server.close()));
    await rm(mcpCredentialsPath(), { force: true });
  });

  describe("a successful sign-in", () => {
    test("AC-1: prints Signed in to s.", async () => {
      await login();

      expect(stdout).toContain(`Signed in to ${SERVER_ID}.`);
    });

    test("AC-2: leaves process.exitCode 0", async () => {
      await login();

      expect(process.exitCode).toBe(0);
    });

    test("AC-3: the store holds an entry whose access token the fake server issued", async () => {
      await login();

      const entry = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      // `at-<uuid>` is the shape the fixture mints; nothing else in this path can produce one.
      expect(String(entry?.tokens?.access_token)).toMatch(/^at-[0-9a-f]{8}-[0-9a-f]{4}-/);
    });

    test("AC-4: the fake server records one registration for the loopback redirect URI", async () => {
      await login();

      expect(origin.registrations).toEqual([{ redirect_uris: [printedRedirectUri()], client_id: expect.any(String) }]);
    });

    test("AC-5: the stored redirectUri is the redirect URI the login printed", async () => {
      await login();

      const entry = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      expect(entry?.redirectUri).toBe(printedRedirectUri());
    });

    test("AC-6: the authorization request asks for an S256 code challenge", async () => {
      await login();

      expect(authorizationRequest().searchParams.get("code_challenge_method")).toBe("S256");
    });

    test("AC-7: the authorization request carries a non-empty state", async () => {
      await login();

      expect(authorizationRequest().searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    test("AC-8: the redirect URI and the authorization URL are printed before the browser opens", async () => {
      const browser = await login();

      const redirectAt = browser.atOpen.indexOf(`${REDIRECT_PREFIX}${printedRedirectUri()}`);
      const promptAt = browser.atOpen.indexOf(`Open this URL to sign in to ${SERVER_ID}:`);
      const urlAt = browser.atOpen.indexOf(browser.opened[0] ?? "");
      expect({ redirectAt, promptAt, urlAt, afterPrompt: urlAt === promptAt + 1 }).toEqual({
        redirectAt: 0,
        promptAt: 1,
        urlAt: 2,
        afterPrompt: true,
      });
    });

    test("AC-9: a pool connects with the session the login saved", async () => {
      await login();
      const pool = createMcpPool({
        servers: {
          [SERVER_ID]: { url: origin.mcpUrl, args: [], env: {}, stages: ["*"], timeoutMs: 5_000, enabled: true },
        },
        retry: RETRY,
      });
      pools.push(pool);

      const tools = await pool.listTools(SERVER_ID, WORKDIR);

      expect(tools.map((tool) => tool.name)).toEqual([FAKE_OAUTH_TOOL]);
    });
  });

  describe("a second sign-in over a stored session", () => {
    beforeEach(async () => {
      await writeMcpOAuthEntry(SERVER_ID, origin.seedEntry());
    });

    test("AC-10: it still requests the authorization URL through openUrl", async () => {
      const browser = await login();

      expect(browser.opened).toHaveLength(1);
      expect(browser.opened[0]).toContain("/authorize?");
    });

    test("AC-11: it replaces the stored access token", async () => {
      const seeded = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);

      await login();

      const stored = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      expect(stored?.tokens?.access_token).not.toBe(seeded?.tokens?.access_token);
      expect(String(stored?.tokens?.access_token)).toMatch(/^at-[0-9a-f]{8}-/);
    });
  });

  describe("a browser that cannot be opened", () => {
    test("AC-12: the printed authorization URL completes the sign-in", async () => {
      stubConfig();
      _mcpLoginDeps.openUrl = () => {
        throw new Error("no browser on this machine");
      };

      const running = runMcpLoginCommand(WORKDIR, SERVER_ID);
      const authorizeUrl = await waitForAsyncCondition(
        async () => stdout.find((line) => line.startsWith(`${origin.issuer}/authorize`)),
        (value) => value !== undefined,
      );
      assertDefined(authorizeUrl, "the printed authorization URL");
      const authorize = await fetch(authorizeUrl, { redirect: "manual" });
      const location = authorize.headers.get("location");
      assertDefined(location, "the redirect to the loopback callback");
      await (await fetch(location)).text();
      await running;

      expect(stdout).toContain(`Signed in to ${SERVER_ID}.`);
    });
  });

  describe("what the sign-in must never print", () => {
    test("AC-13: no authorization code, PKCE verifier, access token or refresh token reaches stdout or stderr", async () => {
      const browser = await login();
      const callback = new URL(browser.callbacks[0] ?? "");
      const entry = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      const secrets = [
        callback.searchParams.get("code") ?? "",
        presentedVerifier(),
        String(entry?.tokens?.access_token ?? ""),
        String(entry?.tokens?.refresh_token ?? ""),
      ];
      // Non-vacuous: each value exists, so an empty-string match cannot pass this case.
      expect(secrets.map((secret) => secret.length > 0)).toEqual([true, true, true, true]);

      const printed = [...stdout, ...stderr];

      expect(printed.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    });
  });
});
