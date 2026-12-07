# MCP OAuth for HTTP servers (design)

Date: 2026-12-07. Status: approved 2026-12-07 (builder-checked; flows B, approach 1, secret source A).

## 1. Intent

nax can reach an HTTP or SSE MCP server only with static headers (`mcp.servers.<id>.headers`; the
schema comment says "no OAuth"). Most hosted MCP servers (issue trackers, docs, error monitoring,
code hosts) require OAuth 2.1 sign-in per the MCP authorization spec, so today they fail to connect
and nax cannot use them at all. Other coding agents sign in to these servers; nax does not.

This is step 3, the last, of the series that closes nax's MCP gaps (step 0 SDK v2 #3132, step 1 SSE
#3134, step 2 resources + prompts #3136-#3138). It adds:

- **nax itself** signs in to an HTTP/SSE MCP server, two ways: interactive (a person in a browser)
  and machine (client credentials, no browser), and keeps the session alive by refresh.
- **embedding hosts** of `@nathapp/nax-agent/mcp` get a token hook, so a host that runs sign-in
  somewhere else (for example a server-side web flow whose tokens live in the host's own secret
  store, with a headless worker that only needs a current token) can hand tokens to the connection
  without nax's sign-in code.

The MCP SDK v2 (2.4.0, already a dependency) implements the protocol: protected-resource and
authorization-server discovery, dynamic client registration, PKCE, the code and refresh exchanges,
and client credentials (`ClientCredentialsProvider`). Both transports take an `authProvider`. nax
never passes one. This design is the wiring, the token store, the sign-in command and the hook,
not a protocol implementation.

## 2. Goals, non-goals, anti-goals

Goals:

1. `nax mcp login <id>` signs in to a configured HTTP/SSE server in the browser and stores the
   session; `nax mcp logout <id>` forgets it.
2. A server configured for machine sign-in (client id + secret from the environment) connects with
   no prior login, in chat and in headless `nax run`.
3. Every nax surface that connects (chat, `nax run`, `nax mcp lock`, memory provider `mcp`) uses
   the stored session and refreshes it when the access token is rejected or expired.
4. A server that needs an interactive sign-in nax does not have fails fast with an actionable
   reason, `needs sign-in: run nax mcp login <id>`, shown where connect failures already show
   (chat `/mcp`, run logs, `nax mcp lock` output).
5. `@nathapp/nax-agent/mcp` accepts a host token hook per HTTP/SSE server, typed without SDK types.

Non-goals:

- A sign-in command inside chat (`/mcp login`). Chat shows the reason; sign-in is the CLI command.
- Token revocation at the server on logout (RFC 7009). Logout deletes local state only.
- DPoP, private-key-JWT, cross-app access, step-up scope. The SDK has them; nax does not wire them.
- OAuth for stdio servers (not defined by the MCP spec).
- A shared OAuth helper published for hosts (approach 2, rejected in section 5).
- Cross-process locking of refresh. See section 6.7 for the accepted limit.

Anti-goals (would make this a failure even if it works):

- A token, refresh token, client secret, code or verifier in any log line, event reason, error
  message, lock file, config dump or audit file.
- An agent able to read the token store through its file tools or shell.
- A headless run that blocks waiting for a browser, opens one, or prints an authorization URL and
  waits.
- A server's connect retry loop spending its backoff on a failure that only sign-in can fix.

## 3. Where things are today (origin/main `bfc14a012`)

- Config schema: `packages/nax-agent/src/mcp/config-schema.ts` (`McpServerSchema`, strict; `url`,
  `transport`, `headers`). nax re-exports it (`packages/nax/src/config/schemas-mcp.ts`).
- Transport: `packages/nax-agent/src/mcp/transport.ts` builds `StreamableHTTPClientTransport` /
  `SSEClientTransport` with `requestInit.headers` and an optional injected `fetch`. The only files
  that import the SDK are `transport.ts` and `connect.ts`.
- Transport vocabulary: `packages/nax-agent/src/mcp/types.ts` `McpTransportConfig` (SDK-free).
- Connector: `server-connect.ts` `connectMcpServer(args)` maps a server entry to
  `McpTransportConfig` (`url`, `transport`, `headers`, `fetch`).
- Pool: `pool.ts` `createMcpPool({ servers, fetch?, clientName?, connectServer?, beforeConnect?,
  retry? })`; `hostConnectArgs` adds host-level `fetch` for url servers. Retry default 3 attempts,
  2 s base delay; failures become `connect-failed` events with a reason redacted by
  `redactMcpReason`.
- nax wraps the pool in `packages/nax/src/mcp/pool.ts` (trust check, client name `nax`).
- CLI: `packages/nax/src/cli/mcp.ts` (`nax mcp lock`), registered in `packages/nax/bin/nax.ts`
  (`mcpCmd`).
- Chat listing: `packages/nax/src/chat/chat-mcp-listing.ts` shows `failed: <reason>`.
- Claude Code catalog servers (`resources.claudeCode`) join the configured servers through
  `resolveCatalogMcpConfig`; an HTTP catalog server has no nax `oauth` block.
- Credential floors: native file tools refuse credential paths
  (`packages/nax-agent/src/tools/credential-read-deny.ts`); the ACP shell sandbox denies reads of
  `~/.pi/agent/auth.json` and opencode's `auth.json` (`packages/nax-agent-acp/src/client/shell-sandbox.ts`
  `withFloors`).
- The global config directory `~/.nax` may be a symlink into a git checkout (on the maintainer's
  machine it is, with an ignore-everything `.gitignore`).

## 4. Constraints

- `@nathapp/nax-agent/mcp` types stay SDK-free (types.ts header); only `transport.ts` and
  `connect.ts` import the SDK in nax-agent.
- The host `fetch` guard must cover every request of a connection, including OAuth discovery,
  registration and token requests the SDK makes for it. A host that injects `fetch` to block private
  addresses must not be bypassed by an authorization-server URL from a server's metadata.
- Existing configs must parse and behave exactly as before. A url server with no `oauth` block and
  no stored session sends the same requests it sends today.
- Public nax-agent API: additive only; api snapshot, README, CHANGELOG `[Unreleased]`.
- nax gates: root `check:all` + typecheck, package tests, per-file coverage in nax-agent.

## 5. Approaches

1. **Token hook in nax-agent; OAuth lives in nax (chosen 2026-12-07).** nax-agent's HTTP/SSE
   transport config and pool accept an SDK-free `auth` hook (`token()`, optional
   `onUnauthorized()`), passed through to the SDK transport's `authProvider`. nax builds its own
   providers on the SDK: interactive (browser + loopback callback, file store) and machine (SDK
   `ClientCredentialsProvider`). A host that signs in elsewhere implements the hook against its own
   store. Small public surface; the SDK is the shared core.
2. **Store-agnostic OAuth helper published from nax-agent (`./mcp-auth`).** One provider builder for
   nax and hosts, each plugging in a store and a redirect handler. Rejected: a host whose sign-in
   runs in a server process that does not otherwise depend on nax-agent would take on the whole
   package to reuse a thin wrapper over the SDK, and nax would carry a larger public API.
3. **Host passes a ready SDK `OAuthClientProvider`.** Rejected: puts SDK types in nax-agent's public
   API, against the SDK-free rule.

Flows (asked 2026-12-07): interactive **and** machine sign-in (option B), not interactive only.

## 6. Decided

### 6.1 Config

`McpServerSchema` gains an optional, strict `oauth` object, valid only on a `url` server:

```jsonc
"oauth": {
  "clientId": "abc",               // optional: pre-registered client; absent => dynamic registration
  "clientSecretEnv": "LINEAR_MCP_SECRET", // optional: NAME of an env var holding the secret
  "scope": "read write",           // optional: requested scope
  "callbackPort": 33418,           // optional: fixed loopback port (interactive only)
  "grant": "authorization_code"    // "authorization_code" (default) | "client_credentials"
}
```

- `grant: "client_credentials"` requires `clientId` and `clientSecretEnv`; refused at load
  otherwise. `callbackPort` with it is refused (no browser).
- **Machine sign-in comes only from the user's own config (user ruling A, 12-07).** `grant:
  "client_credentials"` and `clientSecretEnv` are honoured only when the server entry comes from the
  global layer (`~/.nax/config.json`, `config.local.json`). In any repository-controlled source (the
  project `.nax/config.json`, `.nax/mono/*/config.json`, a Claude Code catalog file in the repo) the
  config load fails with a reason naming the key and the file. Why: a repository chooses the server
  URL, so a repository-chosen env var name would let it send any secret in the user's environment to
  a host it picked; folder trust covers running a repo's tools, not handing it secrets. The check
  runs on the raw layer before merge (the merged config no longer knows where a key came from).
  Interactive sign-in (`clientId`, `scope`, `callbackPort`) stays allowed from every layer: it sends
  nothing of the user's and the user approves it in the browser.
- **Override guard (spec grounding 12-07, my call):** `mcp.servers` deep-merge across layers, so a
  project could otherwise keep a global server's secret and change its `url`. A non-global layer may
  not change `url`, `transport`, `headers` or `oauth` of a server whose global entry sets
  `oauth.clientSecretEnv`; the load fails. `enabled`, `stages` and the other keys stay overridable.
- A secret is never a config value; only an env var name. An unset or empty env var at connect time
  is a `connect-failed` reason naming the variable, never its value.
- `oauth` together with an `Authorization` header (any case) in `headers` is refused at load: two
  credentials for one server, and which wins would be invisible.
- `oauth` on a `command` server is refused at load.
- Absent `oauth` on a url server: interactive sign-in is still available (dynamic registration,
  default scope, ephemeral port). This is how a Claude Code catalog HTTP server gets OAuth.
- The schema change is in nax-agent's shared schema, so a host that parses repository config with
  `parseMcpConfig` sees `oauth` too and decides what to do with it (a host without nax's sign-in may
  drop such a server with its own reason).

### 6.2 nax-agent token hook (public)

```ts
export interface McpUnauthorizedContext {
  readonly response: Response;   // the 401
  readonly serverUrl: URL;
  readonly fetch: typeof fetch;  // the host's injected fetch (or global), WITHOUT the server's static headers
}
export interface McpAuthHook {
  /** Current access token, or undefined for none. Called before every request. */
  token(): Promise<string | undefined>;
  /** On 401: make the next token() return a usable token, then the request is retried once. */
  onUnauthorized?(ctx: McpUnauthorizedContext): Promise<void>;
}
```

- `McpTransportConfig` http and sse variants gain `auth?: McpAuthHook`; `connectMcpServer` args gain
  `auth?`; `createMcpPool` gains a host resolver `auth?: (serverId: string, server: McpServerConfig)
  => McpAuthHook | undefined`, consulted per connect for url servers only (like `fetch`).
- `transport.ts` adapts the hook to the SDK `AuthProvider` (`token` as is; `onUnauthorized` maps the
  SDK context; `fetch` is the host's injected `fetch` (or the global one), **not** the SDK's
  `fetchFn`, which carries the transport's `requestInit` and so the server's static headers: those
  must not reach a third-party authorization server). (Builder check 12-07, my call.) No hook: no `authProvider`, same requests as
  today.
- nax delivers its own providers (6.4, 6.5) through this same hook, not as an SDK
  `OAuthClientProvider` on the transport: `token()` reads the provider's current tokens and
  `onUnauthorized(ctx)` runs SDK `auth(provider, { serverUrl, fetchFn: ctx.fetch, resourceMetadataUrl
  from ctx.response })`. One path for nax and hosts, and every discovery/registration/token request
  goes through the connection's `fetch`.
- **When nax attaches its hook (my call):** every url server whose `headers` carry no
  `Authorization` (any case). On a 401, nax's `onUnauthorized` runs discovery: if the server
  publishes protected-resource metadata naming an authorization server, the outcome is OAuth (a
  refresh, or `McpAuthRequiredError` 6.3); if it publishes none, the original 401 failure is
  rethrown, so a server that is not OAuth-capable fails with the same kind of reason as before. A
  server that never answers 401 sees no difference at all (no session = `token()` returns
  undefined = no `Authorization` header, as today).
- **Scope step-up (my call):** a 403 `insufficient_scope` (SDK `InsufficientScopeError`) is reported
  as `needs sign-in with more scope: run nax mcp login <id>`; `login` requests the configured
  `scope`, else the scope the server's challenge names.
- Errors a hook throws surface as the connect failure (or call failure) reason, through
  `redactMcpReason`. The hook's own message is the host's responsibility; nax-agent adds nothing that
  could carry a token.

### 6.3 Failing fast on missing sign-in

- A new error class in nax-agent, `McpAuthRequiredError` (public), carries a reason the host chose.
  When the hook (or a nax provider) throws it, the pool records `connect-failed` with that reason
  and **does not retry** that open (no backoff).
- **Not cached (my call; builder check 12-07 found the premise missing):** today a failed open is
  memoized for the pool's lifetime (`pool.ts` "Spec R8", the `undefined` entry stays in `entries`).
  An open that failed with `McpAuthRequiredError` is **removed** from `entries` instead, so the next
  `listTools`/`call` for that (server, workdir) makes one new attempt. A login done mid-chat (or
  while a long run is between hops) takes effect without a restart. Cost: one 401 round trip per
  use while signed out. Every other failure keeps R8 caching unchanged. The `/mcp` listing keeps
  showing the latest event, which is the auth reason until a connect succeeds.
- nax's reason text: `needs sign-in: run nax mcp login <id>`.

### 6.4 nax interactive sign-in

- `nax mcp login <id> [--global]` (resolves the server the way `nax mcp lock` does, configured plus
  catalog). Refused for a stdio server or a `client_credentials` server (nothing to do, says so).
- Flow: start a loopback HTTP listener on `127.0.0.1` (`callbackPort` or an ephemeral port), redirect
  URI `http://127.0.0.1:<port>/callback`; call SDK `auth(provider, { serverUrl })`; the provider's
  `redirectToAuthorization(url)` prints the URL and opens the browser (best effort; printing is
  enough on a box without one); the listener takes exactly one callback, checks `state`, answers a
  short "you can close this tab" page, closes; `auth(provider, { serverUrl, authorizationCode })`
  finishes; tokens and client registration are saved. Timeout (5 min) and Ctrl-C end it with no
  partial session saved.
- **Redirect URI and registration (my call):** with dynamic registration the stored client is bound
  to the redirect URI it registered. On `login`, nax reuses the stored registration only when its
  registered redirect URI equals this login's; otherwise it registers again and replaces it. A
  fixed `callbackPort` keeps one registration; a pre-registered `clientId` must be registered by
  the user with the redirect URI nax prints (`login` prints it before opening the browser).
- **Client type (my call):** `clientId` with `clientSecretEnv` under `authorization_code` is a
  confidential client (the SDK picks `client_secret_basic`/`_post` from the server's metadata);
  `clientId` alone is a public client (`none`, PKCE only).
- `nax mcp logout <id>` deletes that server's entry from the store.
- During a connect (chat, run, lock, memory), nax's interactive provider never redirects: if the SDK
  needs a new authorization (no tokens, or refresh rejected), the provider throws
  `McpAuthRequiredError` (6.3). It refreshes as the SDK directs on 401 / expiry.
- nax does not open a browser or listen on a port from `nax run`, chat, lock or memory.

### 6.5 nax machine sign-in

- `grant: "client_credentials"`: nax builds the SDK `ClientCredentialsProvider` with `clientId`,
  the secret from `clientSecretEnv`, and `scope`. Tokens are held in memory for the process, not
  stored; a new process fetches a new token.

### 6.6 Token store

- File `<global config dir>/credentials-mcp.json` (`~/.nax/credentials-mcp.json`), mode 0600, written atomically,
  directory created 0700 if missing.
- Keyed by server id **and** the server URL (redacted form never used as a key; the exact URL). A
  changed URL finds no session: sign in again.
- Per entry: client information (dynamic registration result, or nothing for a pre-registered id),
  tokens, the authorization-server issuer (the SDK passes `issuer` in context; one issuer per entry),
  and the time saved. The PKCE verifier and `state` live in memory for the login only.
- `tokens()` re-reads the file each call, so a login or refresh by another nax process is picked up.
- **File name (spec grounding 12-07, my call):** `credentials-mcp.json`. nax already sets the
  protected `credentialDir` to `~/.nax`: the native read tools refuse everything under it and the native
  shell sandbox denies `credentials*` files there, so the `credentials` prefix gives the floors below
  with no sandbox code change.
- Credential floors (my call on scope): the store gets **parity with the model credentials**
  (`~/.pi/agent/auth.json`), no more: it joins the native credential-read deny (file tools) and the
  ACP shell sandbox `withFloors` deny list, which applies where that sandbox applies today (the
  `review` profile with a `policy` sandbox). Widening shell floors to other profiles is out of
  scope; it would be a change for the model credentials too.
- Symlinked `~/.nax` (my call): floors and writes use the realpath of the store (as `credentialPath`
  does); the atomic write's temp file sits in the realpath directory so the rename never crosses a
  filesystem. nax does not inspect `.gitignore`; the file is 0600 and that is the guard.

### 6.7 Accepted limit: concurrent refresh

Two nax processes refreshing the same session at once (chat and a run) may each spend the refresh
token. With a server that rotates refresh tokens, the loser's refresh is rejected and that process
reports `needs sign-in`. Re-reading the store before refreshing (6.6) narrows the window; a file
lock is out of scope.

### 6.8 Surfaces

- Chat `/mcp`: unchanged code path; `failed: needs sign-in: run nax mcp login <id>`.
- `nax mcp lock`: a server needing sign-in prints the reason and is skipped like any connect failure.
- Run logs: the pool's existing `connect-failed` warn.
- `nax config` and any config print: `oauth` shows `clientSecretEnv` (a name), never a value.

## 7. Left to the builder

- Exact shape of the store file (versioned top-level object recommended) and its read of a corrupt
  file (treat as empty and say so on `login`, never crash a run).
- Whether nax's interactive provider refreshes proactively from `expires_in` or only on 401 (SDK
  default behaviour is acceptable).
- Browser opening helper (reuse one if nax has it; `open`/`xdg-open` otherwise; failure to open is
  not an error).
- How the pool tells `McpAuthRequiredError` apart through the connector's `McpConnectError` wrap
  (`cause` chain is fine).
- Test strategy: an in-process fake authorization server + MCP server (Bun.serve) covering
  discovery, registration, code exchange, refresh, client credentials, 401 retry, and the
  never-in-logs checks.
- File split, so new files stay under the size ratchet.

## 8. Done when

- A url server behind OAuth (fake AS in tests) connects in chat and in `nax run` after
  `nax mcp login`, and after a forced access-token expiry it refreshes without a new login.
- A `client_credentials` server from global config connects with no login; the same entry in a
  project `.nax/config.json` fails the config load with a reason naming the key and file.
- With no session, chat `/mcp`, `nax mcp lock` and run logs show `needs sign-in: run nax mcp login
  <id>`, with one connect attempt, not three.
- A host passing `auth` to `createMcpPool` gets its token on every request and its `onUnauthorized`
  on a 401, with its injected `fetch` used for the request and for the hook's context.
- No secret, token, code or verifier appears in any log, event, error or audit file in the tests.
- The store file is 0600 and refused to agent file tools and the ACP shell.
- Existing configs: no behaviour change; all current MCP tests pass unedited.
- nax-agent api snapshot, README and CHANGELOG `[Unreleased]` updated.
