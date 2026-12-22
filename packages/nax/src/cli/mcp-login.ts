/**
 * `nax mcp login <id>` — sign in to a url MCP server in the browser (US-010).
 *
 * The sign-in is the SDK's `authorization_code` flow with a loopback callback:
 *
 * 1. Listen on `127.0.0.1` at the server's `oauth.callbackPort`, else an ephemeral port. The
 *    redirect URI is `http://127.0.0.1:<port>/callback`, so a port another process holds fails the
 *    login before anything is registered.
 * 2. Print that URI: it is what a pre-registered client must allow.
 * 3. `auth(provider, { serverUrl, scope })` with a `login`-mode provider (`./oauth-provider`), which
 *    registers the client if the store has none for this redirect URI and builds the PKCE
 *    authorization URL. Its `onRedirect` prints the URL and hands it to the browser.
 * 4. The listener accepts one request to `/callback` carrying this sign-in's `state`. A callback with
 *    any other `state` is answered 400 and ignored (with a notice on stderr), so a stray or composed
 *    request cannot end the sign-in; the login keeps waiting until its deadline. An `error`
 *    parameter on the matching callback fails the login; otherwise it answers a short page and
 *    `auth(provider, { serverUrl, authorizationCode, iss })` redeems the code.
 * 5. Only then are the tokens, the client, the issuer and the redirect URI written to the
 *    `credentials-mcp.json` store (`./oauth-store`) — in one write, so a failed sign-in leaves the
 *    previous session untouched.
 *
 * The listener is closed and the timer cleared on every exit path: success, failure, timeout, abort.
 * One deadline and the caller's signal bound the WHOLE sign-in, discovery and code exchange
 * included, and every request carries that signal ({@link signInScope}); an abandoned sign-in writes
 * nothing. Nothing this command prints carries a code, a PKCE verifier, a token or a client secret —
 * the point of the store is that they go there and nowhere else. A reason is built to be printed: an
 * authorization server's own error text is free-form (RFC 6749 §5.2), so it can arrive echoing the
 * code back or carrying terminal control characters, and both are removed before it reaches the
 * screen ({@link printableReason}) — while the requests themselves go through `safeOAuthFetch`
 * (`@/mcp`), which is what keeps that text out of the SDK's own diagnostics.
 *
 * A login registers a client only when it has to. The store's client is reused when it was
 * registered against this very redirect URI, and an explicitly configured public `clientId` wins
 * outright — `{@link createStoreOAuthProvider}` decides that, and this module only stores what the
 * sign-in ended up with, so a reused client keeps its registration and the entry's `redirectUri`
 * always describes the URI it was signed in on.
 *
 * nax never opens a browser or listens on a port from a connection (`./oauth-hook`), the pool, chat
 * or `nax run`: signing in is this command's job, and a connection that needs a person says so.
 *
 * Four ids never reach the browser (US-012), and each answer says what the person can do instead:
 * an id no server answers to, a command server (a stdio process carries no HTTP request to put a
 * token on), a server whose `headers` already hold `Authorization` (the operator has named the
 * credential), and a `client_credentials` server, which a machine signs in to — that one is not a
 * refusal but a no-op, so it answers on stdout and exits 0.
 *
 * `nax mcp logout` (`{@link runMcpLogoutCommand}`) is the other half: it deletes this machine's
 * stored entry and nothing else. Revoking the grant at the authorization server (RFC 7009) is out
 * of scope, and logout needs neither repository trust nor the server's config — the session is
 * global and deleting it is local.
 */

import { auth } from "@modelcontextprotocol/client";
import { errorMessage, openUrl as openUrlInBrowser } from "@nathapp/nax-agent/internal";
import { loadConfig, type McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import {
  carriesAuthorization,
  createStoreOAuthProvider,
  deleteMcpOAuthEntry,
  MCP_OAUTH_STORE_UNREADABLE,
  type McpOAuthEntry,
  safeOAuthFetch,
  writeMcpOAuthEntry,
} from "@/mcp";
import { loadResourceCatalog, resolveCatalogMcpConfig } from "@/resources";

/** The loopback host the browser is sent back to. Never `0.0.0.0`: the callback is for this machine. */
const LOOPBACK_HOST = "127.0.0.1";

/** The one path the loopback listener serves. */
const CALLBACK_PATH = "/callback";

/** What a login prints before the browser is asked for anything. */
const REDIRECT_PREFIX = "Redirect URI: ";

/** How long a person has to finish signing in before the command gives up. */
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;

/** Why a callback without this sign-in's `state` is ignored; it never ends the sign-in. */
const FOREIGN_CALLBACK = "the callback's state does not match this sign-in";

/** What a reason prints in place of a value that must never reach the terminal. */
const REDACTED = "[redacted]";

/** C0 and C1 control characters: a reason is one line of text, not a byte stream for the terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control bytes are exactly what is stripped here.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Injectable seams: tests stub the config and catalog, replace `openUrl` with a "browser" that
 * follows the redirect, point `env` at an empty Claude config dir and shorten `timeoutMs`.
 */
export const _mcpLoginDeps: {
  loadConfig: typeof loadConfig;
  loadResourceCatalog: typeof loadResourceCatalog;
  openUrl: (url: string) => void | Promise<void>;
  timeoutMs: number;
  env: Readonly<Record<string, string | undefined>>;
} = {
  loadConfig,
  loadResourceCatalog,
  openUrl: openUrlInBrowser,
  timeoutMs: DEFAULT_LOGIN_TIMEOUT_MS,
  env: process.env as Readonly<Record<string, string | undefined>>,
};

/**
 * `nax mcp login <id>`: sign in to a url server in the browser and store the session.
 *
 * Reports through stdout/stderr and `process.exitCode`, because it is a CLI command: a sign-in a
 * person has to see the reason for is not an exception the shell should print a stack for.
 */
export async function runMcpLoginCommand(
  workdir: string,
  serverId: string,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  try {
    const target = await resolveLoginTarget(workdir, serverId);
    if (target.kind !== "sign-in") {
      // A refusal is answered, not attempted: exit 1 on stderr for the three that refuse, exit 0 on
      // stdout for the one that has nothing to do.
      process.exitCode = target.kind === "refused" ? 1 : 0;
      if (target.kind === "refused") console.error(target.message);
      else console.log(target.message);
      return;
    }
    await signInToServer(target, serverId, opts?.signal);
    process.exitCode = 0;
    console.log(`Signed in to ${serverId}.`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`Sign-in to ${serverId} failed: ${errorMessage(error)}`);
  }
}

/**
 * `nax mcp logout <id>`: forget this machine's stored sign-in for a server.
 *
 * Deletes the local entry only — the authorization server keeps its grant, because revoking it
 * (RFC 7009) is out of scope. Nothing here needs repository trust or the server's config: the
 * session is global and deleting it is local, so this runs from any directory.
 *
 * A store this build cannot read safely is answered, not thrown: the refusal's own message names
 * the file to remove, which is all the person can act on — and a stack would bury it.
 */
export async function runMcpLogoutCommand(serverId: string): Promise<void> {
  try {
    const removed = await deleteMcpOAuthEntry(serverId);
    process.exitCode = 0;
    console.log(removed ? `Signed out of ${serverId}.` : `No stored sign-in for ${serverId}.`);
  } catch (error) {
    if (!isUnreadableStore(error)) throw error;
    process.exitCode = 1;
    console.error(errorMessage(error));
  }
}

/** Whether a logout refusal is the store's own: only that one is reported instead of thrown. */
function isUnreadableStore(error: unknown): boolean {
  return error instanceof NaxError && error.code === MCP_OAUTH_STORE_UNREADABLE;
}

/** What `nax mcp login <id>` may do with a resolved id: sign in, refuse it, or have nothing to do. */
type LoginTarget =
  | { readonly kind: "sign-in"; readonly server: McpServerConfig; readonly url: string }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "unnecessary"; readonly message: string };

/**
 * Resolve `<id>` to what the command may do with it. Configured servers plus every catalog server,
 * resolved exactly as `nax mcp lock` resolves them — the url the sign-in is for comes from
 * repository config, which is why `bin/nax.ts` gates the working directory first.
 *
 * The three refusals and the no-op are answered here rather than as thrown errors: each has its own
 * sentence for the person reading it, and the failure line would bury it behind a prefix.
 */
async function resolveLoginTarget(workdir: string, serverId: string): Promise<LoginTarget> {
  const deps = _mcpLoginDeps;
  const config = await deps.loadConfig(workdir);
  const mcp = await resolveCatalogMcpConfig({
    config,
    repoRoot: workdir,
    env: deps.env,
    load: deps.loadResourceCatalog,
  });
  const servers = mcp?.servers ?? {};
  const server = Object.hasOwn(servers, serverId) ? servers[serverId] : undefined;
  if (server === undefined) return { kind: "refused", message: `No MCP server "${serverId}" is configured.` };
  if (server.url === undefined) {
    return {
      kind: "refused",
      message: `MCP server "${serverId}" is a command server; sign-in applies to url servers.`,
    };
  }
  // Checked before the grant: a server that sends its own `Authorization` header never signs in,
  // whichever grant its `oauth` block names, and that is the setting to change first.
  if (carriesAuthorization(server.headers)) {
    return {
      kind: "refused",
      message: `MCP server "${serverId}" sends its own Authorization header; remove it to use OAuth.`,
    };
  }
  if (server.oauth?.grant === "client_credentials") {
    return {
      kind: "unnecessary",
      message: `MCP server "${serverId}" uses client_credentials; no sign-in is needed.`,
    };
  }
  return { kind: "sign-in", server, url: server.url };
}

/** Everything one sign-in owns: its loopback listener, its deadline, and the `state` its callback must carry. */
interface SignIn {
  readonly listener: LoopbackListener;
  readonly scope: SignInScope;
  /** The provider's `state`: written once the provider exists, read when the callback arrives. */
  readonly expectedState: { current: string };
}

/**
 * Run the browser flow for an already-resolved url server, and write what it obtained.
 *
 * The deadline and the caller's cancellation cover the WHOLE sign-in — discovery, registration, the
 * browser wait, the code exchange and the store write — not only the callback wait. An
 * authorization server that never answers its discovery, or never answers the token request, would
 * otherwise hang a person's terminal exactly as a closed tab does. Both ends are one
 * `AbortSignal` ({@link signInScope}): every OAuth request carries it, and it is checked again
 * before anything is written.
 */
async function signInToServer(
  target: { readonly server: McpServerConfig; readonly url: string },
  serverId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const signIn = openSignIn(serverId, target, signal);
  try {
    await withinScope(signIn.scope, () => runSignIn(signIn, serverId, target));
  } finally {
    // On every exit path — success, failure, timeout, cancellation, a bail-out of the race — the
    // port stops listening and the deadline stops running.
    signIn.scope.settle();
    signIn.listener.close();
  }
}

/**
 * The listener and the deadline, bound before anything is sent: the redirect URI a client is
 * registered against exists only once the port is known. A port another process holds fails here,
 * and the deadline is cleared rather than left armed behind that failure.
 */
function openSignIn(
  serverId: string,
  target: { readonly server: McpServerConfig },
  signal: AbortSignal | undefined,
): SignIn {
  const scope = signInScope(serverId, {
    timeoutMs: _mcpLoginDeps.timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  });
  // `state` arrives with the provider, which needs the redirect URI — and nothing can reach the
  // listener before the flow below is running, so the accessor is read at callback time.
  const expectedState = { current: "" };
  try {
    const listener = listenForCallback(serverId, target.server, () => expectedState.current);
    return { listener, scope, expectedState };
  } catch (error) {
    scope.settle();
    throw error;
  }
}

/** The browser flow itself, run inside the sign-in's scope. */
async function runSignIn(
  signIn: SignIn,
  serverId: string,
  target: { readonly server: McpServerConfig; readonly url: string },
): Promise<void> {
  const { server, url } = target;
  const provider = createStoreOAuthProvider({
    mode: "login",
    serverId,
    server,
    redirectUri: signIn.listener.redirectUri,
    onRedirect: (authorizationUrl) => openInBrowser(serverId, authorizationUrl),
  });
  // `redirectUrl` and `clientMetadata` are synchronous getters the SDK reads before its first
  // await: without this they would advertise the placeholder and not this login's redirect URI.
  await provider.ready();
  signIn.expectedState.current = provider.state();
  console.log(`${REDIRECT_PREFIX}${signIn.listener.redirectUri}`);
  // Every OAuth request of this sign-in: the sign-in's own signal, so an abandoned flow stops
  // talking to the server, and the boundary that keeps an authorization server's free-form error
  // text out of the SDK's diagnostics and out of the failure line below.
  const fetchFn = safeOAuthFetch(globalThis.fetch, { signal: signIn.scope.signal });
  const scope = server.oauth?.scope;
  await auth(provider, { serverUrl: url, fetchFn, ...(scope === undefined ? {} : { scope }) });
  const callback = await signIn.listener.outcome;
  if ("failed" in callback) {
    throw new NaxError(`mcp server ${serverId}: ${callback.failed}`, "MCP_LOGIN_CALLBACK_FAILED", {
      stage: "mcp",
      serverId,
    });
  }
  await redeemCode(provider, serverId, url, callback, fetchFn);
  // Nothing is committed once this sign-in has been ended: a deadline that fired while the exchange
  // was in flight must not leave a session behind. The store write checks the same thing again at the
  // last moment before it replaces the file, because its own read and directory creation wait too.
  signIn.scope.throwIfSettled();
  await commitSignIn(signIn, provider, { serverId, url });
}

/**
 * Redeem the code the callback carried. A refusal is this sign-in's failure, so the reason names
 * the server and the cause rather than surfacing the SDK's own error. What is left of that cause is
 * the protocol's code: the requests went through `safeOAuthFetch`, so the server's free-form
 * description never arrives — and the code and PKCE verifier are taken out of the text anyway,
 * because a reason is printed and those two are secrets by definition.
 */
async function redeemCode(
  provider: ReturnType<typeof createStoreOAuthProvider>,
  serverId: string,
  url: string,
  callback: CallbackGrant,
  fetchFn: typeof fetch,
): Promise<void> {
  try {
    await auth(provider, { serverUrl: url, authorizationCode: callback.code, iss: callback.iss, fetchFn });
  } catch (error) {
    const reason = printableReason(`the authorization server would not exchange the code: ${errorMessage(error)}`, [
      callback.code,
      loginVerifier(provider),
    ]);
    throw signInFailure(serverId, reason);
  }
}

/** The PKCE verifier this sign-in saved, when the SDK reached that step: a value no reason may carry. */
function loginVerifier(provider: ReturnType<typeof createStoreOAuthProvider>): string | undefined {
  try {
    return provider.codeVerifier();
  } catch {
    // No verifier was saved for this flow, so there is nothing to take out of the reason.
    return undefined;
  }
}

/**
 * A reason safe to print. Text from outside this module — an authorization server's own error
 * description, or the `error` a callback was redirected with — is untrusted: it can quote the code
 * back, and it can carry control characters that would repaint the terminal it lands on. Both are
 * removed here, and `secrets` are what this sign-in must never echo anywhere.
 */
function printableReason(text: string, secrets: readonly (string | undefined)[] = []): string {
  const stripped = text.replace(CONTROL_CHARS, "");
  return secrets.reduce<string>(
    (carried, secret) => (secret === undefined || secret === "" ? carried : carried.split(secret).join(REDACTED)),
    stripped,
  );
}

/**
 * Print the authorization URL and hand it to the browser. The URL goes on screen first, so a machine
 * with no browser costs a copy-paste rather than the sign-in.
 */
async function openInBrowser(serverId: string, authorizationUrl: URL): Promise<void> {
  console.log(`Open this URL to sign in to ${serverId}:`);
  console.log(authorizationUrl.toString());
  try {
    await _mcpLoginDeps.openUrl(authorizationUrl.toString());
  } catch {
    // Deliberately ignored: a refusing opener is not a failed sign-in, the URL is already printed.
  }
}

/**
 * Write what this sign-in obtained to the store — the tokens, the client the authorization server
 * registered, the issuer and the redirect URI — in ONE write, and only once the exchange succeeded.
 * A sign-in that fails before this point leaves the previous session exactly as it was.
 *
 * The write is the sign-in's last step and stays part of it: {@link writeMcpOAuthEntry} carries
 * `signIn.scope.signal`, so a cancellation that arrives while this write waits on the filesystem
 * refuses it instead of storing a session the person was already told was abandoned.
 */
async function commitSignIn(
  signIn: SignIn,
  provider: ReturnType<typeof createStoreOAuthProvider>,
  target: { readonly serverId: string; readonly url: string },
): Promise<void> {
  const { serverId, url } = target;
  const tokens = await provider.tokens();
  if (tokens === undefined) {
    throw new NaxError(`mcp server ${serverId}: the authorization server issued no tokens`, "MCP_LOGIN_NO_TOKENS", {
      stage: "mcp",
      serverId,
    });
  }
  const clientInformation = await provider.clientInformation();
  const issuer = await signInIssuer(provider);
  const entry: McpOAuthEntry = {
    url,
    redirectUri: signIn.listener.redirectUri,
    savedAt: new Date().toISOString(),
    tokens: { ...tokens },
    ...(clientInformation === undefined ? {} : { clientInformation: { ...clientInformation } }),
    ...(issuer === undefined ? {} : { issuer }),
  };
  await writeMcpOAuthEntry(serverId, entry, { signal: signIn.scope.signal });
}

/** The authorization server this sign-in resolved, as the store records it. */
async function signInIssuer(provider: ReturnType<typeof createStoreOAuthProvider>): Promise<string | undefined> {
  const discovery = await provider.discoveryState();
  return discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
}

/** The code an accepted callback carried, and the issuer the authorization server named for it. */
interface CallbackGrant {
  readonly code: string;
  readonly iss: string | undefined;
}

/** What the one accepted callback said: the code to redeem, or why this sign-in cannot finish. */
type CallbackOutcome = CallbackGrant | { readonly failed: string };

/** A loopback listener waiting for the browser to come back. */
interface LoopbackListener {
  /** `http://127.0.0.1:<port>/callback`. */
  readonly redirectUri: string;
  /** The one accepted callback, or the reason the sign-in cannot continue. */
  readonly outcome: Promise<CallbackOutcome>;
  /** Stop listening, letting the page already being answered finish. Safe to call twice. */
  close(): void;
}

/**
 * Listen on `127.0.0.1` for the browser's redirect: the configured `oauth.callbackPort`, else an
 * ephemeral port. A port another process holds makes `Bun.serve` refuse the bind, which is what
 * fails that login.
 */
function listenForCallback(serverId: string, server: McpServerConfig, expectedState: () => string): LoopbackListener {
  const { promise: outcome, resolve: settle } = Promise.withResolvers<CallbackOutcome>();
  let answered = false;
  const listener = bindCallbackPort(serverId, server, (request) => {
    const url = new URL(request.url);
    // One request is this sign-in's. Anything else — a second callback, another path — is refused.
    if (url.pathname !== CALLBACK_PATH || answered) return new Response("not found", { status: 404 });
    // A callback without this sign-in's `state` is not this sign-in's: another flow's redirect, or a
    // request any local page can compose. It is refused and ignored rather than allowed to end the
    // sign-in, so a stray request to the loopback port cannot cancel a person's login. Until the
    // provider has issued a state (`""`), no callback can be this sign-in's.
    const expected = expectedState();
    if (expected === "" || url.searchParams.get("state") !== expected) {
      console.error(`mcp server ${serverId}: ignored a callback whose state does not match this sign-in`);
      return callbackPage({ failed: FOREIGN_CALLBACK });
    }
    answered = true;
    const result = readCallback(url.searchParams);
    settle(result);
    return callbackPage(result);
  });
  return {
    redirectUri: `http://${LOOPBACK_HOST}:${listener.port}${CALLBACK_PATH}`,
    outcome,
    close: () => {
      void listener.stop(false);
    },
  };
}

/**
 * Bind the one port the browser is sent back to. A taken port is reported as this server's own
 * callback port rather than as the bind error underneath, so the person reading the line knows
 * which server to reconfigure instead of which syscall failed.
 */
function bindCallbackPort(
  serverId: string,
  server: McpServerConfig,
  handle: (request: Request) => Response,
): ReturnType<typeof Bun.serve> {
  const requested = server.oauth?.callbackPort;
  try {
    return Bun.serve({ hostname: LOOPBACK_HOST, port: requested ?? 0, fetch: handle });
  } catch (cause) {
    const where = requested === undefined ? "a loopback callback port" : `the callback port ${requested}`;
    throw new NaxError(`mcp server ${serverId}: ${where} is already in use`, "MCP_LOGIN_PORT_IN_USE", {
      stage: "mcp",
      serverId,
      callbackPort: requested,
      cause,
    });
  }
}

/**
 * Read one callback's query: the code to redeem, or the reason it cannot be used. Its `state` has
 * already been matched by the listener; only a matching callback reaches here.
 */
function readCallback(params: URLSearchParams): CallbackOutcome {
  const error = params.get("error");
  // The `error` parameter arrives in a URL anyone can compose, so it is printed as plain text.
  if (error !== null) return { failed: `the authorization server answered ${printableReason(error)}` };
  const code = params.get("code");
  if (code === null || code === "") return { failed: "the callback carried no authorization code" };
  return { code, iss: params.get("iss") ?? undefined };
}

/** A short page for the tab the browser left open; nothing about the sign-in goes into it. */
function callbackPage(outcome: CallbackOutcome): Response {
  const signedIn = "code" in outcome;
  const text = signedIn ? "Signed in. You can close this tab." : "The sign-in did not finish. You can close this tab.";
  return new Response(`<!doctype html><html><body><p>${text}</p></body></html>`, {
    status: signedIn ? 200 : 400,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/**
 * What bounds a whole sign-in: one deadline and the caller's cancellation, from the first request to
 * the last write.
 */
interface SignInScope {
  /** Carried by every request the sign-in makes: an ended sign-in stops talking to the server. */
  readonly signal: AbortSignal;
  /** Throws the failure that ended this sign-in, if it ended: what a commit checks before writing. */
  throwIfSettled(): void;
  /** Clear the deadline and detach the caller's listener. Safe twice; called on every exit path. */
  settle(): void;
}

/** What one sign-in is bounded by: the command's timeout, and the caller's signal when there is one. */
interface SignInLimits {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * The deadline and the caller's cancellation as one abortable scope, settled by whichever comes
 * first. Both become an `AbortSignal` so a request already in flight stops, and the same reason is
 * the failure the person reads.
 *
 * The timer is a `setTimeout` rather than `Bun.sleep` because it has to be cleared the moment the
 * sign-in settles — on every exit path, so a finished sign-in never leaves a handle behind — and the
 * caller's listener is detached for the same reason.
 */
function signInScope(serverId: string, limits: SignInLimits): SignInScope {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(signInFailure(serverId, `sign-in timed out after ${limits.timeoutMs}ms`)),
    limits.timeoutMs,
  );
  const cancel = (): void => controller.abort(signInFailure(serverId, "the sign-in was cancelled"));
  if (limits.signal?.aborted === true) cancel();
  else limits.signal?.addEventListener("abort", cancel, { once: true });
  return {
    signal: controller.signal,
    throwIfSettled: () => controller.signal.throwIfAborted(),
    settle: () => {
      clearTimeout(timer);
      limits.signal?.removeEventListener("abort", cancel);
    },
  };
}

/** One sign-in's outcome: what the work returned, the error it threw, or the scope ending it. */
type Scoped<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "ended" };

/**
 * Run `work` inside `scope`, and answer with whichever settles first: the work, or the scope's
 * deadline or cancellation. The work's own failure is captured rather than left to surface on its
 * own, because a step the deadline abandoned keeps running and its rejection belongs to nobody.
 */
async function withinScope<T>(scope: SignInScope, work: () => Promise<T>): Promise<T> {
  const settled = work().then(
    (value): Scoped<T> => ({ kind: "value", value }),
    (error: unknown): Scoped<T> => ({ kind: "error", error }),
  );
  const ended = new Promise<Scoped<T>>((resolve) => {
    const stop = (): void => resolve({ kind: "ended" });
    if (scope.signal.aborted) stop();
    else scope.signal.addEventListener("abort", stop, { once: true });
  });
  const outcome = await Promise.race([settled, ended]);
  // An ended sign-in reports why it ended — the deadline's reason or the caller's cancellation.
  if (outcome.kind === "ended") throw scope.signal.reason;
  if (outcome.kind === "error") throw outcome.error;
  return outcome.value;
}

/** A sign-in that cannot continue, worded so the CLI's failure line says which server and why. */
function signInFailure(serverId: string, reason: string): NaxError {
  return new NaxError(`mcp server ${serverId}: ${reason}`, "MCP_LOGIN_FAILED", { stage: "mcp", serverId });
}
