# SPEC: OAuth sign-in for HTTP and SSE MCP servers

## Summary

nax reaches an HTTP or SSE MCP server only with static headers, so a server that requires OAuth sign-in (most
hosted MCP servers) cannot be used. This feature adds OAuth on top of the MCP SDK v2's own OAuth support:
`nax mcp login <id>` signs in to a url server in the browser and stores the session in
`~/.nax/credentials-mcp.json`; every surface that connects (chat, `nax run`, `nax mcp lock`, the memory provider)
uses and refreshes that session; a server configured for machine sign-in (`grant: "client_credentials"`) gets a
token with no browser. A server that needs a sign-in nax does not have fails after one attempt with
`needs sign-in: run nax mcp login <id>`, and `nax mcp lock` leaves such a server's lock entry alone instead of
locking it empty. `@nathapp/nax-agent/mcp` gains an SDK-free token hook so an embedding host can hand its own tokens
to a connection. Design: `docs/superpowers/specs/2026-12-07-mcp-oauth-design.md` (approved 2026-12-07).

## Motivation

- The `mcp` server schema documents `headers` as "carried literally (no `${VAR}` expansion, no OAuth)"
  (`packages/nax-agent/src/mcp/config-schema.ts`); `transport.ts` never passes the SDK transports an
  `authProvider`, so a server answering 401 fails to connect.
- An embedding host whose sign-in runs elsewhere (a server-side web flow with its own secret store, and a headless
  worker that only needs a current token) has no way to supply a token per request.
- This is step 3, the last, of the MCP gap series (step 0 SDK v2 #3132, step 1 SSE #3134, step 2 resources and
  prompts #3136-#3138).

## Design

The MCP SDK v2 client (`@modelcontextprotocol/client` 2.4.0, already a dependency of nax-agent and nax) implements
protected-resource and authorization-server discovery, dynamic client registration, PKCE, the code and refresh
exchanges, and client credentials (`ClientCredentialsProvider`). Verified behaviour of its transports with a minimal
`authProvider` `{ token(), onUnauthorized?(ctx) }`:

- `token()` is read before every request (streamable HTTP POST/GET/DELETE, SSE stream GET and POSTs) and sent as
  `Authorization: Bearer <token>`; an `undefined` token sends no `Authorization` header.
- on a 401 the transport awaits `onUnauthorized(ctx)` and retries the request once; a second 401 throws.
- an error thrown from `onUnauthorized` comes out of `client.connect` as the same object.
- the SDK's own `ctx.fetchFn` wraps the transport's `requestInit`, so it carries the server's static headers; nax
  never hands it on.
- a 403 `insufficient_scope` makes streamable HTTP throw `InsufficientScopeError`; SSE has no such branch.
- the SDK refuses a token endpoint that is neither https nor a loopback host, so tests run their fake authorization
  server on `127.0.0.1`.

Approach (chosen in the design): nax-agent passes an SDK-free hook through to the transport; everything else
(providers, token store, sign-in command) lives in nax. nax's own providers reach the connection through the same
hook, so one path serves nax and embedding hosts.

### Config shape

A url server may carry an `oauth` block:

```json
{
  "mcp": {
    "servers": {
      "tracker": {
        "url": "https://mcp.tracker.example/mcp",
        "oauth": { "clientId": "abc", "scope": "read write", "callbackPort": 33418 },
        "stages": ["run"]
      },
      "ci-bot": {
        "url": "https://mcp.ci.example/mcp",
        "oauth": {
          "grant": "client_credentials",
          "clientId": "nax-ci",
          "clientSecretEnv": "CI_MCP_SECRET",
          "issuer": "https://auth.ci.example"
        }
      }
    }
  }
}
```

| key | meaning |
|:--|:--|
| `grant` | `"authorization_code"` (default, filled by the schema) or `"client_credentials"` |
| `clientId` | a pre-registered client id; absent means dynamic registration at `nax mcp login` |
| `clientSecretEnv` | `client_credentials` only: the NAME of an environment variable holding the client secret |
| `issuer` | `client_credentials` only: the authorization server's issuer URL; the secret is sent only to it |
| `scope` | the scope requested at sign-in and for client credentials |
| `callbackPort` | `authorization_code` only: a fixed loopback port (integer 1-65535) for the sign-in redirect |

Schema rules (`McpServerSchema`, still `.strict()`; the `oauth` object is `.strict()` too):

- `oauth` on a `command` server: refused, message `oauth applies only to a url server`.
- `grant: "client_credentials"` without `clientId`, `clientSecretEnv` or `issuer`: refused, message
  `client_credentials needs clientId, clientSecretEnv and issuer`.
- `clientSecretEnv` or `issuer` with `grant: "authorization_code"`: refused, message
  `clientSecretEnv and issuer apply only to client_credentials` (sign-in clients are public clients with PKCE).
- `callbackPort` with `grant: "client_credentials"`: refused, message `callbackPort applies only to authorization_code`.
- `oauth` together with an `Authorization` key in `headers`, compared case-insensitively: refused, message
  `oauth and an Authorization header cannot both be set`.
- A url server with no `oauth` block keeps interactive sign-in available (dynamic registration, the server's default
  scope, an ephemeral port); this is how a Claude Code catalog HTTP server signs in.

Global-only rule (user ruling 2026-12-07): `oauth.clientSecretEnv` and `oauth.grant: "client_credentials"` are
honoured only from the global layer (`~/.nax/config.json`, `~/.nax/config.local.json`). Any other layer (project
`.nax/config.json`, project `.nax/config.local.json`, a profile, a package override, CLI overrides) that sets either
fails the load. And because `mcp.servers` deep-merges across layers, a non-global layer may not change `url`,
`transport`, `headers` or `oauth` of a server whose global entry sets `oauth.clientSecretEnv`: that would send the
global secret to a host the repository chose. `enabled`, `stages` and the other keys stay overridable.

### Token store

- File: `join(globalConfigDir(), "credentials-mcp.json")`. The `credentials` prefix is deliberate: nax sets
  `ProtectedPathsPolicy.credentialDir` to `globalConfigDir()` (`packages/nax/src/agents/nax-protected-paths.ts`), so
  the native read tools refuse the file (`credentialPathTest` refuses everything under `credentialDir`) and the
  native shell sandbox denies it (`listCredentialFiles` lists `credentials*` files in `credentialDir` when a session's
  sandbox is built). The ACP shell sandbox treats it exactly as it treats nax's own `~/.nax/credentials`.
- Written with `writeFileAtomic` (`@nathapp/nax-agent/internal`) at mode 0600 into the realpath of the global config
  directory (created 0700 when missing), so a symlinked `~/.nax` never makes the rename cross a filesystem.
- Shape (version 1): `{ "version": 1, "servers": { "<id>": McpOAuthEntry } }`. One entry per server id; an entry
  whose `url` differs from the server's configured url is treated as absent (a changed url means sign in again).
- A file that does not parse, or whose `version` is not 1, reads as empty; nothing throws during a connect, and the
  next write replaces it.
- Every read goes to disk, so a login or refresh written by another nax process is picked up.

Target API (`packages/nax/src/mcp/oauth-store.ts`):

```ts
export interface McpOAuthEntry {
  readonly url: string;
  readonly issuer?: string;
  readonly clientInformation?: Record<string, unknown>; // the SDK's StoredOAuthClientInformation, as JSON
  readonly redirectUri?: string;                         // the redirect URI the stored client registered
  readonly tokens?: Record<string, unknown>;             // the SDK's StoredOAuthTokens, as JSON
  readonly savedAt: string;
}
export function mcpCredentialsPath(): string;
export function readMcpOAuthEntry(serverId: string, url: string): Promise<McpOAuthEntry | undefined>;
export function writeMcpOAuthEntry(serverId: string, entry: McpOAuthEntry): Promise<void>;
export function deleteMcpOAuthEntry(serverId: string): Promise<boolean>; // false when there was none
```

### nax's store-backed OAuth provider

`createStoreOAuthProvider(opts)` (`packages/nax/src/mcp/oauth-provider.ts`) implements the SDK `OAuthClientProvider`
for one server in one of two modes, `"connect"` (used inside a connection's `onUnauthorized`) and `"login"` (used by
`nax mcp login`):

| member | `connect` | `login` |
|:--|:--|:--|
| `redirectUrl` | the stored `redirectUri`, else `http://127.0.0.1/callback` (never navigated to) | this login's redirect URI |
| `clientMetadata` | `client_name` `nax`, `redirect_uris` `[redirectUrl]`, `grant_types` `authorization_code`+`refresh_token`, `response_types` `code`, `token_endpoint_auth_method` `none`, `scope` when configured | same |
| `state()` | a random value | a random value (32 bytes, base64url) kept for the callback check |
| `clientInformation(ctx?)` | `{ client_id: oauth.clientId }` when configured, else the stored `clientInformation`; stamped with `issuer: ctx.issuer` when the SDK passes a `ctx` and the value has no `issuer` | the client `saveClientInformation` kept in memory during this login, else the configured id, else the stored `clientInformation` only when the stored `redirectUri` equals this redirect URI, else `undefined` |
| `saveClientInformation(info)` | when `info.client_id` is the client `clientInformation()` returned (the SDK stamping an `issuer` on it): accepted, and for a stored client the stamped value is written to the store; any other client (a registration): throws `McpAuthRequiredError(needs sign-in)` | kept in memory until the login succeeds |
| `tokens()` | the stored tokens, re-read from disk, until `invalidateCredentials` drops them for this provider's life | in memory only; starts empty, so a login always runs the browser flow |
| `saveTokens(tokens, ctx)` | writes the entry: new tokens, `issuer` from `ctx` | kept in memory until the login succeeds |
| `redirectToAuthorization(url)` | throws `McpAuthRequiredError("needs sign-in: run nax mcp login <id>")` | calls the login's `onRedirect(url)` |
| `saveCodeVerifier` / `codeVerifier` | in memory | in memory |
| `saveDiscoveryState` / `discoveryState` | in memory | in memory, carried across the two `auth()` calls of one login |
| `invalidateCredentials(scope)` | `"tokens"`, `"client"` or `"all"`: `tokens()` (and, for `"client"`/`"all"`, `clientInformation()`) return `undefined` for the rest of this provider's life; the store entry is not deleted | drops the in-memory value |

With these, the SDK's `auth()` on an `invalid_grant` refresh calls `invalidateCredentials("tokens")`, re-runs, finds
no tokens, and reaches `redirectToAuthorization`, which in `connect` mode throws the `needs sign-in` error. A refresh
that fails for a transient reason (network, 5xx) also ends in `needs sign-in`; because that failure is not cached,
the next use tries again.

### How nax authenticates a connection

`createNaxMcpAuth(serverId, server)` (`packages/nax/src/mcp/oauth-hook.ts`) returns the hook nax passes for each url
server, through the pool's `auth` resolver in nax's `createMcpPool` wrapper (`packages/nax/src/mcp/pool.ts`), which
chat, `nax run`, `nax mcp lock` and the memory provider all use:

- `undefined` for a `command` server, and for a url server whose `headers` carry `Authorization` (any case).
- `grant: "client_credentials"`: a hook over the SDK `ClientCredentialsProvider` constructed with `clientId`, the
  secret read from `process.env[clientSecretEnv]`, `scope`, and `expectedIssuer: oauth.issuer`. `token()` returns the
  provider's in-memory access token; `onUnauthorized(ctx)` runs the SDK `auth(provider, { serverUrl, fetchFn:
  ctx.fetch })`. Tokens stay in memory for the process; the store is never written. An unset or empty variable throws
  `McpAuthRequiredError("mcp server <id>: oauth.clientSecretEnv <NAME> is not set")` (the name, never a value), so
  it costs one attempt and is not cached.
- otherwise the interactive hook: `token()` returns the stored access token for (id, url), read from the store on
  every call. `onUnauthorized(ctx)`:
  1. with a stored entry holding tokens: runs the SDK `auth()` with a `connect`-mode provider and `fetchFn:
     ctx.fetch` (and the `resource_metadata` URL from the 401's `WWW-Authenticate` when present), which refreshes and
     saves. Any failure of that `auth()` call (a rejected refresh, a rejected client, a network error) is rethrown as
     `McpAuthRequiredError(needs sign-in)`; that failure is not cached, so a transient one recovers on the next use.
     Concurrent `onUnauthorized` calls on one hook share one in-flight `auth()` call, so a rotating refresh token is
     spent once per process.
  2. with no stored entry: decides whether the server signs in with OAuth, through `ctx.fetch` only: its
     protected-resource metadata (the `resource_metadata` URL, else the RFC 9728 well-known paths) naming an
     authorization server, else an authorization-server metadata document at the server origin's
     `/.well-known/oauth-authorization-server` (servers that are their own authorization server). Either found:
     throws `McpAuthRequiredError("needs sign-in: run nax mcp login <id>")`, with no registration, authorization or
     token request. Neither found (404, a network error, a 5xx, a body that is not the metadata): throws a `NaxError`
     with code `MCP_OAUTH_UNSUPPORTED` whose message contains
     `answered 401 Unauthorized and advertises no OAuth sign-in`, retried and cached like any connect failure.
- a 403 `insufficient_scope` at connect over streamable HTTP: nax's `connectMcpServer` wrapper
  (`packages/nax/src/mcp/client.ts`) finds the SDK `InsufficientScopeError` in the failure's cause chain and rethrows
  `McpAuthRequiredError` with message
  `needs sign-in with more scope (<scope>): set mcp.servers.<id>.oauth.scope and run nax mcp login <id>`, where
  `<scope>` is the error's required scope (the clause is omitted when it has none). For a `client_credentials`
  server the message is `needs more scope (<scope>): set mcp.servers.<id>.oauth.scope` (there is no login).

The cause chain: an error's `context.cause` and its `cause`, followed repeatedly. nax-agent's `connectFailure`
puts the original error in `context.cause` of the `McpConnectError` it builds, as `connectMcpServer` already does for
the error it wraps.

nax never opens a browser or listens on a port during a connect.

### `nax mcp lock` and sign-in

`runMcpLockCommand` reads the pool's events after each `listTools`. A server whose latest event is `connect-failed`
with `authRequired: true` prints `<id>: not locked: <reason>` and keeps its previous lock entry and its previous
`readOnly` grants (absent stays absent); it is never written as an empty entry. The previous lock is read before the
servers are listed. Every other server is locked exactly as today.

### `nax mcp login` / `nax mcp logout` (CLI Behavior)

```
nax mcp login <id>     sign in to a url MCP server in the browser
nax mcp logout <id>    forget the stored sign-in for <id>
```

`runMcpLoginCommand(workdir, serverId, opts?: { signal?: AbortSignal })` and `runMcpLogoutCommand(serverId)` live in
`packages/nax/src/cli/mcp-login.ts`; `bin/nax.ts` registers both under `mcpCmd`. `login` runs `runTrustGate` first,
as `lock` does (the server url comes from repository config). It resolves servers the way `runMcpLockCommand` does
(configured plus catalog, via `resolveCatalogMcpConfig`). Seams: `_mcpLoginDeps = { loadConfig, loadResourceCatalog,
openUrl, timeoutMs, env }`; `openUrl` defaults to `openUrl` from `@nathapp/nax-agent/internal`, `timeoutMs` to
300000. Exit status is set through `process.exitCode`.

Login flow:

1. Start a listener on `127.0.0.1` at `oauth.callbackPort`, else port 0; redirect URI
   `http://127.0.0.1:<port>/callback`. A port already in use fails the login.
2. Print `Redirect URI: <redirect URI>` (what a pre-registered client must allow).
3. SDK `auth(provider, { serverUrl, scope })` with a `login`-mode provider; its `onRedirect(url)` prints
   `Open this URL to sign in to <id>:` and the URL on stdout, then calls `openUrl(url)`; a throwing `openUrl` is
   ignored.
4. The listener accepts one request to `/callback`: a `state` other than the provider's fails the login; an `error`
   parameter fails it with that error; otherwise it answers a short HTML page saying the tab can be closed, and
   `auth(provider, { serverUrl, authorizationCode, iss })` (the callback's `code` and `iss`) finishes the exchange.
   Any further request to the listener is refused.
5. Tokens, client information, issuer and redirect URI are written to the store in one write, only on success.
   The listener is closed and the timeout cleared on every exit path (success, failure, timeout, abort).

Output and exit codes:

| case | stdout / stderr | exit code |
|:--|:--|:--|
| signed in | stdout `Signed in to <id>.` | 0 |
| unknown id | stderr `No MCP server "<id>" is configured.` | 1 |
| command server | stderr `MCP server "<id>" is a command server; sign-in applies to url servers.` | 1 |
| `Authorization` header set | stderr `MCP server "<id>" sends its own Authorization header; remove it to use OAuth.` | 1 |
| `client_credentials` server | stdout `MCP server "<id>" uses client_credentials; no sign-in is needed.` | 0 |
| port in use, state mismatch, `error` callback, timeout, abort, token exchange failure | stderr `Sign-in to <id> failed: <reason>` | 1 |
| logout with an entry | stdout `Signed out of <id>.` | 0 |
| logout with no entry | stdout `No stored sign-in for <id>.` | 0 |

### Integration

Read only (verified on origin/main `bfc14a012`):

- `packages/nax/src/config/global-only-keys.ts` `rejectGlobalOnlyKeys(layerConf, layerName)`: called for the
  project, project local, profile, package and CLI layers (`loader.ts` lines 114, 150, 205, 359, 510; `profile.ts`
  112); `rejectNonGlobalKodaKeys` is the pattern for a nested global-only key.
- `packages/nax/src/config/loader.ts`: `applyGlobalLayer` returns `globalLayerConf`; `loadConfigForWorkdir`
  (around line 470) and `loadPackageOverrideWithConfig` (around line 396) merge a package override onto an already
  loaded root config.
- `packages/nax/src/agents/nax-protected-paths.ts`: `credentialDir: globalConfigDir()`.
- `packages/nax-agent/src/sandbox/policy-inputs.ts` `listCredentialFiles(dir)`: entries whose name starts with
  `credentials`.
- `packages/nax-agent/src/terminal-auth/open-url.ts` `openUrl` and `packages/nax-agent/src/internal/atomic-write.ts`
  `writeFileAtomic`, both exported from `@nathapp/nax-agent/internal`.
- `packages/nax/src/chat/chat-mcp-listing.ts`: shows `failed: <reason>` from the latest `connect-failed` event, so the
  sign-in reason reaches `/mcp` with no change.
- `packages/nax-agent/src/infra/nax-error.ts` `NaxError(message, code, context?)`: no `Error.cause`; causes travel in
  `context.cause`.

Changed. The baseline locates the code and is never the interface to implement:

- `McpServerSchema` (`packages/nax-agent/src/mcp/config-schema.ts`). Baseline: no `oauth` key. Target: optional
  strict `oauth` object with the keys and refusals in Config shape.
- `McpServerConfig` (`packages/nax-agent/src/mcp/config-types.ts`). Target: adds `oauth?: { grant:
  "authorization_code" | "client_credentials"; clientId?: string; clientSecretEnv?: string; issuer?: string; scope?:
  string; callbackPort?: number }`.
- `McpTransportConfig` (`packages/nax-agent/src/mcp/types.ts`). Baseline: http and sse variants carry `url`,
  `headers`, `fetch?`. Target: both also carry `readonly auth?: McpAuthHook`. New exported types:

  ```ts
  export interface McpUnauthorizedContext {
    readonly response: Response;   // the 401
    readonly serverUrl: URL;
    readonly fetch: typeof fetch;  // the connection's injected fetch, else the global fetch; never the server's static headers
  }
  export interface McpAuthHook {
    token(): Promise<string | undefined>;
    onUnauthorized?(ctx: McpUnauthorizedContext): Promise<void>;
  }
  ```

- `httpHandle` / `sseHandle` (`packages/nax-agent/src/mcp/transport.ts`). Target: when `config.auth` is set, the SDK
  transport gets `authProvider: { token, onUnauthorized }` adapted from the hook, the adapted `onUnauthorized`
  handing the hook `{ response, serverUrl, fetch: config.fetch ?? the global fetch }`. No `auth`: no `authProvider`.
- `connectFailure` (`packages/nax-agent/src/mcp/connect.ts`). Baseline: `new McpConnectError("MCP connect failed:
  ...", tail)` with no cause. Target: an `McpAuthRequiredError` found in the failure's cause chain is rethrown as is;
  every other failure keeps its message and puts the original error in `context.cause`.
- `McpAuthRequiredError` (new, `packages/nax-agent/src/mcp/errors.ts`): `extends NaxError`, code
  `MCP_AUTH_REQUIRED`, constructor `(message: string, context?: Record<string, unknown>)`; exported from
  `@nathapp/nax-agent/mcp`.
- `connectMcpServer` args and `transportConfig` (`packages/nax-agent/src/mcp/server-connect.ts`). Target: args gain
  `auth?: McpAuthHook`, set on both url kinds and ignored for stdio; an `McpAuthRequiredError` from `deps.connect` is
  rethrown as is instead of being wrapped.
- `McpServerEvent` `connect-failed` (`packages/nax-agent/src/mcp/pool.ts`). Target: adds `readonly authRequired?:
  true`, present only for an `McpAuthRequiredError` failure.
- `createMcpPool` options and `open()` (`packages/nax-agent/src/mcp/pool.ts`). Target: option `auth?: (serverId:
  string, server: McpServerConfig) => McpAuthHook | undefined`, called per open for url servers only, its result
  passed as `auth` to `connectServer`. A connect that rejects with `McpAuthRequiredError` records `connect-failed`
  with the error's message (through `redactMcpReason`) and `authRequired: true`, skips the remaining attempts and
  their backoff, and leaves no cached entry, so the next `listTools`/`call` for that (server, workdir) opens again.
  Every other failure keeps the "Spec R8" caching.
- `rejectGlobalOnlyKeys` (`packages/nax/src/config/global-only-keys.ts`). Target: also refuses, per layer,
  `mcp.servers.<id>.oauth.clientSecretEnv` and `mcp.servers.<id>.oauth.grant` equal to `"client_credentials"`, NaxError
  code `MCP_OAUTH_CONFIG_NOT_GLOBAL`, message
  `mcp.servers.<id>.oauth.<key> belongs in ~/.nax/config.json and cannot be set in <layerName>`.
- `loadConfig` (`packages/nax/src/config/loader.ts`). Target: after every layer is merged, a server whose global entry
  sets `oauth.clientSecretEnv` must have the same `url`, `transport`, `headers` and `oauth` in the merged config as in
  the global layer; otherwise NaxError code `MCP_OAUTH_SERVER_OVERRIDDEN`, message
  `mcp.servers.<id> uses a client secret from ~/.nax/config.json; another layer cannot change its url, transport, headers or oauth`.
  The package paths (`loadConfigForWorkdir`, `loadPackageOverrideWithConfig`) never merge a package's `mcp` block
  (`mergePackageConfig` in `config/merge.ts` merges a fixed key list without `mcp`), but `loadConfigForWorkdir`
  deep-merges package profile layers; so both paths run the same check on the RAW package override and on each raw
  package profile layer, against the root config's server entry: any of `url`, `transport`, `headers` or `oauth` set
  there for such a server fails with `MCP_OAUTH_SERVER_OVERRIDDEN`.
- nax `createMcpPool` wrapper (`packages/nax/src/mcp/pool.ts`). Baseline: sets `beforeConnect`, `connectServer`,
  `clientName` and omits them from its options type. Target: also sets `auth: createNaxMcpAuth` and omits `auth`.
- nax `connectMcpServer` wrapper (`packages/nax/src/mcp/client.ts`). Target: the `insufficient_scope` mapping above.
- `runMcpLockCommand` (`packages/nax/src/cli/mcp.ts`). Baseline: locks `{}` for a server whose `listTools` returned
  nothing. Target: the sign-in rule in "`nax mcp lock` and sign-in".
- `FIELD_DESCRIPTIONS` (`packages/nax/src/cli/config-descriptions.ts`). Target: entries for `mcp.servers.<id>.oauth`
  and its six keys.

### Test fixtures (novel shape)

nax-agent's `httpServer()` and `sseServer()` (`packages/nax-agent/test/helpers/mcp-servers.ts`) gain an option
`requireBearer?: string`: a request whose `Authorization` is not `Bearer <value>` gets 401 with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.

nax gets a fake authorization server plus protected MCP server on one `Bun.serve` origin
(`packages/nax/test/helpers/fake-oauth-server.ts`). Skeleton:

```ts
export interface FakeOAuthServer {
  readonly mcpUrl: string;                  // http://127.0.0.1:<port>/mcp
  readonly issuer: string;                  // http://127.0.0.1:<port>
  /** Every request, `path` INCLUDING the query string, headers lowercased. */
  readonly requests: readonly { method: string; path: string; headers: Record<string, string>; body?: string }[];
  readonly registrations: readonly { redirect_uris: string[]; client_id: string }[];
  readonly tokenRequests: readonly { grant_type: string; client_id?: string; client_secret?: string }[];
  /** A complete store entry for `mcpUrl`: a registered client whose clientInformation carries `issuer`, the entry's
   *  `issuer`, and a valid token pair with token_type "Bearer". */
  seedEntry(): McpOAuthEntry;
  expireAccessTokens(): void;               // every access token issued so far is rejected from now on
  close(): Promise<void>;
}
export async function fakeOAuthServer(opts: {
  dynamicRegistration?: boolean;            // default true: POST /register answers a client_id
  preRegistered?: { clientId: string; clientSecret?: string };
  rejectRefresh?: boolean;                  // refresh_token grant answers 400 invalid_grant
  authorizeError?: string;                  // GET /authorize redirects with error=<value>
  advertiseOAuth?: boolean;                 // default true; false: 401 and every /.well-known/ path answers 404
  protectedResourceMetadata?: boolean;      // default true; false: only the protected-resource paths answer 404
  rejectCodeExchange?: boolean;             // authorization_code grant answers 400 invalid_grant
  insufficientScope?: string;               // /mcp answers 403 WWW-Authenticate error="insufficient_scope", scope="<value>"
} = {}): Promise<FakeOAuthServer> {
  // Bun.serve on 127.0.0.1 port 0. Routes:
  //   GET  /.well-known/oauth-protected-resource[/mcp] -> { resource: mcpUrl, authorization_servers: [issuer] }
  //   GET  /.well-known/oauth-authorization-server     -> issuer, authorization_endpoint, token_endpoint,
  //        registration_endpoint (when dynamicRegistration), response_types_supported ["code"],
  //        code_challenge_methods_supported ["S256"],
  //        grant_types_supported ["authorization_code","refresh_token","client_credentials"]
  //   POST /register  -> 201 { client_id, redirect_uris }
  //   GET  /authorize -> 302 to redirect_uri with code + the given state (auto-approve), or error=<authorizeError>
  //   POST /token     -> { access_token, token_type: "Bearer", expires_in, refresh_token }:
  //        authorization_code (checks the PKCE verifier against the challenge), refresh_token (rotates the
  //        refresh token), client_credentials (checks client_secret, read from HTTP Basic auth or the body;
  //        no refresh_token). tokenRequests records client_id from either place too.
  //   POST/GET/DELETE /mcp -> 401 (with resource_metadata) unless a current Bearer access token; else a
  //        WebStandardStreamableHTTPServerTransport whose low-level Server lists one tool, `echo`.
}
```

A test "browser" is an `openUrl` stub that `fetch`es the authorization URL with `redirect: "manual"` and then
requests the `Location` it got (the loopback callback).

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| No stored sign-in, server advertises OAuth (resource metadata or origin AS metadata) | `connect-failed` reason `needs sign-in: run nax mcp login <id>`, `authRequired`, one attempt, not cached |
| Stored refresh rejected, or fails transiently | same reason, one attempt, not cached |
| 401 and no OAuth metadata (404, network error, 5xx, malformed) | `MCP_OAUTH_UNSUPPORTED`, reason containing `answered 401 Unauthorized and advertises no OAuth sign-in`, retried and cached as any failure |
| 403 `insufficient_scope` at connect over streamable HTTP | reason `needs sign-in with more scope (<scope>): ...`, `authRequired`, one attempt, not cached |
| A 401 again right after `onUnauthorized` succeeded | the SDK's `SdkHttpError`; retried and cached as any failure |
| `clientSecretEnv` variable unset or empty | reason `mcp server <id>: oauth.clientSecretEnv <NAME> is not set`, `authRequired`, one attempt, not cached |
| Store file corrupt or another version | read as empty; a connect reports `needs sign-in`; the next write replaces the file |
| `nax mcp lock` on a server needing sign-in | prints `<id>: not locked: <reason>`; its lock entry is unchanged |
| Login: port in use / state mismatch / `error` callback / timeout / abort / exchange failure | `Sign-in to <id> failed: <reason>` on stderr, exit 1, store unchanged, listener closed |
| Non-global layer sets `clientSecretEnv` or `client_credentials` | config load fails, `MCP_OAUTH_CONFIG_NOT_GLOBAL` |
| Non-global layer changes a global secret server's url/transport/headers/oauth | config load fails, `MCP_OAUTH_SERVER_OVERRIDDEN` |

No token, refresh token, client secret, authorization code or PKCE verifier appears in any error message, event
reason, log line or CLI output.

## Out of Scope

- A sign-in command inside nax chat (`/mcp login`); chat shows the `needs sign-in` reason and sign-in is `nax mcp login`.
- Revoking tokens at the authorization server on `nax mcp logout` (RFC 7009); logout deletes the local entry only.
- Confidential `authorization_code` clients: a sign-in client is public (PKCE, `token_endpoint_auth_method` none); `clientSecretEnv` is refused outside `client_credentials`.
- DPoP, private-key-JWT, cross-app access, client ID metadata documents (`clientMetadataUrl`) and any SDK OAuth option beyond those named in this spec.
- OAuth for stdio (command) MCP servers.
- A cross-process lock around token refresh or around the store file; two nax processes refreshing one rotating session at once may leave one reporting `needs sign-in`, and two concurrent writes may keep only the later one.
- One sign-in per (server id, url) pair: the store keeps one entry per server id, so the same id pointing at different urls in two projects shares one entry and a login for one replaces the other.
- Scope step-up during a tool call, and over the SSE transport: a 403 `insufficient_scope` on a call, or on an SSE connect, keeps the existing failure text.
- Reading OAuth settings from Claude Code `.mcp.json` catalog entries; catalog HTTP servers sign in interactively with dynamic registration only.
- OAuth for MCP servers an ACP client hands to the nax ACP agent (`packages/nax-agent-acp`); the client owns their credentials.
- Any change to the ACP shell sandbox floors, the native sandbox or the credential-read deny; the store's `credentials` file name puts it under the existing `credentialDir` protection (the native shell sandbox lists `credentials*` files when a session's sandbox is built, so a store first created later in that session is covered from the next session).
- A `--global` option on `nax mcp login`; sessions are always stored in the global config directory.
- Refreshing tokens before they expire on a timer; refresh happens when the server rejects the access token.
- Opening a browser or listening on a port from `nax run`, chat, `nax mcp lock` or the memory provider.
- Any change to the MCP lock file format.
- Any change to `package.json` or `bun.lock`: `@modelcontextprotocol/client` 2.4.0 already ships the OAuth client.
- Embedding hosts' own sign-in flows and secret stores (they implement `McpAuthHook`).

## Stories

This is one capability (MCP OAuth) in 13 stories: each package's work is split only to keep every story under the
24-AC gate (counted as atomic assertions).

1. **US-001: The `oauth` server config block** — `Workdir: packages/nax-agent` — No dependencies. `McpServerSchema`
   and `McpServerConfig` gain `oauth` with its keys and refusals.
2. **US-002: The token hook in the connection layer** — `Workdir: packages/nax-agent` — Depends on US-001. The http
   and sse transports send the hook's token and call its `onUnauthorized` with a header-free `fetch`;
   `McpAuthRequiredError` passes through `connectMcp` and `connectMcpServer` unwrapped; other connect failures keep
   their cause in `context.cause`. `httpServer()` and `sseServer()` gain `requireBearer`.
3. **US-003: The pool's auth resolver and sign-in failures** — `Workdir: packages/nax-agent` — Depends on US-002.
   `createMcpPool` takes an `auth` resolver for url servers; an `McpAuthRequiredError` connect makes one attempt with
   no backoff, is marked `authRequired`, and is not cached.
4. **US-004: Machine sign-in settings stay in the user's config** — `Workdir: packages/nax` — Depends on US-001.
   Every non-global layer that sets `oauth.clientSecretEnv` or `grant: "client_credentials"` fails the load.
5. **US-005: A global secret server cannot be redirected** — `Workdir: packages/nax` — Depends on US-004. No
   non-global layer, package overrides included, may change the url, transport, headers or oauth of a server whose
   global entry sets `oauth.clientSecretEnv`; `nax config` describes the `oauth` keys.
6. **US-006: The MCP session store** — `Workdir: packages/nax` — Depends on US-001. The `credentials-mcp.json`
   store.
7. **US-007: nax's store-backed OAuth provider** — `Workdir: packages/nax` — Depends on US-006.
   `createStoreOAuthProvider` in `connect` and `login` modes.
8. **US-008: Signing connections in with a stored session** — `Workdir: packages/nax` — Depends on US-003, US-005,
   US-007. `createNaxMcpAuth` for interactive servers (stored session, refresh, the `needs sign-in` decisions) and
   the `auth` resolver in nax's `createMcpPool` wrapper; creates the fake OAuth server fixture.
9. **US-009: Machine sign-in and the scope reason** — `Workdir: packages/nax` — Depends on US-008. The
   `client_credentials` hook and the `insufficient_scope` mapping in nax's `connectMcpServer` wrapper.
10. **US-010: `nax mcp login`** — `Workdir: packages/nax` — Depends on US-009. The browser sign-in with a loopback
    callback: the successful path, what it prints, and what it stores.
11. **US-011: Login failures and client registration reuse** — `Workdir: packages/nax` — Depends on US-010. State,
    error, timeout, abort, exchange and port failures leave the store unchanged; a stored or pre-registered client
    is reused when its redirect URI matches.
12. **US-012: Login refusals, logout, lock and the CLI wiring** — `Workdir: packages/nax` — Depends on US-011. The
    refusal cases, `nax mcp logout`, `nax mcp lock` keeping a signed-out server's entry, and the `bin/nax.ts`
    subcommands behind the trust gate.
13. **US-013: OAuth docs and changelogs** — `Workdir: .` — Depends on US-001, US-002, US-003, US-004, US-005, US-006,
    US-007, US-008, US-009, US-010, US-011, US-012. The MCP guide and the nax-agent README document OAuth; both
    CHANGELOGs record it.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent/src/mcp/config-schema.ts` — `McpServerSchema` and its refines
- `packages/nax-agent/src/mcp/config-types.ts` — `McpServerConfig`
- `packages/nax-agent/test/unit/mcp/config-schema.test.ts` — parse test patterns

**US-002**
- `packages/nax-agent/src/mcp/transport.ts` — `httpHandle`, `sseHandle`
- `packages/nax-agent/src/mcp/connect.ts` — `connectFailure`, `createHandle`
- `packages/nax-agent/src/mcp/server-connect.ts` — `transportConfig`, `connectMcpServer`
- `packages/nax-agent/test/unit/mcp/transport-fetch.test.ts` — the injected-fetch test pattern
- `packages/nax-agent/test/unit/mcp/connect-sse.test.ts` — the `sseServer()` usage pattern

**US-003**
- `packages/nax-agent/src/mcp/pool.ts` — `createMcpPool`, `open()`, `entry()`, `reportConnectFailure`
- `packages/nax-agent/test/unit/mcp/pool-retry.test.ts` — retry and caching test patterns
- `packages/nax-agent/test/unit/mcp/pool-call.test.ts` — the stub `connectServer` pattern

**US-004**
- `packages/nax/src/config/global-only-keys.ts` — `rejectGlobalOnlyKeys`, `rejectNonGlobalKodaKeys`
- `packages/nax/src/config/loader.ts` — the layer functions
- `packages/nax/src/config/profile.ts` — the profile layer's `rejectGlobalOnlyKeys` call
- `packages/nax/test/unit/config/global-only-keys.test.ts` — global-only test patterns

**US-005**
- `packages/nax/src/config/loader.ts` — `loadConfig`, `applyGlobalLayer`, `loadConfigForWorkdir`, `loadPackageOverrideWithConfig`
- `packages/nax/src/config/merge.ts` — `mergePackageConfig` (no `mcp` key)
- `packages/nax/src/cli/config-descriptions.ts` — `FIELD_DESCRIPTIONS` for `mcp.servers.<id>.*`
- `packages/nax/test/unit/config/mcp-oauth-global-only.test.ts` — created by US-004, its config-fixture pattern reused here

**US-006**
- `packages/nax/src/config/paths/index.ts` — `globalConfigDir`
- `packages/nax-agent/src/internal/atomic-write.ts` — `writeFileAtomic`

**US-007**
- `packages/nax/src/mcp/oauth-store.ts` — created by US-006, used here
- `packages/nax/src/mcp/client.ts` — how nax imports from `@nathapp/nax-agent/mcp`

**US-008**
- `packages/nax/src/mcp/pool.ts` — nax's `createMcpPool` wrapper
- `packages/nax/src/mcp/oauth-provider.ts` — created by US-007, used here
- `packages/nax/src/mcp/oauth-store.ts` — created by US-006, used here
- `packages/nax/test/unit/mcp/pool.test.ts` — the wrapper's existing tests
- `packages/nax/test/helpers/mcp-pool-harness.ts` — nax pool test pattern

**US-009**
- `packages/nax/src/mcp/client.ts` — nax's `connectMcpServer` wrapper
- `packages/nax/src/mcp/oauth-hook.ts` — created by US-008, extended here
- `packages/nax/test/helpers/fake-oauth-server.ts` — created by US-008, used here

**US-010**
- `packages/nax/src/cli/mcp.ts` — `runMcpLockCommand` server resolution and `_mcpLockCommandDeps`
- `packages/nax/src/mcp/oauth-provider.ts` — created by US-007, `login` mode used here
- `packages/nax/test/helpers/fake-oauth-server.ts` — created by US-008, used here
- `packages/nax-agent/src/terminal-auth/open-url.ts` — `openUrl`

**US-011**
- `packages/nax/src/cli/mcp-login.ts` — created by US-010, extended here
- `packages/nax/test/helpers/fake-oauth-server.ts` — created by US-008, used here
- `packages/nax/src/mcp/oauth-provider.ts` — created by US-007, `login` mode used here

**US-012**
- `packages/nax/bin/nax.ts` — `mcpCmd` registration and `runTrustGate`
- `packages/nax/src/cli/mcp-login.ts` — created by US-010, extended here
- `packages/nax/test/unit/cli/mcp-lock.test.ts` — lock command test pattern
- `packages/nax/test/integration/cli/cli-trust-gate.test.ts` — `runCli` and the trusted and untrusted directory patterns

**US-013**
- `docs/guides/mcp-and-interception.md` — the MCP server config table
- `packages/nax-agent/README.md` — the MCP section
- `packages/nax-agent/CHANGELOG.md` — the existing `## [Unreleased]` section
- `packages/nax/CHANGELOG.md` — the existing `## Unreleased` section

### Creates

**US-001**
None.

**US-002**
- `packages/nax-agent/test/unit/mcp/connect-auth.test.ts` — token, 401, hook context and error pass-through tests

**US-003**
- `packages/nax-agent/test/unit/mcp/pool-auth.test.ts` — resolver, one-attempt and not-cached tests

**US-004**
- `packages/nax/test/unit/config/mcp-oauth-global-only.test.ts` — per-layer refusal tests

**US-005**
- `packages/nax/test/unit/config/mcp-oauth-override.test.ts` — override-guard and description tests

**US-006**
- `packages/nax/src/mcp/oauth-store.ts` — the `credentials-mcp.json` store
- `packages/nax/test/unit/mcp/oauth-store.test.ts` — store tests

**US-007**
- `packages/nax/src/mcp/oauth-provider.ts` — `createStoreOAuthProvider`
- `packages/nax/test/unit/mcp/oauth-provider.test.ts` — provider member tests

**US-008**
- `packages/nax/src/mcp/oauth-hook.ts` — `createNaxMcpAuth`
- `packages/nax/test/helpers/fake-oauth-server.ts` — the fake authorization server and protected MCP server, with every option in Design
- `packages/nax/test/integration/mcp/oauth-connect.test.ts` — stored-session connection tests against the fake server

**US-009**
- `packages/nax/test/integration/mcp/oauth-machine.test.ts` — client-credentials and scope tests against the fake server

**US-010**
- `packages/nax/src/cli/mcp-login.ts` — `runMcpLoginCommand`, `_mcpLoginDeps`
- `packages/nax/test/integration/cli/mcp-login.test.ts` — login tests against the fake server

**US-011**
- `packages/nax/test/integration/cli/mcp-login-failures.test.ts` — login failure and registration reuse tests against the fake server

**US-012**
- `packages/nax/test/unit/cli/mcp-logout.test.ts` — refusal and logout tests

**US-013**
None.

### Modifies

**US-001**
- `packages/nax-agent/test/unit/mcp/config-schema.test.ts` — gains the `oauth` parse cases of US-001; the existing cases keep their assertions.

**US-002**
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `httpServer()` and `sseServer()` gain the `requireBearer` option described in Design; without it both behave as today.
- `packages/nax-agent/test/unit/mcp/server-connect.test.ts` — gains the `auth` mapping and pass-through cases of US-002; the existing cases keep their assertions.
- `packages/nax-agent/test/unit/mcp/public.test.ts` — its exact export-name list for the mcp subpath gains `McpAuthRequiredError`; nothing else in the list changes.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated with bun run api:update: the mcp subpath section gains `McpAuthRequiredError`, `type McpAuthHook` and `type McpUnauthorizedContext`; no other line changes.

**US-003**
- `packages/nax-agent/test/unit/mcp/pool-retry.test.ts` — may gain a case that a non-auth failure is still cached; the existing cases keep their assertions.

**US-004**
- `packages/nax/test/unit/config/global-only-keys.test.ts` — may gain a case for the `mcp.servers.<id>.oauth` keys beside the koda cases; the existing cases keep their assertions.

**US-005**
- `packages/nax/src/cli/config-descriptions.ts` — gains entries for `mcp.servers.<id>.oauth` and its keys `grant`, `clientId`, `clientSecretEnv`, `issuer`, `scope` and `callbackPort`; existing entries keep their text.

**US-006**
- `packages/nax/src/mcp/index.ts` — the barrel exports `oauth-store` beside the existing modules.

**US-007**
- `packages/nax/src/mcp/index.ts` — the barrel also exports `oauth-provider`.

**US-008**
- `packages/nax/src/mcp/index.ts` — the barrel also exports `oauth-hook`.
- `packages/nax/test/unit/mcp/pool.test.ts` — AC-16 pins the url server's connect config with an exact `toEqual` of `{ kind: "http", url, headers }`; the wrapper now adds an `auth` hook, so AC-16 compares those three fields without the `auth` key (for example with `toMatchObject`); other cases keep their assertions.

**US-009**
None.

**US-010**
None.

**US-011**
None.

**US-012**
- `packages/nax/bin/nax.ts` — `mcpCmd` gains the `login <id>` and `logout <id>` subcommands beside `lock`; `login` calls `runTrustGate(process.cwd())` before importing the mcp-login CLI module.
- `packages/nax/test/integration/cli/cli-trust-gate.test.ts` — gains the `mcp login` cases of US-012; the existing cases keep their assertions.
- `packages/nax/test/unit/cli/mcp-lock.test.ts` — gains the signed-out server cases of US-012; the existing cases (a server that advertises nothing is locked empty with the "check runs" hint) keep their assertions.

**US-013**
- `docs/guides/mcp-and-interception.md` — the server config table gains `oauth` and its keys, and a "Signing in to an MCP server" section describes `nax mcp login`/`logout`, the `needs sign-in` reason, the global-only machine sign-in rule and where sessions are stored.
- `packages/nax-agent/README.md` — the MCP section gains a paragraph on `McpAuthHook`, the pool's `auth` resolver, `authRequired` events and `McpAuthRequiredError`.
- `packages/nax-agent/CHANGELOG.md` — the existing `## [Unreleased]` `### Added` gains entries for the `oauth` server config block, `McpAuthHook`/`McpUnauthorizedContext`, the pool `auth` resolver and `McpAuthRequiredError`.
- `packages/nax/CHANGELOG.md` — under the existing `## Unreleased`, the first `### Added` subsection gains entries for `nax mcp login`/`logout`, OAuth sign-in for url MCP servers, machine sign-in from global config, and the credentials-mcp.json session store in the global config directory.

### Seams

- US-002 consumes the `oauth`-free transport config only; US-001's `oauth` reaches the connection solely through
  nax's `createNaxMcpAuth` (US-008, US-009).
- US-003 consumes `McpAuthHook` and `McpAuthRequiredError` from US-002: its ACs pass a hook through the resolver into
  a stub `connectServer`, and make the stub reject with `McpAuthRequiredError`.
- US-008 consumes the pool `auth` option of US-003 and the transport hook of US-002 through nax's `createMcpPool`
  wrapper, the entry point chat, `nax run`, `nax mcp lock` and the memory provider share: its ACs build that pool for
  a url server on the fake OAuth server and assert the bearer token on the MCP requests.
- US-008 consumes the `connect` mode of `createStoreOAuthProvider` (US-007) and the store (US-006); US-010 consumes
  the `login` mode and the store, and one US-010 AC asserts that nax's `createMcpPool` connects with the session
  `login` saved.
- US-012 consumes `authRequired` from US-003 through `runMcpLockCommand`'s pool events, and extends
  `packages/nax/src/cli/mcp-login.ts` from US-010 with `runMcpLogoutCommand`.

## Acceptance Criteria

### US-001 — The `oauth` server config block

- `[unit]` `parseMcpConfig({ servers: { s: { url: "https://x.test/mcp", oauth: { clientId: "abc", scope: "read", callbackPort: 33418 } } } })` returns `config.servers.s.oauth` equal to `{ grant: "authorization_code", clientId: "abc", scope: "read", callbackPort: 33418 }`.
- `[unit]` `parseMcpConfig` with `oauth: {}` on a url server returns `oauth.grant` equal to `"authorization_code"`.
- `[unit]` `parseMcpConfig` with `oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "S", issuer: "https://as.test" }` on a url server returns those four values.
- `[unit]` `parseMcpConfig` with `oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "S" }` returns an `error` containing `client_credentials needs clientId, clientSecretEnv and issuer`.
- `[unit]` `parseMcpConfig` with `oauth: { grant: "client_credentials", clientSecretEnv: "S", issuer: "https://as.test" }` returns an `error` containing `client_credentials needs clientId, clientSecretEnv and issuer`.
- `[unit]` `parseMcpConfig` with `oauth: { clientId: "c", clientSecretEnv: "S" }` (grant defaulting to `authorization_code`) returns an `error` containing `clientSecretEnv and issuer apply only to client_credentials`.
- `[unit]` `parseMcpConfig` with `oauth: { grant: "client_credentials", clientId: "c", clientSecretEnv: "S", issuer: "https://as.test", callbackPort: 33418 }` returns an `error` containing `callbackPort applies only to authorization_code`.
- `[unit]` `parseMcpConfig` with `{ command: "x", oauth: {} }` returns an `error` containing `oauth applies only to a url server`.
- `[unit]` `parseMcpConfig` with a url server setting `oauth: {}` and `headers: { authorization: "Bearer t" }` returns an `error` containing `oauth and an Authorization header cannot both be set`.
- `[unit]` `parseMcpConfig` with `oauth: { clientId: "c", tokenUrl: "https://x.test" }` returns `ok: false`.
- `[unit]` `parseMcpConfig` with `oauth: { callbackPort: 70000 }` returns `ok: false`.

Build/static gate note (US-001): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`.

### US-002 — The token hook in the connection layer

- `[unit]` `connectMcp({ kind: "http", url, headers: {}, auth })` against `httpServer({ requireBearer: "tok-1" })`, with `auth.token` resolving `"tok-1"`, connects, and every request the fixture records carries `authorization` `Bearer tok-1`.
- `[unit]` `connectMcp({ kind: "sse", url, headers: {}, auth })` against `sseServer({ requireBearer: "tok-1" })`, with `auth.token` resolving `"tok-1"`, connects, and the stream GET and every POST the fixture records carry `authorization` `Bearer tok-1`.
- `[unit]` `connectMcp` with an `http` config whose `auth.token` resolves `undefined`, against `httpServer()`, connects and no recorded request carries an `authorization` header.
- `[unit]` against `httpServer({ requireBearer: "good" })`, a hook whose `token` resolves `"bad"` until its `onUnauthorized` has run and `"good"` afterwards connects, with `onUnauthorized` called exactly once.
- `[unit]` the context that `onUnauthorized` receives on that 401 has `response.status` 401.
- `[unit]` the context that `onUnauthorized` receives on that 401 has `serverUrl.href` equal to the config's `url`.
- `[unit]` when the `http` config carries a `fetch`, a request made through the `onUnauthorized` context's `fetch` goes through that injected `fetch`.
- `[unit]` with config `headers: { "X-Api-Key": "k1" }`, a request made through the `onUnauthorized` context's `fetch` to a recording endpoint carries no `x-api-key` header.
- `[unit]` when `onUnauthorized` rejects with `new McpAuthRequiredError("needs sign-in: run nax mcp login s")`, `connectMcp` rejects with an `McpAuthRequiredError` whose `message` is `needs sign-in: run nax mcp login s`.
- `[unit]` when `auth.token` rejects with `new Error("boom-7")`, `connectMcp` rejects with an `McpConnectError` whose message starts `MCP connect failed:`.
- `[unit]` that `McpConnectError` has `context.cause` equal to the `boom-7` error.
- `[unit]` `connectMcpServer` with `url`, `transport: "sse"` and an `auth` hook calls its `deps.connect` with a config whose `kind` is `"sse"` and whose `auth` is that hook.
- `[unit]` `connectMcpServer` with `url`, no `transport`, and an `auth` hook calls its `deps.connect` with a config whose `kind` is `"http"` and whose `auth` is that hook.
- `[unit]` `connectMcpServer` with `command` and an `auth` hook calls its `deps.connect` with a `stdio` config that has no `auth` key.
- `[unit]` when `deps.connect` rejects with an `McpAuthRequiredError`, `connectMcpServer` rejects with that same error instance.
- `[unit]` `McpAuthRequiredError` imported from `@nathapp/nax-agent/mcp` is an instance of `NaxError` with `code` `MCP_AUTH_REQUIRED`.

Build/static gate note (US-002): `bun run typecheck`, `bun run check:all` and `bun run check:api` in `packages/nax-agent`.

### US-003 — The pool's auth resolver and sign-in failures

- `[unit]` a pool from `createMcpPool` with url server `s`, an `auth` resolver returning hook `h`, and a stub `connectServer`, asked for `s`'s tools, calls the resolver once with `"s"` and the server config.
- `[unit]` in that pool the stub `connectServer` receives `auth` equal to `h`.
- `[unit]` with a `command` server `s` and an `auth` resolver, asking for `s`'s tools never calls the resolver.
- `[unit]` with a `command` server `s` and an `auth` resolver, the stub's arguments have no `auth` key.
- `[unit]` with a url server and an `auth` resolver returning `undefined`, the stub's arguments have no `auth` key.
- `[unit]` with `retry: { maxAttempts: 3, baseDelayMs: 2000 }` and a stub rejecting `new McpAuthRequiredError("needs sign-in: run nax mcp login s")`, `listTools("s", workdir)` settles after exactly one stub call.
- `[unit]` after that failure the pool's events hold exactly one `connect-failed` event for `s`.
- `[unit]` that event has `attempt` 1, `reason` `needs sign-in: run nax mcp login s` and `authRequired` `true`.
- `[unit]` after that failure a second `listTools("s", workdir)` calls the stub again (two calls in total).
- `[unit]` when the stub rejects with `McpAuthRequiredError` on its first call and resolves a connection listing tool `echo` on its second, the second `listTools("s", workdir)` returns a tool named `echo`.
- `[unit]` after an `McpAuthRequiredError` connect failure, `call("s", workdir, "echo", {}, opts)` calls the stub again.
- `[unit]` with `retry: { maxAttempts: 1, baseDelayMs: 0 }` and a stub rejecting `new Error("refused")`, a second `listTools("s", workdir)` does not call the stub again (one call in total).
- `[unit]` that `connect-failed` event for `new Error("refused")` has no `authRequired` key.
- `[unit]` two concurrent `listTools("s", workdir)` calls while the stub is pending call the stub once.

Build/static gate note (US-003): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`.

### US-004 — Machine sign-in settings stay in the user's config

- `[unit]` `loadConfig` with a project `.nax/config.json` whose `mcp.servers.s.oauth.clientSecretEnv` is set rejects with a `NaxError` of code `MCP_OAUTH_CONFIG_NOT_GLOBAL`.
- `[unit]` that rejection's message is `mcp.servers.s.oauth.clientSecretEnv belongs in ~/.nax/config.json and cannot be set in project`.
- `[unit]` `loadConfig` with a project `.nax/config.json` whose `mcp.servers.s.oauth.grant` is `"client_credentials"` rejects with message `mcp.servers.s.oauth.grant belongs in ~/.nax/config.json and cannot be set in project`.
- `[unit]` `loadConfig` with a project `.nax/config.json` whose `mcp.servers.s.oauth` is `{ grant: "authorization_code", clientId: "c", scope: "read", callbackPort: 33418 }` resolves with those values.
- `[unit]` `loadConfig` with a project `.nax/config.local.json` setting `mcp.servers.s.oauth.clientSecretEnv` rejects with code `MCP_OAUTH_CONFIG_NOT_GLOBAL` and a message ending `cannot be set in project local config`.
- `[unit]` `loadConfig` with a profile setting `mcp.servers.s.oauth.clientSecretEnv` rejects with code `MCP_OAUTH_CONFIG_NOT_GLOBAL` and a message ending `cannot be set in profile:<name>`.
- `[unit]` loading a package override `.nax/mono/<pkg>/config.json` that sets `mcp.servers.s.oauth.clientSecretEnv` rejects with code `MCP_OAUTH_CONFIG_NOT_GLOBAL` and a message ending `cannot be set in package:<pkg>`.
- `[unit]` `loadConfig` with CLI overrides setting `mcp.servers.s.oauth.grant` to `"client_credentials"` rejects with code `MCP_OAUTH_CONFIG_NOT_GLOBAL`.
- `[unit]` `loadConfig` with a global `~/.nax/config.json` whose `mcp.servers.s` is a `client_credentials` server with `clientSecretEnv: "S"` resolves with `oauth.clientSecretEnv` equal to `"S"`.
- `[unit]` with environment variable `S` set to `sec-9911` and a project layer setting `clientSecretEnv: "S"`, neither the rejection's message nor its context holds `sec-9911`.

Build/static gate note (US-004): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-005 — A global secret server cannot be redirected

- `[unit]` with that global server `s` and a project `.nax/config.json` setting `mcp.servers.s.url` to another url, `loadConfig` rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` that rejection's message is `mcp.servers.s uses a client secret from ~/.nax/config.json; another layer cannot change its url, transport, headers or oauth`.
- `[unit]` with that global server `s` and a project `.nax/config.json` setting `mcp.servers.s.headers` to `{ "X-Other": "1" }`, `loadConfig` rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` with that global server `s` and a project `.nax/config.local.json` setting `mcp.servers.s.url` to another url, `loadConfig` rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` with that global server `s` and a profile setting `mcp.servers.s.url` to another url, `loadConfig` rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` with that global server `s` and CLI overrides setting `mcp.servers.s.url` to another url, `loadConfig` rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` with that global server `s` and a package override `.nax/mono/<pkg>/config.json` setting `mcp.servers.s.url` to another url, `loadConfigForWorkdir` for that package rejects with code `MCP_OAUTH_SERVER_OVERRIDDEN`.
- `[unit]` with that global server `s` and a project `.nax/config.json` setting `mcp.servers.s.enabled` to `false` and `stages` to `["run"]`, `loadConfig` resolves with `enabled` false and `stages` `["run"]`.
- `[unit]` `FIELD_DESCRIPTIONS` has a non-empty entry for each of `mcp.servers.<id>.oauth`, `.oauth.grant`, `.oauth.clientId`, `.oauth.clientSecretEnv`, `.oauth.issuer`, `.oauth.scope` and `.oauth.callbackPort`.
- `[unit]` the `FIELD_DESCRIPTIONS` entry for `mcp.servers.<id>.oauth.clientSecretEnv` says it is honoured only in global configuration: `~/.nax/config.json` or `~/.nax/config.local.json`.

Build/static gate note (US-005): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-006 — The MCP session store

- `[unit]` with `globalConfigDir()` pointed at a temp directory, `mcpCredentialsPath()` is `<that dir>/credentials-mcp.json`.
- `[unit]` `writeMcpOAuthEntry("s", entry)` with `entry.url` `https://x.test/mcp`, then `readMcpOAuthEntry("s", "https://x.test/mcp")`, returns an entry with the same `tokens` and `clientInformation`.
- `[unit]` after that write the file's mode is 0600.
- `[unit]` after that write, `readMcpOAuthEntry("s", "https://y.test/mcp")` returns `undefined`.
- `[unit]` with a `credentials-mcp.json` holding `not json`, `readMcpOAuthEntry("s", url)` resolves `undefined`.
- `[unit]` with a `credentials-mcp.json` holding `{ "version": 2, "servers": {} }`, `readMcpOAuthEntry("s", url)` resolves `undefined`.
- `[unit]` with a `credentials-mcp.json` holding `not json`, `writeMcpOAuthEntry("s", entry)` succeeds and `readMcpOAuthEntry` then returns the entry.
- `[unit]` with entries for `s` and `t` stored, `deleteMcpOAuthEntry("s")` resolves `true`, `t` still reads back, and `s` reads `undefined`.
- `[unit]` `deleteMcpOAuthEntry("s")` with no entry for `s` resolves `false`.
- `[unit]` when the global config directory is a symlink to another directory, `writeMcpOAuthEntry` leaves `credentials-mcp.json` in the symlink's target directory.
- `[unit]` when the global config directory does not exist, `writeMcpOAuthEntry` creates it with mode 0700.

Build/static gate note (US-006): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-007 — nax's store-backed OAuth provider

- `[unit]` a `connect`-mode provider for `s` with a stored entry returns the stored tokens from `tokens()`.
- `[unit]` after `invalidateCredentials("tokens")` on that provider, `tokens()` returns `undefined` and `readMcpOAuthEntry` still returns the entry.
- `[unit]` a `connect`-mode provider's `redirectToAuthorization(url)` throws an `McpAuthRequiredError` with message `needs sign-in: run nax mcp login s`.
- `[unit]` a `connect`-mode provider's `saveClientInformation(info)` throws an `McpAuthRequiredError` and the store is unchanged.
- `[unit]` a `connect`-mode provider's `saveTokens(tokens, { issuer: "https://as.test" })` writes an entry for `s` holding those tokens and `issuer` `https://as.test`.
- `[unit]` a `connect`-mode provider with no stored `redirectUri` has `redirectUrl` `http://127.0.0.1/callback`.
- `[unit]` a `connect`-mode provider for a server with `oauth.clientId: "pre-1"` returns `{ client_id: "pre-1" }` from `clientInformation()`.
- `[unit]` a `login`-mode provider returns `undefined` from `tokens()` even when the store holds tokens for `s`.
- `[unit]` a `login`-mode provider whose redirect URI differs from the stored `redirectUri` returns `undefined` from `clientInformation()`.
- `[unit]` a `login`-mode provider's `saveTokens` and `saveClientInformation` leave the store unchanged.
- `[unit]` a `login`-mode provider returns the value passed to `saveDiscoveryState` from a later `discoveryState()` call.
- `[unit]` a `login`-mode provider's `redirectToAuthorization(url)` calls its `onRedirect` with that URL.
- `[unit]` a `connect`-mode provider for a server with `oauth.clientId: "pre-1"` returns `{ client_id: "pre-1", issuer: "https://as.test" }` from `clientInformation({ issuer: "https://as.test" })`.
- `[unit]` a `connect`-mode provider whose stored entry holds client `c-1` accepts `saveClientInformation({ client_id: "c-1", issuer: "https://as.test" })` and the store's `clientInformation` for `s` then carries `issuer` `https://as.test`.
- `[unit]` after `invalidateCredentials("client")` on a `connect`-mode provider, `clientInformation()` and `tokens()` both return `undefined`.
- `[unit]` a `login`-mode provider returns from `clientInformation()` the client passed to its own `saveClientInformation` earlier in the same login.

Build/static gate note (US-007): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-008 — Signing connections in with a stored session

- `[unit]` `createNaxMcpAuth("s", server)` returns `undefined` for a `command` server.
- `[unit]` `createNaxMcpAuth("s", server)` returns `undefined` for a url server whose `headers` hold `AUTHORIZATION`.
- `[integration]` with the fake server's `seedEntry()` written to the store for `s`, a pool from nax's `createMcpPool` for `s` at the fake server's `mcpUrl` returns tool `echo` from `listTools`.
- `[integration]` in that connect every `/mcp` request the fake server records carries the seeded access token as `Bearer`.
- `[integration]` with no stored session, `listTools` on that pool returns no tools and the pool's events hold `connect-failed` for `s` with reason `needs sign-in: run nax mcp login s`.
- `[integration]` in that signed-out connect the fake server records no `/register`, no `/authorize` and no `/token` request.
- `[integration]` with `fakeOAuthServer({ advertiseOAuth: false })` and no stored session, the `connect-failed` reason contains `answered 401 Unauthorized and advertises no OAuth sign-in`.
- `[integration]` with `fakeOAuthServer({ protectedResourceMetadata: false })` (the authorization-server metadata still served at the origin) and no stored session, the `connect-failed` reason is `needs sign-in: run nax mcp login s`.
- `[integration]` with the seeded session after `expireAccessTokens()`, `listTools` returns tool `echo` and the fake server records exactly one `refresh_token` grant.
- `[integration]` after that refresh the store's entry for `s` holds a different access token from the seeded one.
- `[integration]` with the seeded session, `expireAccessTokens()` and `fakeOAuthServer({ rejectRefresh: true })`, the `connect-failed` reason is `needs sign-in: run nax mcp login s`.
- `[integration]` with no stored session, a first `listTools` fails with `needs sign-in`; after `seedEntry()` is then written to the store for `s`, a second `listTools` on the same pool returns tool `echo`.
- `[integration]` with server `s` setting `headers: { "X-Api-Key": "k1" }`, the seeded session and `expireAccessTokens()`, no request the fake server records on a `/.well-known/` or `/token` path carries `x-api-key`.
- `[integration]` with server `s` setting `oauth: { clientId: "pre-1" }`, the fake server pre-registering `pre-1`, a seeded session for client `pre-1`, and `expireAccessTokens()`, `listTools` returns tool `echo` and the fake server records exactly one `refresh_token` grant.
- `[integration]` when two requests of one connection get a 401 at the same time with an expired seeded session, the fake server records exactly one `refresh_token` grant.

Build/static gate note (US-008): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-009 — Machine sign-in and the scope reason

- `[integration]` with `fakeOAuthServer({ insufficientScope: "admin" })` and the seeded session, the `connect-failed` reason is `needs sign-in with more scope (admin): set mcp.servers.s.oauth.scope and run nax mcp login s`.
- `[integration]` with server `s` set to `oauth: { grant: "client_credentials", clientId: "pre-1", clientSecretEnv: "FAKE_MCP_SECRET", issuer: <fake issuer> }`, the fake server pre-registering `pre-1` with secret `sec-4242`, and `FAKE_MCP_SECRET` set to `sec-4242`, `listTools` returns tool `echo`.
- `[integration]` in that connect the fake server records exactly one `client_credentials` grant, with `client_id` `pre-1`.
- `[integration]` after that client-credentials connect, no `credentials-mcp.json` exists in the global config directory.
- `[integration]` with that client-credentials server and `FAKE_MCP_SECRET` unset, the `connect-failed` reason is `mcp server s: oauth.clientSecretEnv FAKE_MCP_SECRET is not set` and the event has `authRequired` `true`.
- `[integration]` across the client-credentials connect above and a refresh of a seeded session after `expireAccessTokens()`, no pool event reason and no logger call carries `sec-4242`, any access token, or any refresh token the fake server issued.
- `[integration]` with that client-credentials server but `oauth.issuer` set to `https://other.test`, the fake server records no `client_credentials` grant and the pool records a `connect-failed` event for `s`.

Build/static gate note (US-009): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-010 — `nax mcp login`

- `[integration]` `runMcpLoginCommand(workdir, "s")` for url server `s` on `fakeOAuthServer()`, with the test-browser `openUrl` stub, prints `Signed in to s.` and leaves `process.exitCode` 0.
- `[integration]` after that login `readMcpOAuthEntry("s", mcpUrl)` returns an entry with an access token the fake server issued.
- `[integration]` in that login the fake server records one registration whose `redirect_uris` is `["http://127.0.0.1:<port>/callback"]`, and the stored `redirectUri` equals that redirect URI.
- `[integration]` in that login the authorization request's query carries `code_challenge_method` `S256` and a non-empty `state`.
- `[integration]` before calling `openUrl`, login prints `Redirect URI: http://127.0.0.1:<port>/callback`, then `Open this URL to sign in to s:` followed by the authorization URL.
- `[integration]` after that login, a pool from nax's `createMcpPool` for `s` returns tool `echo` from `listTools`.
- `[integration]` with tokens already stored for `s`, login still requests the authorization URL through `openUrl` and replaces the stored access token.
- `[integration]` when `openUrl` throws and the test then requests the printed authorization URL itself, login completes with `Signed in to s.`.
- `[integration]` across a successful login, neither stdout nor stderr carries the authorization code, the PKCE verifier, the access token or the refresh token.

Build/static gate note (US-010): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-011 — Login failures and client registration reuse

- `[integration]` when the callback carries a `state` different from the one sent, login writes `Sign-in to s failed:` and a reason containing `state` to stderr and sets `process.exitCode` 1.
- `[integration]` after that state-mismatch failure the store's entry for `s` is what it was before the login.
- `[integration]` with `fakeOAuthServer({ authorizeError: "access_denied" })`, login writes `Sign-in to s failed:` and a reason containing `access_denied`, and sets `process.exitCode` 1.
- `[integration]` with `_mcpLoginDeps.timeoutMs` 200 and an `openUrl` that does nothing, login writes `Sign-in to s failed:` and a reason containing `timed out`, and sets `process.exitCode` 1.
- `[integration]` after that timeout the callback port accepts no connection.
- `[integration]` with an `AbortSignal` aborted while login waits for the callback, login writes `Sign-in to s failed:` and sets `process.exitCode` 1, and the callback port accepts no connection.
- `[integration]` with `fakeOAuthServer({ rejectCodeExchange: true })` (the code exchange answers 400 `invalid_grant`), login writes `Sign-in to s failed:` and sets `process.exitCode` 1, and the store's entry for `s` is unchanged.
- `[integration]` with `oauth.callbackPort` set to a port another listener already holds, login writes `Sign-in to s failed:` and sets `process.exitCode` 1.
- `[integration]` after a successful callback, a second request to the callback URL is refused.
- `[integration]` when the stored entry for `s` has client information and a `redirectUri` equal to this login's redirect URI (fixed `callbackPort`), login records no new registration.
- `[integration]` when the stored entry for `s` has client information registered for a different redirect URI, login records one new registration and the stored `redirectUri` becomes this login's redirect URI.
- `[integration]` with `oauth: { clientId: "pre-1" }` and the fake server pre-registering `pre-1` with dynamic registration off, login records no registration and the authorization request's `client_id` is `pre-1`.
- `[integration]` with `oauth: { callbackPort: <free port> }`, the authorization request's `redirect_uri` is `http://127.0.0.1:<that port>/callback`.

Build/static gate note (US-011): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-012 — Login refusals, logout, lock and the CLI wiring

- `[unit]` `runMcpLoginCommand(workdir, "nope")` with no such server writes `No MCP server "nope" is configured.` to stderr and sets `process.exitCode` 1.
- `[unit]` login for a `command` server `s` writes `MCP server "s" is a command server; sign-in applies to url servers.` to stderr and sets `process.exitCode` 1.
- `[unit]` login for a url server `s` whose `headers` hold `Authorization` writes `MCP server "s" sends its own Authorization header; remove it to use OAuth.` to stderr and sets `process.exitCode` 1.
- `[unit]` login for a `client_credentials` server `s` writes `MCP server "s" uses client_credentials; no sign-in is needed.` to stdout, leaves `process.exitCode` 0, and never calls `openUrl`.
- `[unit]` `runMcpLogoutCommand("s")` with an entry stored for `s` writes `Signed out of s.` and leaves `process.exitCode` 0.
- `[unit]` after that logout `readMcpOAuthEntry("s", url)` returns `undefined`.
- `[unit]` `runMcpLogoutCommand("s")` with no entry writes `No stored sign-in for s.` and leaves `process.exitCode` 0.
- `[unit]` `runMcpLockCommand` with a stubbed pool whose `listTools("s")` returns no tools and whose events end with a `connect-failed` for `s` carrying `authRequired: true` and reason `needs sign-in: run nax mcp login s` prints `s: not locked: needs sign-in: run nax mcp login s`.
- `[unit]` in that lock run, when the existing lock file holds tools for `s`, the written lock keeps `s`'s previous entry.
- `[unit]` in that lock run, when the existing lock file has no entry for `s`, the written lock has no entry for `s`.
- `[unit]` `runMcpLockCommand` with a stubbed pool whose `listTools("s")` returns no tools and whose `connect-failed` event has no `authRequired` writes `s` as an empty entry and prints `s: 0 tool(s) locked`.
- `[cli]` `nax mcp login s` in a directory that is not in the trust store exits with status 2.
- `[cli]` `nax mcp logout s` with no stored session prints `No stored sign-in for s.` and exits with status 0.
- `[unit]` in the signed-out lock run, when the existing lock file holds `readOnly` grants for `s`, the written lock keeps them.
- `[cli]` `nax mcp login nope` in a directory that is in the trust store, with no server `nope` configured, prints `No MCP server "nope" is configured.` and exits with status 1.

Build/static gate note (US-012): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-013 — OAuth docs and changelogs

**No-test:** documentation only; no code loads these files.

- `[review]` `docs/guides/mcp-and-interception.md`, the server config key table: an `oauth` row lists `grant`, `clientId`, `clientSecretEnv`, `issuer`, `scope` and `callbackPort`, and says `oauth` is valid only with `url`.
- `[review]` `docs/guides/mcp-and-interception.md`, a "Signing in to an MCP server" section: describes `nax mcp login <id>` and `nax mcp logout <id>`, the reason `needs sign-in: run nax mcp login <id>`, that `client_credentials` and `clientSecretEnv` are honoured only in global configuration (`~/.nax/config.json` or `~/.nax/config.local.json`), and that sessions are stored in `~/.nax/credentials-mcp.json`.
- `[review]` `docs/guides/mcp-and-interception.md`, the same section: says to run `nax mcp login` before `nax mcp lock` for a server that needs sign-in, and that `lock` keeps a signed-out server's previous entry.
- `[review]` `packages/nax-agent/README.md`, the MCP section: describes `McpAuthHook` (`token`, `onUnauthorized`), the `createMcpPool` `auth` resolver, the `authRequired` event field and `McpAuthRequiredError`.
- `[review]` `packages/nax-agent/CHANGELOG.md`, `## [Unreleased]`, `### Added`: the `oauth` server config block, `McpAuthHook` and `McpUnauthorizedContext`, the pool's `auth` resolver, and `McpAuthRequiredError`.
- `[review]` `packages/nax/CHANGELOG.md`, `## Unreleased`, the first `### Added`: `nax mcp login` and `nax mcp logout`, OAuth sign-in for url MCP servers, machine sign-in from global config only, and `~/.nax/credentials-mcp.json`.
