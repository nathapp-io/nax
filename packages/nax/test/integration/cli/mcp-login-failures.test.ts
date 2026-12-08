/**
 * `nax mcp login` failures and client-registration reuse (US-011), against the fake OAuth origin.
 *
 * US-010 pinned the sign-in that works. This file pins what happens when it cannot finish — a
 * foreign `state`, an `error` callback, a browser that never comes back, a login that is cancelled,
 * a code the server will not redeem, and a callback port another process holds — plus the two ways
 * a login avoids registering a client it already has: the store's client for this very redirect
 * URI, and an explicitly configured public `clientId`.
 *
 * Every case drives nax's own `runMcpLoginCommand`, so what is pinned is the whole path from the
 * resolved server through the SDK `auth()` orchestrator to the `credentials-mcp.json` store. The
 * store is nax's real one, redirected by `test/preload.ts` into an isolated global config
 * directory, so "the store is unchanged" is a claim about the real file.
 *
 * A test "browser" is the `openUrl` stub the fixture documents: it fetches the authorization URL
 * with `redirect: "manual"` and then requests the `Location` it got — the loopback callback. No
 * expectation is ever made inside one of those stubs: the login deliberately ignores a throwing
 * opener, so a failed expectation there would be swallowed. A stub records what it saw and the test
 * asserts afterwards.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import {
  assertDefined,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  fakeOAuthServer,
  makeNaxConfig,
  waitForCondition,
  withDepsRestore,
} from "@test/helpers";
import { _mcpLoginDeps, runMcpLoginCommand } from "@/cli/mcp-login";
import type { McpServerConfig } from "@/config";
import type { McpOAuthEntry } from "@/mcp";
import { _oauthStoreDeps, mcpCredentialsPath, readMcpOAuthEntry, writeMcpOAuthEntry } from "@/mcp/oauth-store";

const SERVER_ID = "s";
/** A trusted, existing directory: `test/preload.ts` trusts the filesystem root, which covers it. */
const WORKDIR = "/nax-mcp-login-failures-workdir";
/** What every failed login writes before its reason. */
const FAILED_PREFIX = `Sign-in to ${SERVER_ID} failed: `;
/** What a login prints before the browser is asked to open anything. */
const REDIRECT_PREFIX = "Redirect URI: ";
/** A `state` no login on this machine sent: what another flow's callback, or a composed one, carries. */
const FOREIGN_STATE = "a-state-this-sign-in-never-sent";
/** A redirect URI on the discard port, so a URI no loopback listener of this machine holds. */
const FOREIGN_REDIRECT_URI = "http://127.0.0.1:7/callback";
/** Control characters a failure line must not carry: the terminal it lands on would act on them. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control bytes are exactly what is asserted absent here.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** What a test browser saw and did, so a case can assert on what the login handed it. */
interface Browser {
  /** The `openUrl` stub: fetch the authorization URL, then request the callback it redirects to. */
  readonly open: (url: string) => Promise<void>;
  /** The loopback callback URL the fake authorization server redirected to, in order. */
  readonly callbacks: string[];
}

/** What a request to a callback URL got: the status it answered, or "refused" when nothing listens. */
type PortAnswer = { readonly status: number } | "refused";

const origins: FakeOAuthServer[] = [];
const held: Bun.Server<unknown>[] = [];
let origin: FakeOAuthServer;
let stdout: string[] = [];
let stderr: string[] = [];
/** The SDK's own `[mcp-sdk]` diagnostics: not lines nax authors or redacts, kept apart from `stderr`. */
let warnings: string[] = [];
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;
let warnSpy: ReturnType<typeof spyOn> | undefined;
let savedExitCode: typeof process.exitCode;

/** Start another fake origin for a case that needs its options; `beforeEach` starts the plain one. */
async function startOrigin(opts: FakeOAuthServerOptions = {}): Promise<FakeOAuthServer> {
  const started = await fakeOAuthServer(opts);
  origins.push(started);
  return started;
}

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

/** Fetch an authorization URL without following it, and return the callback URL it redirects to. */
async function followRedirect(url: string): Promise<string> {
  const authorize = await fetch(url, { redirect: "manual" });
  const location = authorize.headers.get("location");
  if (location === null) throw new Error(`the fake authorization server sent no Location for ${url}`);
  return location;
}

/** A fresh test browser: what a person with a working browser does with the URL the login prints. */
function testBrowser(): Browser {
  const callbacks: string[] = [];
  const open = async (url: string): Promise<void> => {
    const callback = await followRedirect(url);
    callbacks.push(callback);
    // What a browser does next: follow the redirect to the loopback callback this sign-in announced.
    await (await fetch(callback)).text();
  };
  return { open, callbacks };
}

/** Run one login with `over` as the server config, using the test browser unless one is given. */
async function login(over: { server?: Partial<McpServerConfig>; openUrl?: Browser["open"] } = {}): Promise<Browser> {
  const browser = testBrowser();
  _mcpLoginDeps.openUrl = over.openUrl ?? browser.open;
  stubConfig(over.server ?? {});
  await runMcpLoginCommand(WORKDIR, SERVER_ID);
  return browser;
}

/** A browser that never opens anything: the case a person with no browser, or a closed tab, leaves. */
const idleBrowser = async (): Promise<void> => undefined;

/** The reason the login wrote: what follows `Sign-in to s failed: ` on stderr. */
function failureReason(): string {
  const line = stderr.find((entry) => entry.startsWith(FAILED_PREFIX));
  assertDefined(line, `a "${FAILED_PREFIX}" line on stderr`);
  return line.slice(FAILED_PREFIX.length);
}

/** Whether the login wrote its failure line at all — the shape AC-9 and AC-12 pin, with no reason. */
function failed(): boolean {
  return stderr.some((entry) => entry.startsWith(FAILED_PREFIX));
}

/** The redirect URI the login printed: this sign-in's loopback callback. */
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

/** What a request to `url` gets: its status, or "refused" when no listener holds the port any more. */
async function portAnswer(url: string): Promise<PortAnswer> {
  try {
    const response = await fetch(url);
    await response.text();
    return { status: response.status };
  } catch {
    return "refused";
  }
}

/** Hold a port, so a login asked for it cannot bind: what another process on that port looks like. */
function holdPort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("held") });
  held.push(server);
  assertDefined(server.port, "the held port");
  return server.port;
}

/** A port nothing holds right now, released again so a login can bind it: a fixed `callbackPort`. */
async function releasePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  assertDefined(probe.port, "the probe port");
  const port = probe.port;
  await probe.stop(true);
  return port;
}

/** What a foreign-state browser saw: the status each callback request answered, in order. */
interface ForeignStateBrowser {
  readonly open: Browser["open"];
  readonly statuses: number[];
}

/**
 * A browser that first requests the callback with a `state` this sign-in never sent — another flow's
 * redirect, or a request any local page can compose — and then, when `thenReal` is set, the real one.
 */
function browserWithForeignState(opts: { thenReal: boolean }): ForeignStateBrowser {
  const statuses: number[] = [];
  const open = async (url: string): Promise<void> => {
    const real = new URL(await followRedirect(url));
    const foreign = new URL(real);
    foreign.searchParams.set("state", FOREIGN_STATE);
    const answered = await fetch(foreign);
    await answered.text();
    statuses.push(answered.status);
    if (!opts.thenReal) return;
    const finished = await fetch(real);
    await finished.text();
    statuses.push(finished.status);
  };
  return { open, statuses };
}

/** A stored sign-in whose client was registered for a redirect URI this login will not use. */
function foreignRedirectEntry(): McpOAuthEntry {
  const seeded = origin.seedEntry();
  return {
    ...seeded,
    redirectUri: FOREIGN_REDIRECT_URI,
    clientInformation: { ...seeded.clientInformation, redirect_uris: [FOREIGN_REDIRECT_URI] },
  };
}

/** A store write held open, so a test can cancel the sign-in in the middle of it. */
interface HeldStoreWrite {
  /** Resolves once the login has reached the write. */
  readonly reached: Promise<void>;
  /** Let the write continue, with whatever cancellation arrived while it was held. */
  release(): void;
  /** Whether the writer was reached after the release, within the window a write would land in. */
  landed(): Promise<boolean>;
}

/**
 * Hold the store write's own wait — the directory it creates before it can replace the file — and
 * record whether the replacement is ever attempted.
 *
 * The write continues on its own after `release()`: the login has already ended by then, which is
 * exactly the ordering under test. `landed()` waits a bounded window, far longer than a released
 * write needs, because a write that must not happen has no positive event to await.
 */
function holdStoreWrite(windowMs = 250): HeldStoreWrite {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const wrote = Promise.withResolvers<void>();
  const mkdir = _oauthStoreDeps.mkdir;
  const writeFileAtomic = _oauthStoreDeps.writeFileAtomic;
  _oauthStoreDeps.mkdir = async (dir) => {
    reached.resolve();
    await released.promise;
    await mkdir(dir);
  };
  _oauthStoreDeps.writeFileAtomic = async (path, text, opts) => {
    wrote.resolve();
    return await writeFileAtomic(path, text, opts);
  };
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    landed: async () => {
      const expired = Promise.withResolvers<false>();
      const timer = setTimeout(() => expired.resolve(false), windowMs);
      try {
        return await Promise.race([wrote.promise.then(() => true), expired.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

describe("nax mcp login failures (US-011)", () => {
  withDepsRestore(_mcpLoginDeps);

  beforeEach(async () => {
    origin = await startOrigin();
    stdout = [];
    stderr = [];
    warnings = [];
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
    // The SDK writes its own `[mcp-sdk]` diagnostics through `console.warn`: lines nax does not
    // author, captured apart from `stderr` so a reason assertion stays about what nax printed — and
    // checked on their own where the rule is that a secret reached no terminal at all.
    warnSpy = spyOn(console, "warn").mockImplementation((line: unknown) => {
      warnings.push(String(line));
    });
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
    warnSpy?.mockRestore();
    logSpy = undefined;
    errorSpy = undefined;
    warnSpy = undefined;
    // Most cases here fail a login on purpose, and `runMcpLoginCommand` reports that through
    // `process.exitCode = 1`. Bun keeps a non-zero code when it is assigned `undefined`, so restoring
    // the captured value alone would leave the whole run — and the runner's own exit status — at 1
    // with every test green. Restore a number, and check it took.
    const restored = savedExitCode ?? 0;
    process.exitCode = restored;
    expect(process.exitCode).toBe(restored);
    await Promise.allSettled(held.splice(0).map((server) => server.stop(true)));
    await Promise.allSettled(origins.splice(0).map((server) => server.close()));
    await rm(mcpCredentialsPath(), { force: true });
  });

  // A callback whose `state` is not this sign-in's is not this sign-in's: it is answered and ignored,
  // so a stray or composed request to the loopback port cannot end a person's sign-in.
  describe("a callback for another sign-in", () => {
    test("is refused with 400 and the real callback that follows still signs in", async () => {
      const browser = browserWithForeignState({ thenReal: true });

      await login({ openUrl: browser.open });

      expect(browser.statuses).toEqual([400, 200]);
      expect(failed()).toBe(false);
      expect(stdout).toContain(`Signed in to ${SERVER_ID}.`);
      expect(process.exitCode).toBe(0);
    });

    test("writes a notice naming the mismatched state to stderr", async () => {
      await login({ openUrl: browserWithForeignState({ thenReal: true }).open });

      expect(stderr.some((line) => line.includes("state") && line.includes(SERVER_ID))).toBe(true);
    });

    test("stores the session the real callback earned", async () => {
      await login({ openUrl: browserWithForeignState({ thenReal: true }).open });

      const entry = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      expect(String(entry?.tokens?.access_token)).toMatch(/^at-[0-9a-f]{8}-/);
    });

    test("with no real callback after it, the login waits and fails on its deadline, store unchanged", async () => {
      _mcpLoginDeps.timeoutMs = 500;
      const seeded = origin.seedEntry();
      await writeMcpOAuthEntry(SERVER_ID, seeded);

      await login({ openUrl: browserWithForeignState({ thenReal: false }).open });

      expect(failureReason()).toContain("timed out");
      expect(process.exitCode).toBe(1);
      expect(await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl)).toEqual(seeded);
    });
  });

  describe("an authorization server that answers with an error", () => {
    beforeEach(async () => {
      origin = await startOrigin({ authorizeError: "access_denied" });
    });

    test("AC-4: fails the login with a reason naming the error", async () => {
      await login();

      expect(failureReason()).toContain("access_denied");
    });

    test("AC-5: sets process.exitCode 1", async () => {
      await login();

      expect(process.exitCode).toBe(1);
    });
  });

  describe("a browser that never comes back", () => {
    beforeEach(() => {
      _mcpLoginDeps.timeoutMs = 200;
    });

    test("AC-6: fails the login with a reason saying it timed out", async () => {
      await login({ openUrl: idleBrowser });

      expect(failureReason()).toContain("timed out");
    });

    test("AC-7: sets process.exitCode 1", async () => {
      await login({ openUrl: idleBrowser });

      expect(process.exitCode).toBe(1);
    });

    test("AC-8: the callback port accepts no connection afterwards", async () => {
      await login({ openUrl: idleBrowser });

      expect(await portAnswer(printedRedirectUri())).toBe("refused");
    });
  });

  describe("a cancelled sign-in", () => {
    withDepsRestore(_oauthStoreDeps);

    /** Start a login that waits for a browser that never comes, and abort it while it waits. */
    async function abortWhileWaiting(): Promise<string> {
      const controller = new AbortController();
      _mcpLoginDeps.openUrl = idleBrowser;
      stubConfig();
      const running = runMcpLoginCommand(WORKDIR, SERVER_ID, { signal: controller.signal });
      await waitForCondition(() => stdout.some((line) => line.startsWith(`${origin.issuer}/authorize`)));
      const redirectUri = printedRedirectUri();
      controller.abort();
      await running;
      return redirectUri;
    }

    test("AC-9: writes the failure line to stderr", async () => {
      await abortWhileWaiting();

      expect(failed()).toBe(true);
    });

    test("AC-10: sets process.exitCode 1", async () => {
      await abortWhileWaiting();

      expect(process.exitCode).toBe(1);
    });

    test("AC-11: the callback port accepts no connection afterwards", async () => {
      const redirectUri = await abortWhileWaiting();

      expect(await portAnswer(redirectUri)).toBe("refused");
    });

    test("a cancellation reaches a sign-in stalled in discovery, not only the callback wait", async () => {
      origin = await startOrigin({ stallDiscovery: true });
      _mcpLoginDeps.openUrl = idleBrowser;
      stubConfig();
      const controller = new AbortController();
      const running = runMcpLoginCommand(WORKDIR, SERVER_ID, { signal: controller.signal });
      // The redirect URI is printed before the first OAuth request, so this point in the flow is
      // discovery — the step that used to sit outside every bound.
      await waitForCondition(() => stdout.some((line) => line.startsWith(REDIRECT_PREFIX)));
      const redirectUri = printedRedirectUri();
      controller.abort();
      await running;

      expect({ failed: failed(), port: await portAnswer(redirectUri) }).toEqual({ failed: true, port: "refused" });
    });

    test("a cancellation during the code exchange writes no session", async () => {
      origin = await startOrigin({ stallToken: true });
      const seeded = origin.seedEntry();
      await writeMcpOAuthEntry(SERVER_ID, seeded);
      _mcpLoginDeps.openUrl = testBrowser().open;
      stubConfig();
      const controller = new AbortController();
      const running = runMcpLoginCommand(WORKDIR, SERVER_ID, { signal: controller.signal });
      // The callback really came back and the exchange really started: this is the window where a
      // sign-in can be cancelled after its tokens were asked for and before they were stored.
      await waitForCondition(() => origin.requests.some((request) => request.path.startsWith("/token")));
      controller.abort();
      await running;

      expect({ failed: failed(), stored: await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl) }).toEqual({
        failed: true,
        stored: seeded,
      });
    });

    test("a cancellation while the store writes leaves the previous session in place", async () => {
      const seeded = origin.seedEntry();
      await writeMcpOAuthEntry(SERVER_ID, seeded);
      // Hold the store's own wait — the directory it creates before it can replace the file — so the
      // cancellation lands in the window between the sign-in's last check and the replacement.
      const write = holdStoreWrite();
      _mcpLoginDeps.openUrl = testBrowser().open;
      stubConfig();
      const controller = new AbortController();
      const running = runMcpLoginCommand(WORKDIR, SERVER_ID, { signal: controller.signal });
      // The callback came back and the tokens were obtained: this is the commit, and its first await.
      await write.reached;
      controller.abort();
      // The command has already reported the cancellation when the held write is released: the very
      // ordering that used to let a session land after the person was told it did not.
      await running;
      const reported = failed();
      write.release();

      expect({
        reported,
        landed: await write.landed(),
        stored: await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl),
      }).toEqual({ reported: true, landed: false, stored: seeded });
    });
  });

  describe("an authorization server that never answers", () => {
    beforeEach(() => {
      _mcpLoginDeps.timeoutMs = 200;
    });

    test("a stalled discovery is ended by the deadline, and the port is released", async () => {
      origin = await startOrigin({ stallDiscovery: true });

      await login({ openUrl: idleBrowser });

      expect(failed()).toBe(true);
      expect(failureReason()).toContain("timed out");
      expect(await portAnswer(printedRedirectUri())).toBe("refused");
    });

    test("a stalled code exchange is ended by the deadline, and the port is released", async () => {
      origin = await startOrigin({ stallToken: true });

      // The browser really comes back — the callback is accepted — and the sign-in then hangs in the
      // token request, which is the other step that used to sit outside every bound.
      await login();

      expect(failureReason()).toContain("timed out");
      expect({ failed: failed(), port: await portAnswer(printedRedirectUri()) }).toEqual({
        failed: true,
        port: "refused",
      });
    });
  });

  describe("a code the server will not redeem", () => {
    beforeEach(async () => {
      origin = await startOrigin({ rejectCodeExchange: true });
    });

    test("AC-12: writes the failure line to stderr, naming the server and the cause", async () => {
      await login();

      expect(failed()).toBe(true);
      // The reason says which server failed and carries the server's refusal — the protocol's own
      // error code — so the person reading it is not left with the exit status alone. It is the
      // code, not the server's prose: `safeOAuthFetch` reduces a refused answer to `error` before
      // the SDK sees it (branch fix B1).
      expect(failureReason()).toContain(`mcp server ${SERVER_ID}`);
      expect(failureReason()).toContain("invalid_grant");
    });

    test("AC-13: sets process.exitCode 1", async () => {
      await login();

      expect(process.exitCode).toBe(1);
    });

    test("AC-14: leaves the store's entry for s exactly as it was", async () => {
      const seeded = origin.seedEntry();
      await writeMcpOAuthEntry(SERVER_ID, seeded);

      await login();

      expect(await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl)).toEqual(seeded);
    });
  });

  describe("a reason that is safe to print", () => {
    test("a refused code exchange never echoes the code or the PKCE verifier", async () => {
      origin = await startOrigin({ rejectCodeExchange: true });
      const browser = await login();
      const callback = new URL(browser.callbacks[0] ?? "");
      const code = callback.searchParams.get("code") ?? "";
      const secrets = [code, presentedVerifier()];
      // Non-vacuous: each value exists, and the server refused the code by quoting it back — the
      // free-form description that the SDK would otherwise repeat in its own `[mcp-sdk]` diagnostic
      // and carry into the error the failure line is built from.
      expect(secrets.map((secret) => secret.length > 0)).toEqual([true, true]);
      expect(origin.tokenErrors.filter((text) => text.includes(code))).not.toEqual([]);

      // Everything that reached a terminal, SDK warnings included: a warning is a line printed for
      // a person reading this command, so it is held to the same rule as the lines nax writes.
      const printed = [...stdout, ...stderr, ...warnings];
      expect(printed.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    });

    test("a refused code exchange that answers HTTP 200 still echoes nothing", async () => {
      // The same quoting server, refusing through a *successful* answer: the SDK reads an OAuth error
      // document out of an HTTP 200 token response (it tries the body as tokens, sees `error` and
      // throws the description), so the boundary has to reduce the answer on its body's shape rather
      // than on its status (branch fix B1).
      origin = await startOrigin({ rejectCodeExchange: true, tokenErrorStatus: 200 });
      const browser = await login();
      const callback = new URL(browser.callbacks[0] ?? "");
      const code = callback.searchParams.get("code") ?? "";
      const secrets = [code, presentedVerifier()];
      const printed = [...stdout, ...stderr, ...warnings];

      expect({
        // Non-vacuous: the refusal really arrived as a 200, and it really quoted a value this case
        // checks for.
        status: origin.tokenRefusalStatuses.at(-1),
        echoed: origin.tokenErrors.some((text) => secrets.some((secret) => secret.length > 0 && text.includes(secret))),
        failed: failed(),
        leaks: printed.filter((line) => secrets.some((secret) => secret.length > 0 && line.includes(secret))),
      }).toEqual({ status: 200, echoed: true, failed: true, leaks: [] });
    });

    test("a callback's error parameter cannot carry terminal control characters", async () => {
      origin = await startOrigin({ authorizeError: "\u001b[2JPoisoned" });

      await login();

      expect(failureReason()).toContain("Poisoned");
      expect(stderr.filter((line) => CONTROL_CHARS.test(line))).toEqual([]);
    });
  });

  describe("a callback port another process holds", () => {
    /** A login whose server asks for a port this test is already listening on. */
    async function loginOnHeldPort(): Promise<number> {
      const port = holdPort();
      _mcpLoginDeps.openUrl = idleBrowser;
      stubConfig({ oauth: { grant: "authorization_code", callbackPort: port } });
      await runMcpLoginCommand(WORKDIR, SERVER_ID);
      return port;
    }

    test("AC-15: writes the failure line to stderr, naming the port it could not have", async () => {
      const port = await loginOnHeldPort();

      expect(failed()).toBe(true);
      // The reason names the port and says it is taken: a bind error underneath would not tell the
      // person which of their settings to change.
      expect(failureReason()).toContain(`callback port ${port}`);
      expect(failureReason()).toContain("already in use");
    });

    test("AC-16: sets process.exitCode 1", async () => {
      await loginOnHeldPort();

      expect(process.exitCode).toBe(1);
    });
  });

  describe("the callback listener answers once", () => {
    test("AC-17: a second request to the callback URL is refused", async () => {
      // Recorded rather than asserted inside the stub: the login ignores a throwing `openUrl`,
      // so a failed expectation there would be swallowed and the case would pass for nothing.
      let first: PortAnswer | undefined;
      let second: PortAnswer | undefined;
      const open = async (url: string): Promise<void> => {
        const callback = await followRedirect(url);
        first = await portAnswer(callback);
        second = await portAnswer(callback);
      };

      await login({ openUrl: open });

      expect({ first, second }).toEqual({ first: { status: 200 }, second: { status: 404 } });
    });
  });

  describe("reusing a registered client", () => {
    test("AC-18: a stored client registered for this redirect URI is reused, so nothing is registered", async () => {
      const server: Partial<McpServerConfig> = {
        oauth: { grant: "authorization_code", callbackPort: await releasePort() },
      };

      await login({ server });
      const registered = origin.registrations.length;
      await login({ server });

      expect({ registered, afterSecondLogin: origin.registrations.length }).toEqual({
        registered: 1,
        afterSecondLogin: 1,
      });
      // Non-vacuous: the second login reused the stored client and finished, rather than failing
      // before it reached a registration it would otherwise have made.
      expect(stdout.filter((line) => line === `Signed in to ${SERVER_ID}.`)).toHaveLength(2);
    });

    test("AC-19: a stored client registered for another redirect URI is registered again", async () => {
      await writeMcpOAuthEntry(SERVER_ID, foreignRedirectEntry());

      await login();

      expect(origin.registrations).toHaveLength(1);
    });

    test("AC-20: the store's redirectUri becomes this login's redirect URI", async () => {
      await writeMcpOAuthEntry(SERVER_ID, foreignRedirectEntry());

      await login();

      const stored = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      expect(stored?.redirectUri).toBe(printedRedirectUri());
    });

    test("an issuer stamped onto a stored client is not a new registration", async () => {
      const port = await releasePort();
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const seeded = origin.seedEntry();
      // The client a previous login stored before the SDK knew the issuer: nothing about it changed
      // except that the authorization server has now named itself.
      await writeMcpOAuthEntry(SERVER_ID, {
        ...seeded,
        redirectUri,
        clientInformation: { client_id: "client-stored", redirect_uris: [redirectUri] },
      });

      await login({ server: { oauth: { grant: "authorization_code", callbackPort: port } } });

      expect({ signedIn: stdout.includes(`Signed in to ${SERVER_ID}.`), registrations: origin.registrations }).toEqual({
        signedIn: true,
        registrations: [],
      });
      // The entry records the issuer this login resolved, without re-registering the client it reused.
      const stored = await readMcpOAuthEntry(SERVER_ID, origin.mcpUrl);
      expect({ storedClient: stored?.clientInformation?.client_id, issuer: stored?.issuer }).toEqual({
        storedClient: "client-stored",
        issuer: origin.issuer,
      });
    });
  });

  describe("a pre-registered client", () => {
    beforeEach(async () => {
      origin = await startOrigin({ preRegistered: { clientId: "pre-1" }, dynamicRegistration: false });
    });

    test("AC-21: dynamic registration is never attempted, and the sign-in still completes", async () => {
      await login({ server: { oauth: { grant: "authorization_code", clientId: "pre-1" } } });

      expect({ signedIn: stdout.includes(`Signed in to ${SERVER_ID}.`), registrations: origin.registrations }).toEqual({
        signedIn: true,
        registrations: [],
      });
    });

    test("AC-22: the authorization request presents the configured client_id", async () => {
      await login({ server: { oauth: { grant: "authorization_code", clientId: "pre-1" } } });

      expect(authorizationRequest().searchParams.get("client_id")).toBe("pre-1");
    });
  });

  describe("a fixed callback port", () => {
    test("AC-23: the authorization request's redirect_uri is the loopback callback on that port", async () => {
      const port = await releasePort();

      await login({ server: { oauth: { grant: "authorization_code", callbackPort: port } } });

      expect(authorizationRequest().searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/callback`);
    });
  });
});
