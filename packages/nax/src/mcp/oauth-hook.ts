/**
 * nax's MCP auth hook (US-008, US-009): the credential nax supplies to a `url` server's connection.
 *
 * nax's pool wrapper resolves one of these per (server, workdir) open and passes it as the shared
 * layer's `McpAuthHook`. Which credential depends on the server's `oauth.grant`:
 *
 * - `client_credentials` is machine sign-in (US-009): the SDK's `ClientCredentialsProvider`, whose
 *   secret comes from the environment variable the config names, pinned to the configured issuer and
 *   kept in memory for this process. There is no session to store.
 * - otherwise it is the interactive half: `token()` hands the connection the access token a
 *   `nax mcp login` left in the `credentials-mcp.json` store (`./oauth-store`), and `onUnauthorized`
 *   answers a 401 — by refreshing that stored session through the SDK's `auth()` orchestrator with a
 *   `connect`-mode provider (`./oauth-provider`), or, when nothing is stored, by deciding whether
 *   this server signs in with OAuth at all.
 *
 * Two rules shape the interactive half. nax never opens a browser or listens on a port during a
 * connect, so a session that cannot be refreshed without a person becomes an `McpAuthRequiredError`
 * naming `nax mcp login`, and nothing is registered, authorized or exchanged for a token. And every
 * discovery request goes through the connection's own `fetch` — never the SDK's, which carries the
 * server's static headers and would hand an API key to whatever address a `resource_metadata` URL
 * named.
 *
 * Both halves reach the authorization server through `safeOAuthFetch` (`./oauth-guard`): an OAuth
 * error description is the server's free-form text, and a refusal that quotes what it was sent back
 * would otherwise carry the client secret or the refresh token into the SDK's own diagnostics and
 * into the error the pool reports.
 *
 * Which grant a hook was built for is remembered here, beside the hook rather than on it: the
 * agent's `McpAuthHook` carries no nax vocabulary, and nax's connector needs that one fact to word a
 * scope refusal (`mcpScopeDemand`) — a person can sign in again with a wider scope, a machine cannot.
 */

import {
  auth,
  ClientCredentialsProvider,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams,
  type OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/client";
import { type McpAuthHook, McpAuthRequiredError, type McpUnauthorizedContext } from "@nathapp/nax-agent/mcp";
import type { McpServerConfig } from "@/config";
import { NaxError } from "@/errors";
import { safeOAuthFetch } from "./oauth-guard";
import { createStoreOAuthProvider } from "./oauth-provider";
import { readMcpOAuthEntry } from "./oauth-store";

/** The one header that means the server carries its own credential, whatever its capitalisation. */
const AUTHORIZATION = "authorization";

/** What a person has to do when nax cannot sign a server in on its own. */
function needsSignIn(serverId: string): string {
  return `needs sign-in: run nax mcp login ${serverId}`;
}

/** The two grants a parsed `oauth` block can carry. */
type OAuthGrant = NonNullable<McpServerConfig["oauth"]>["grant"];

/**
 * The grant each hook nax built was built for, keyed by the hook object the pool holds. A `WeakMap`
 * rather than a property: the hook is `@nathapp/nax-agent`'s shape, and nax adds nothing to it.
 */
const grants = new WeakMap<McpAuthHook, OAuthGrant>();

/** The hook, with its grant remembered — what `mcpScopeDemand` reads back. */
function remember(hook: McpAuthHook, grant: OAuthGrant): McpAuthHook {
  grants.set(hook, grant);
  return hook;
}

/**
 * What a person can do about a connect a server refused for scope: set the wider scope, and — for a
 * server someone signs in to — sign in again so the token carries it. A machine server has no sign-in,
 * so its message stops at the setting.
 */
export function mcpScopeDemand(
  serverId: string,
  hook: McpAuthHook | undefined,
  requiredScope: string | undefined,
): string {
  const needed = requiredScope === undefined || requiredScope === "" ? "" : ` (${requiredScope})`;
  const setting = `set mcp.servers.${serverId}.oauth.scope`;
  if (hook !== undefined && grants.get(hook) === "client_credentials") return `needs more scope${needed}: ${setting}`;
  return `needs sign-in with more scope${needed}: ${setting} and run nax mcp login ${serverId}`;
}

/** One url server's hook state: an in-flight sign-in is shared by every 401 that meets it. */
interface InteractiveAuth {
  readonly serverId: string;
  readonly server: McpServerConfig;
  readonly url: string;
  /** The sign-in this hook already has in flight, cleared when it settles. */
  pending?: Promise<void>;
}

/**
 * nax's credential for one MCP server, or `undefined` when nax supplies none: a `command` server
 * has no HTTP request to carry a token, and a `url` server whose `headers` already set
 * `Authorization` has said which credential it wants.
 */
export function createNaxMcpAuth(serverId: string, server: McpServerConfig): McpAuthHook | undefined {
  const url = server.url;
  if (url === undefined || carriesAuthorization(server.headers)) return undefined;
  const grant = server.oauth?.grant ?? "authorization_code";
  if (grant === "client_credentials") return remember(machineAuth(serverId, server), grant);
  const state: InteractiveAuth = { serverId, server, url };
  return remember(
    {
      token: () => storedAccessToken(serverId, url),
      onUnauthorized: (ctx) => signIn(state, ctx),
    },
    grant,
  );
}

/**
 * Whether the configured headers already hold an `Authorization` value, in any capitalisation.
 *
 * Exported because `nax mcp login` refuses such a server for the same reason the hook declines to
 * build one: the operator has said which credential this server wants, and OAuth would replace it.
 */
export function carriesAuthorization(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === AUTHORIZATION);
}

/**
 * Machine sign-in (US-009): the SDK's `ClientCredentialsProvider`, which fetches one access token and
 * holds it in memory. Nothing is stored — this server has no session a person would return to — and
 * the secret is read from the environment variable the config names, never from the config.
 */
function machineAuth(serverId: string, server: McpServerConfig): McpAuthHook {
  const provider = machineProvider(serverId, server);
  return {
    // The provider's own in-memory token: `undefined` until the first 401, which reads as no
    // `Authorization` header at all — the request that earns the 401 the token comes from.
    token: async () => provider.tokens()?.access_token,
    // The SDK's orchestrator does the discovery and the grant against the connection's own `fetch`,
    // so a `client_credentials` token request never carries the server's static headers either —
    // and through `safeOAuthFetch`, so a refusal that quotes the client secret back stops here.
    onUnauthorized: async (ctx) => {
      await auth(provider, { serverUrl: ctx.serverUrl, fetchFn: safeOAuthFetch(ctx.fetch) });
    },
  };
}

/**
 * The SDK provider for one machine server, or the failure that says why nax cannot build one.
 *
 * `expectedIssuer` is the pin that keeps the secret from being sent anywhere else: the SDK refuses a
 * credential stamped with one authorization server at another, so a server that advertises a
 * different one never sees this client's secret. An unset or empty variable is a sign-in demand
 * naming the variable, never its value, so the pool spends one attempt and caches nothing.
 */
function machineProvider(serverId: string, server: McpServerConfig): ClientCredentialsProvider {
  const oauth = server.oauth;
  const clientId = oauth?.clientId;
  const secretEnv = oauth?.clientSecretEnv;
  const issuer = oauth?.issuer;
  // The schema refuses a `client_credentials` block without these three, so reaching here means the
  // config never went through it: refuse it rather than build a provider that sends nothing.
  if (clientId === undefined || secretEnv === undefined || issuer === undefined) {
    throw new NaxError(
      `mcp server ${serverId}: oauth.client_credentials needs clientId, clientSecretEnv and issuer`,
      "MCP_OAUTH_INCOMPLETE",
      { stage: "mcp", serverId },
    );
  }
  const secret = process.env[secretEnv] ?? "";
  if (secret === "") {
    throw new McpAuthRequiredError(`mcp server ${serverId}: oauth.clientSecretEnv ${secretEnv} is not set`, {
      stage: "mcp",
      serverId,
    });
  }
  return new ClientCredentialsProvider({
    clientId,
    clientSecret: secret,
    ...(oauth?.scope === undefined ? {} : { scope: oauth.scope }),
    expectedIssuer: issuer,
  });
}

/**
 * The stored access token for this server, read from disk on every call so a refresh written by
 * another nax process is picked up, and `undefined` when nothing is stored — which the connection
 * sends as no `Authorization` header at all.
 */
async function storedAccessToken(serverId: string, url: string): Promise<string | undefined> {
  const entry = await readMcpOAuthEntry(serverId, url);
  const token = entry?.tokens?.access_token;
  return typeof token === "string" && token !== "" ? token : undefined;
}

/**
 * Answer one 401 — once, however many 401s arrive together: two requests on one connection that
 * are refused at the same time share a single sign-in, so a rotating refresh token is spent once
 * per process rather than once per request.
 *
 * The shared sign-in is forgotten when it settles, on success and on failure alike: a refresh that
 * failed transiently has to recover on the next use, and the pool is what decides a sign-in demand
 * must not be cached.
 */
async function signIn(state: InteractiveAuth, ctx: McpUnauthorizedContext): Promise<void> {
  state.pending ??= authorize(state, ctx).finally(() => {
    state.pending = undefined;
  });
  return await state.pending;
}

/** Refresh a stored session, or decide whether this server signs in with OAuth at all. */
async function authorize(state: InteractiveAuth, ctx: McpUnauthorizedContext): Promise<void> {
  const entry = await readMcpOAuthEntry(state.serverId, state.url);
  if (entry?.tokens !== undefined) return await refreshStoredSession(state, ctx);
  if (await advertisesOAuth(ctx)) throw new McpAuthRequiredError(needsSignIn(state.serverId), contextOf(state));
  throw unsupported(state.serverId);
}

/**
 * Spend the stored refresh token through the SDK's `auth()` orchestrator, which saves the rotated
 * pair back to the store. The provider is `connect`-mode, so every interactive step it is asked for
 * is refused: this path can refresh a session but never start one.
 *
 * Any failure — a refresh the authorization server rejected, a client it no longer accepts, a
 * network that is down — ends the same way, as `McpAuthRequiredError`: nothing here can fix it
 * without a person, and a transient one recovers on the next 401 because nothing is cached.
 */
async function refreshStoredSession(state: InteractiveAuth, ctx: McpUnauthorizedContext): Promise<void> {
  const provider = createStoreOAuthProvider({ mode: "connect", serverId: state.serverId, server: state.server });
  // `redirectUrl` and `clientMetadata` are synchronous getters the SDK inspects before its first
  // await: without this the provider reports the placeholder even when the store holds a value.
  await provider.ready();
  try {
    await auth(provider, {
      serverUrl: ctx.serverUrl,
      // The connection's own fetch, so a refresh carries none of the server's static headers, and
      // `safeOAuthFetch` so a refusal's free-form description — which may quote the refresh token it
      // was sent — never reaches the SDK's diagnostics or the error this rethrows.
      fetchFn: safeOAuthFetch(ctx.fetch),
      ...challengeParameters(ctx.response),
    });
  } catch (error) {
    // A sign-in this provider already refused says what the person has to do; re-wrapping it would
    // only bury the cause.
    if (error instanceof McpAuthRequiredError) throw error;
    throw new McpAuthRequiredError(needsSignIn(state.serverId), contextOf(state, error));
  }
}

/** Whether this server signs in with OAuth, asked through the connection's own `fetch` only. */
async function advertisesOAuth(ctx: McpUnauthorizedContext): Promise<boolean> {
  if (namesAuthorizationServer(await protectedResourceMetadata(ctx))) return true;
  return await advertisesAuthorizationServerMetadata(ctx.serverUrl, ctx.fetch);
}

/**
 * This resource's RFC 9728 document: the URL the 401's challenge named when it named one, else the
 * well-known paths. A 404, a 5xx, a refused connection and a body that is not the metadata all mean
 * the same thing here — this resource advertised no protected-resource metadata.
 */
async function protectedResourceMetadata(
  ctx: McpUnauthorizedContext,
): Promise<OAuthProtectedResourceMetadata | undefined> {
  try {
    return await discoverOAuthProtectedResourceMetadata(ctx.serverUrl, challengeParameters(ctx.response), ctx.fetch);
  } catch {
    // Deliberately swallowed: discovery that fails is discovery that found nothing, and the caller's
    // next question (the origin's own metadata) is what decides the outcome.
    return undefined;
  }
}

/** Whether the resource's metadata names an authorization server to sign in at. */
function namesAuthorizationServer(metadata: OAuthProtectedResourceMetadata | undefined): boolean {
  return (metadata?.authorization_servers?.length ?? 0) > 0;
}

/**
 * The authorization-server metadata at the server's own origin: a server that is its own
 * authorization server publishes it there. Existence is the whole answer, so the document itself is
 * not returned; a failure of any kind reads as "not published".
 */
async function advertisesAuthorizationServerMetadata(serverUrl: URL, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const metadata = await discoverAuthorizationServerMetadata(new URL("/", serverUrl).href, { fetchFn });
    return metadata !== undefined;
  } catch {
    // An issuer the document contradicts, a 5xx and a malformed body are all "no metadata here".
    return false;
  }
}

/** The `resource_metadata` URL the 401's challenge named, as the SDK's `auth()` option for it. */
function challengeParameters(response: Response): { resourceMetadataUrl?: URL } {
  const { resourceMetadataUrl } = extractWWWAuthenticateParams(response);
  return resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl };
}

/**
 * "This server answered 401 and has no OAuth to offer." Not a sign-in demand: it is an ordinary
 * connect failure, retried and cached like any other, because the next attempt would be refused the
 * same way.
 */
function unsupported(serverId: string): NaxError {
  return new NaxError(
    `mcp server ${serverId} answered 401 Unauthorized and advertises no OAuth sign-in`,
    "MCP_OAUTH_UNSUPPORTED",
    { stage: "mcp", serverId },
  );
}

/** The context a sign-in demand carries, so a log or a UI can say which server and why. */
function contextOf(state: InteractiveAuth, cause?: unknown): Record<string, unknown> {
  return { stage: "mcp", serverId: state.serverId, ...(cause === undefined ? {} : { cause }) };
}
