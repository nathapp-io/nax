/**
 * A fake OAuth authorization server and a protected MCP server on one `Bun.serve` origin (US-008).
 *
 * The MCP OAuth stories need the real HTTP shapes a sign-in meets: an RFC 9728 protected-resource
 * document, RFC 8414 authorization-server metadata, dynamic client registration, an auto-approving
 * `/authorize`, a `/token` endpoint that rotates refresh tokens, and an MCP endpoint that answers a
 * missing or expired bearer with a `WWW-Authenticate` challenge. Everything rides one origin so a
 * server that is its own authorization server can be modelled, and every request is recorded for
 * assertions about what was (and was not) sent.
 *
 * The fixture logs nothing: the requests it records carry bearer tokens and a client secret.
 *
 * A test "browser" is an `openUrl` stub that fetches the authorization URL with `redirect: "manual"`
 * and then requests the `Location` it got (the loopback callback).
 */

import { createHash, randomUUID } from "node:crypto";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import type { McpOAuthEntry } from "#src/mcp/oauth-types";

/** One HTTP request the fake origin received. */
export interface FakeOAuthRequest {
  readonly method: string;
  /** The request path INCLUDING the query string. */
  readonly path: string;
  /** Every request header, names lowercased. */
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** One client registration the fake origin answered. */
export interface FakeOAuthRegistration {
  readonly redirect_uris: string[];
  readonly client_id: string;
}

/** One `/token` request, whichever grant it asked for. */
export interface FakeOAuthTokenRequest {
  readonly grant_type: string;
  readonly code_verifier?: string;
  readonly refresh_token?: string;
  readonly client_id?: string;
  readonly client_secret?: string;
}

export interface FakeOAuthServerOptions {
  /** Token answers omit expires_in. */
  omitExpiresIn?: boolean;
  /** The code grant answers 200 with token_type but no access_token. */
  tokenAnswerWithoutAccessToken?: boolean;
  /** Registration refuses with an error description containing a test secret. */
  rejectRegistration?: boolean;
  /** Default true: `POST /register` answers a `client_id`. */
  dynamicRegistration?: boolean;
  /** A client registered up front, so a server can be configured with `oauth.clientId`. */
  preRegistered?: { clientId: string; clientSecret?: string };
  /** The `refresh_token` grant answers 400 `invalid_grant`. */
  rejectRefresh?: boolean;
  /** `GET /authorize` redirects with `error=<value>` instead of a code. */
  authorizeError?: string;
  /** Default true; false: every `/.well-known/` path answers 404 and the 401 carries no OAuth challenge. */
  advertiseOAuth?: boolean;
  /** Default true; false: only the protected-resource paths answer 404. */
  protectedResourceMetadata?: boolean;
  /** The `authorization_code` grant answers 400 `invalid_grant`. */
  rejectCodeExchange?: boolean;
  /** `/mcp` answers 403 `insufficient_scope` with this `scope` instead of serving. */
  insufficientScope?: string;
  /**
   * Every `/token` refusal quotes what the request presented in its free-form `error_description`:
   * the shape a careless authorization server has, and the text a secret-safe boundary must survive.
   */
  echoTokenError?: boolean;
  /**
   * The HTTP status every `/token` refusal is answered with, instead of 400. `200` is the server that
   * puts an OAuth error document in a *successful* answer — which the SDK reads as a refusal all the
   * same, so the description must not survive that road either.
   */
  tokenErrorStatus?: number;
  /** Every `/.well-known/` answer is withheld until the origin closes: a stalled discovery. */
  stallDiscovery?: boolean;
  /** `POST /token` is withheld until the origin closes: a stalled exchange. */
  stallToken?: boolean;
}

export interface FakeOAuthServer {
  /** `http://127.0.0.1:<port>/mcp`. */
  readonly mcpUrl: string;
  /** `http://127.0.0.1:<port>`. */
  readonly issuer: string;
  /** Every request, in arrival order. */
  readonly requests: readonly FakeOAuthRequest[];
  readonly registrations: readonly FakeOAuthRegistration[];
  readonly tokenRequests: readonly FakeOAuthTokenRequest[];
  /**
   * Every `error_description` this origin sent a `/token` request, in order — what a careless
   * authorization server quotes back, kept so a test can prove its leak case is not vacuous.
   */
  readonly tokenErrors: readonly string[];
  /**
   * The HTTP status each of those refusals was answered with, in the same order — `200` proves a
   * refusal really did arrive dressed as a successful answer.
   */
  readonly tokenRefusalStatuses: readonly number[];
  /**
   * A complete store entry for `mcpUrl`: a registered client whose `clientInformation` carries
   * `issuer`, the entry's `issuer`, and a valid token pair with `token_type` `"Bearer"`.
   */
  seedEntry(): McpOAuthEntry;
  /** Every access token issued so far is rejected from now on. */
  expireAccessTokens(): void;
  /** Every access token issued, in issuance order (a fresh snapshot). */
  issuedAccessTokens(): string[];
  close(): Promise<void>;
}

/** The one tool the protected MCP server lists. */
export const FAKE_OAUTH_TOOL = "echo";

/** The path the protected-resource document and the 401 challenge name. */
const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/** A client this origin knows: pre-registered, or registered by a `POST /register`. */
interface RegisteredClient {
  readonly client_id: string;
  readonly redirect_uris: string[];
  readonly client_secret?: string;
}

/** `client_id`/`client_secret` from an HTTP Basic `Authorization` header, when it carries them. */
function basicCredentials(header: string | null): { clientId: string; clientSecret?: string } | undefined {
  if (header === null || !header.toLowerCase().startsWith("basic ")) return undefined;
  const decoded = Buffer.from(header.slice("basic ".length), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator < 0) return undefined;
  return { clientId: decodeURIComponent(decoded.slice(0, separator)), clientSecret: decoded.slice(separator + 1) };
}

/** RFC 7636 S256: the challenge a code verifier must hash to. */
function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** The bearer token a request presented, if any. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header === null || !header.toLowerCase().startsWith("bearer ")) return undefined;
  return header.slice("bearer ".length);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** An RFC 6749 §5.2 error answer. */
function oauthError(error: string): Response {
  return json({ error }, 400);
}

/** The answer for a path this fixture does not serve. */
function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

/** The 403 a session that needs a wider scope is answered with (RFC 6750 §3.1). */
function forbidden(scope: string): Response {
  return new Response(null, {
    status: 403,
    headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}"` },
  });
}

/** The `redirect_uris` a registration body asked for, in its own order; [] for anything else. */
function requestedRedirectUris(parsed: unknown): string[] {
  if (typeof parsed !== "object" || parsed === null || !("redirect_uris" in parsed)) return [];
  const value = parsed.redirect_uris;
  return Array.isArray(value) ? value.filter((uri): uri is string => typeof uri === "string") : [];
}

export async function fakeOAuthServer(opts: FakeOAuthServerOptions = {}): Promise<FakeOAuthServer> {
  const requests: FakeOAuthRequest[] = [];
  const registrations: FakeOAuthRegistration[] = [];
  const tokenRequests: FakeOAuthTokenRequest[] = [];
  /** Every free-form `error_description` a `/token` answer carried, in order. */
  const tokenErrors: string[] = [];
  /** The status each of those refusals was answered with, in the same order. */
  const tokenRefusalStatuses: number[] = [];
  /** Requests this origin withholds until `close()`: what a stalled authorization server looks like. */
  const stalled = new Set<(response: Response) => void>();
  const clients = new Map<string, RegisteredClient>();
  /** Every access token this origin issued, and the ones it no longer accepts. */
  const issued = new Set<string>();
  const rejected = new Set<string>();
  /** Live refresh tokens, by the client they were issued to. */
  const refreshTokens = new Map<string, string>();
  /** Pending authorization codes, by code. */
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>();
  const transports = new Map<string, WebStandardStreamableHTTPServerTransport>();

  if (opts.preRegistered !== undefined) {
    clients.set(opts.preRegistered.clientId, {
      client_id: opts.preRegistered.clientId,
      redirect_uris: [],
      ...(opts.preRegistered.clientSecret === undefined ? {} : { client_secret: opts.preRegistered.clientSecret }),
    });
  }

  const issueTokens = (clientId: string, withRefreshToken: boolean): Record<string, unknown> => {
    const access = `at-${randomUUID()}`;
    issued.add(access);
    const issuedTokens: Record<string, unknown> = {
      access_token: access,
      token_type: "Bearer",
      ...(opts.omitExpiresIn === true ? {} : { expires_in: 3600 }),
    };
    if (!withRefreshToken) return issuedTokens;
    const refresh = `rt-${randomUUID()}`;
    refreshTokens.set(refresh, clientId);
    return { ...issuedTokens, refresh_token: refresh };
  };

  /**
   * An RFC 6749 §5.2 refusal. With `echoTokenError` it carries a free-form `error_description`
   * quoting the request — including whatever credential the request presented — and records it, so a
   * test can prove both the echo happened and that nothing nax reports repeats it. `tokenErrorStatus`
   * moves the answer onto another status: `200` is a server whose refusal looks like a success.
   */
  const refuseToken = (error: string, quoted?: string): Response => {
    const status = opts.tokenErrorStatus ?? 400;
    if (opts.echoTokenError !== true) return json({ error }, status);
    const description = quoted === undefined ? `the request's credentials are not valid` : `the ${quoted} is not valid`;
    tokenErrors.push(description);
    tokenRefusalStatuses.push(status);
    return json({ error, error_description: description }, status);
  };

  const metadata = (origin: string): unknown => ({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    ...(opts.dynamicRegistration === false ? {} : { registration_endpoint: `${origin}/register` }),
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
  });

  const register = async (body: string | undefined): Promise<Response> => {
    if (opts.dynamicRegistration === false) return notFound();
    if (opts.rejectRegistration === true) {
      return json({ error: "invalid_client_metadata", error_description: "rejected secret-reg-1" }, 400);
    }
    const redirectUris = requestedRedirectUris(body === undefined ? undefined : JSON.parse(body));
    const clientId = `client-${randomUUID()}`;
    clients.set(clientId, { client_id: clientId, redirect_uris: redirectUris });
    registrations.push({ redirect_uris: redirectUris, client_id: clientId });
    return json({ client_id: clientId, redirect_uris: redirectUris }, 201);
  };

  /** `/authorize` auto-approves: a code bound to the presented PKCE challenge, or the caller's error. */
  const authorize = (url: URL): Response => {
    const redirectUri = url.searchParams.get("redirect_uri");
    if (redirectUri === null) return json({ error: "invalid_request" }, 400);
    const target = new URL(redirectUri);
    const state = url.searchParams.get("state");
    if (state !== null) target.searchParams.set("state", state);
    if (opts.authorizeError !== undefined) {
      target.searchParams.set("error", opts.authorizeError);
      return new Response(null, { status: 302, headers: { location: target.href } });
    }
    const code = `code-${randomUUID()}`;
    codes.set(code, {
      clientId: url.searchParams.get("client_id") ?? "",
      challenge: url.searchParams.get("code_challenge") ?? "",
      redirectUri,
    });
    target.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: target.href } });
  };

  /** The `refresh_token` grant: the presented token is spent and a rotated pair issued. */
  const refreshGrant = (form: URLSearchParams): Response => {
    if (opts.rejectRefresh === true)
      return refuseToken("invalid_grant", `refresh token ${form.get("refresh_token") ?? ""}`);
    const presented = form.get("refresh_token") ?? "";
    const owner = refreshTokens.get(presented);
    if (owner === undefined) return refuseToken("invalid_grant", `refresh token ${presented}`);
    refreshTokens.delete(presented);
    return json(issueTokens(owner, true));
  };

  /** The `client_credentials` grant: the configured client's secret must match when it has one. */
  const clientCredentialsGrant = (clientId: string | undefined, secret: string | undefined): Response => {
    const owner = clientId === undefined ? undefined : clients.get(clientId);
    if (owner === undefined) return refuseToken("invalid_client", `client ${clientId ?? ""}`);
    // `secret` is what the request presented — from HTTP Basic (what the SDK's machine provider uses)
    // or the form body (`client_secret_post`), never only the body.
    if (owner.client_secret !== undefined && secret !== owner.client_secret) {
      return refuseToken("invalid_client", `client secret ${secret ?? ""} for client ${clientId ?? ""}`);
    }
    return json(issueTokens(owner.client_id, false));
  };

  /** The `authorization_code` grant: a live code whose PKCE verifier hashes to its challenge. */
  const codeGrant = (form: URLSearchParams): Response => {
    // A server that refuses the code and quotes it back in its (free-form, RFC 6749 §5.2) error
    // description: the reason a login prints must never carry it on from here.
    if (opts.rejectCodeExchange === true) {
      const description = `the authorization code ${form.get("code") ?? ""} is not valid`;
      tokenErrors.push(description);
      tokenRefusalStatuses.push(opts.tokenErrorStatus ?? 400);
      return json({ error: "invalid_grant", error_description: description }, opts.tokenErrorStatus ?? 400);
    }
    const code = form.get("code") ?? "";
    const pending = codes.get(code);
    if (pending === undefined) return refuseToken("invalid_grant", `authorization code ${code}`);
    codes.delete(code);
    const redirectUri = form.get("redirect_uri");
    if (redirectUri !== null && redirectUri !== pending.redirectUri) return oauthError("invalid_grant");
    if (challengeFor(form.get("code_verifier") ?? "") !== pending.challenge) return oauthError("invalid_grant");
    if (opts.tokenAnswerWithoutAccessToken === true) return json({ token_type: "Bearer" });
    return json(issueTokens(pending.clientId, true));
  };

  /** `/token`, by grant: redeeming a code, rotating a refresh token, or machine sign-in. */
  const exchange = (
    form: URLSearchParams,
    clientId: string | undefined,
    clientSecret: string | undefined,
  ): Response => {
    const grant = form.get("grant_type") ?? "";
    if (grant === "refresh_token") return refreshGrant(form);
    if (grant === "client_credentials") return clientCredentialsGrant(clientId, clientSecret);
    if (grant === "authorization_code") return codeGrant(form);
    return oauthError("unsupported_grant_type");
  };

  const token = async (request: Request, body: string | undefined): Promise<Response> => {
    const form = new URLSearchParams(body ?? "");
    const basic = basicCredentials(request.headers.get("authorization"));
    const clientId = form.get("client_id") ?? basic?.clientId ?? undefined;
    const clientSecret = form.get("client_secret") ?? basic?.clientSecret;
    tokenRequests.push({
      grant_type: form.get("grant_type") ?? "",
      ...(form.has("code_verifier") ? { code_verifier: form.get("code_verifier") ?? "" } : {}),
      ...(form.has("refresh_token") ? { refresh_token: form.get("refresh_token") ?? "" } : {}),
      ...(clientId === undefined ? {} : { client_id: clientId }),
      ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
    });
    return exchange(form, clientId, clientSecret);
  };

  /** The MCP endpoint's 401: an OAuth challenge when this origin advertises OAuth, else a bare one. */
  const unauthorized = (origin: string): Response => {
    const challenge =
      opts.advertiseOAuth === false || opts.protectedResourceMetadata === false
        ? "Bearer"
        : `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_PATH}"`;
    return new Response(null, { status: 401, headers: { "www-authenticate": challenge } });
  };

  const mcpTransport = async (): Promise<WebStandardStreamableHTTPServerTransport> => {
    let transport: WebStandardStreamableHTTPServerTransport | undefined;
    transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (transport !== undefined) transports.set(sessionId, transport);
      },
    });
    const server = new Server({ name: "fake-oauth", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({
      tools: [{ name: FAKE_OAUTH_TOOL, description: "echo", inputSchema: { type: "object", properties: {} } }],
    }));
    server.setRequestHandler("tools/call", async (request) => ({
      content: [{ type: "text", text: JSON.stringify(request.params.arguments ?? {}) }],
    }));
    await server.connect(transport);
    return transport;
  };

  const serveMcp = async (request: Request, origin: string): Promise<Response> => {
    if (opts.insufficientScope !== undefined) return forbidden(opts.insufficientScope);
    const token = bearerOf(request);
    if (token === undefined || !issued.has(token) || rejected.has(token)) return unauthorized(origin);
    const sessionId = request.headers.get("mcp-session-id");
    const existing = sessionId === null ? undefined : transports.get(sessionId);
    return (existing ?? (await mcpTransport())).handleRequest(request);
  };

  /** Every `/.well-known/` path: the two this fixture serves, and a 404 for the rest. */
  const wellKnown = (pathname: string, origin: string): Response => {
    if (pathname === PROTECTED_RESOURCE_PATH || pathname === `${PROTECTED_RESOURCE_PATH}/mcp`) {
      return opts.advertiseOAuth === false || opts.protectedResourceMetadata === false
        ? notFound()
        : json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (pathname !== "/.well-known/oauth-authorization-server") return notFound();
    return opts.advertiseOAuth === false ? notFound() : json(metadata(origin));
  };

  /** A request this origin never answers until `close()` releases it: a stalled authorization server. */
  const stall = (): Promise<Response> =>
    new Promise<Response>((resolve) => {
      stalled.add(resolve);
    });

  const route = async (request: Request, url: URL, body: string | undefined): Promise<Response> => {
    if (opts.stallDiscovery === true && url.pathname.startsWith("/.well-known/")) return await stall();
    if (opts.stallToken === true && url.pathname === "/token") return await stall();
    if (url.pathname.startsWith("/.well-known/")) return wellKnown(url.pathname, url.origin);
    if (url.pathname === "/register" && request.method === "POST") return await register(body);
    if (url.pathname === "/authorize") return authorize(url);
    if (url.pathname === "/token" && request.method === "POST") return await token(request, body);
    if (url.pathname === "/mcp") return await serveMcp(request, url.origin);
    return notFound();
  };

  const serve = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.clone().text();
    record(request, url, body);
    return await route(request, url, body);
  };

  /** Keep what was asked for, so a test can assert on the traffic; the body only when there was one. */
  const record = (request: Request, url: URL, body: string | undefined): void => {
    requests.push({
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(request.headers),
      ...(body === undefined || body === "" ? {} : { body }),
    });
  };

  // idleTimeout 0: the SSE streams the transport keeps open outlive Bun's default.
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: serve });
  const issuer = `http://127.0.0.1:${http.port}`;
  const mcpUrl = `${issuer}/mcp`;

  return {
    mcpUrl,
    issuer,
    requests,
    registrations,
    tokenRequests,
    tokenErrors,
    tokenRefusalStatuses,
    seedEntry(): McpOAuthEntry {
      const clientId = opts.preRegistered?.clientId ?? `seeded-${randomUUID()}`;
      const redirectUri = `${issuer}/callback`;
      if (!clients.has(clientId)) clients.set(clientId, { client_id: clientId, redirect_uris: [redirectUri] });
      const tokens = issueTokens(clientId, true);
      return {
        url: mcpUrl,
        issuer,
        // The URI this client was registered against: a `connect`-mode provider advertises it as its
        // own, so the stored client is one the SDK will reuse rather than register again.
        redirectUri,
        clientInformation: { client_id: clientId, redirect_uris: [redirectUri], issuer },
        tokens: { ...tokens, issuer },
        savedAt: new Date().toISOString(),
      };
    },
    issuedAccessTokens(): string[] {
      return [...issued];
    },
    expireAccessTokens(): void {
      for (const token of issued) rejected.add(token);
    },
    async close(): Promise<void> {
      // A stalled request is answered as it closes, so nothing is left holding a connection open.
      for (const release of stalled) release(notFound());
      stalled.clear();
      for (const transport of transports.values()) await transport.close().catch(() => undefined);
      await http.stop(true);
    },
  };
}
