# SPEC: MCP OAuth sign-in and refresh for embedding hosts in @nathapp/nax-agent

## Summary

Move nax's MCP OAuth machinery from `packages/nax/src/mcp/` into `@nathapp/nax-agent`, exported from the existing
`./mcp` entry, so an embedding host whose sign-in runs on its own web server can sign a server in, keep the session
in its own secret store, refresh it, and mint machine tokens with the same rules nax uses. The moved pieces are the
error-text guard `safeOAuthFetch`, the store-backed SDK provider (now over a host-supplied store), and the
client-credentials provider pinned to its issuer. Three host-level calls are new: a two-request web sign-in
(`beginMcpOAuthSignIn` returns the authorization URL and the state the host keeps; `finishMcpOAuthSignIn` redeems
the callback's code into a store entry), `refreshMcpOAuthSession` (refresh a stored session outside any
connection), and `mintMcpClientCredentialsToken`. nax keeps every public name and its file store, its CLI login and
its connection hook; its files become thin wrappers over the moved code and its existing tests stay unedited as the
proof that nothing changed.

## Motivation

nax 0.96.2 (#3142) built MCP OAuth into nax: `nax mcp login` (a loopback browser sign-in), the
`credentials-mcp.json` store, refresh on a 401, and `client_credentials`. Only the connection hook
(`McpAuthHook`), `McpAuthRequiredError` and the `oauth` config block were published; the provider, the store, the
guard and the refresh live in `packages/nax`, which is not a library. A host that runs nax-agent sessions on
headless workers and shows people a web app (a fleet server) cannot use nax's sign-in: its browser redirect lands on
its own server, in a second HTTP request, and its tokens belong in its own encrypted store, refreshed centrally so a
rotating refresh token is spent once. Re-implementing the guard and the provider in the host would mean a second
copy of security-sensitive rules (which error text may reach a log, which issuer a client secret may be sent to)
that drift apart. The web-tools move (`./web`, #3102) and the prompt/mention move (#3144) set the precedent:
host-neutral code moves down into nax-agent's public surface and nax keeps working through it.

## Design

### Placement

New modules in `packages/nax-agent/src/mcp/`, exported from `packages/nax-agent/src/mcp/index.ts` (the public
`@nathapp/nax-agent/mcp` entry, which already loads the MCP SDK and already exports `McpAuthHook` and
`McpAuthRequiredError`; no new package entry, so no packaging change). Moved code keeps its identifiers unless this
spec renames them; behaviour is unchanged.

| New nax-agent module | Moved from (packages/nax) | Public names |
|---|---|---|
| `src/mcp/oauth-guard.ts` | `src/mcp/oauth-guard.ts` | `safeOAuthFetch`, type `SafeOAuthFetchOptions` |
| `src/mcp/oauth-types.ts` | `src/mcp/oauth-store.ts` (the entry type only) | types `McpOAuthEntry`, `McpOAuthStore`, `McpOAuthPendingSignIn`; class `McpOAuthSignInError` |
| `src/mcp/oauth-provider.ts` | `src/mcp/oauth-provider.ts` | `createMcpOAuthProvider`, `McpOAuthProvider` (class), type `McpOAuthProviderOptions` |
| `src/mcp/oauth-machine.ts` | `src/mcp/oauth-hook.ts` (`machineProvider`, minus the environment read) | `createMcpClientCredentialsProvider`, `mintMcpClientCredentialsToken`, types `McpClientCredentialsOptions`, `McpMintedToken` |
| `src/mcp/oauth-web.ts` | new (built on the moved provider; mirrors `src/cli/mcp-login.ts` `runSignIn`, `redeemCode`, `commitSignIn`) | `beginMcpOAuthSignIn`, `finishMcpOAuthSignIn`, types `McpOAuthBeginInput`, `McpOAuthBegun`, `McpOAuthFinishInput` |
| `src/mcp/oauth-refresh.ts` | new (mirrors `oauth-hook.ts` `authorize` + `refreshStoredSession`) | `refreshMcpOAuthSession`, type `McpOAuthRefreshInput` |

`McpOAuthConfig` (already defined in `src/mcp/config-types.ts`) is also exported as a type from `./mcp`, since the
new signatures use it.

Stays in nax (host-specific): the file store (`credentials-mcp.json`, `readMcpOAuthEntry`, `writeMcpOAuthEntry`,
`deleteMcpOAuthEntry`, `mcpCredentialsPath`, `_oauthStoreDeps`), `nax mcp login` / `nax mcp logout`
(`src/cli/mcp-login.ts`, loopback listener, browser opening, `printableReason`), the connection hook
`createNaxMcpAuth` with its own refresh path and `mcpScopeDemand`, `carriesAuthorization`,
`OAUTH_CLIENT_NAME = "nax"`, `CONNECT_REDIRECT_URL`, and the "run nax mcp login <id>" wording.

### Store and entry (US-001)

```ts
/** One server's stored sign-in; `clientInformation` and `tokens` are the SDK's stored shapes as JSON. */
export interface McpOAuthEntry {
  readonly url: string;
  readonly issuer?: string;
  readonly clientInformation?: Record<string, unknown>;
  readonly redirectUri?: string;
  readonly tokens?: Record<string, unknown>;
  readonly savedAt: string;
}

/** A host's store for ONE server, already bound to the server's id and url. */
export interface McpOAuthStore {
  /** The current entry, or undefined when none (or when the stored url differs: the host decides). */
  read(): Promise<McpOAuthEntry | undefined>;
  /** Replace the entry. */
  write(entry: McpOAuthEntry): Promise<void>;
}

/** What `beginMcpOAuthSignIn` hands the host to keep until the callback; secret-grade (holds the PKCE verifier). */
export interface McpOAuthPendingSignIn {
  readonly serverUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly clientInformation?: Record<string, unknown>;
  /** The SDK's discovery state (authorization server url and metadata); the code exchange needs it. */
  readonly discoveryState: Record<string, unknown>;
}

/** A web sign-in that could not begin or finish. */
export class McpOAuthSignInError extends NaxError {
  constructor(message: string, readonly reason: "state_mismatch" | "begin_failed" | "exchange_refused");
  // NaxError code "MCP_OAUTH_SIGN_IN_FAILED"; context is always { stage: "mcp", reason }.
}
```

`McpOAuthSignInError` deliberately chains no `cause` (against `error-handling.md`'s default, by design): an SDK error
from a code exchange can carry request values, and the class exists to be safe to log and to show.

### Provider (US-002 connect mode and common options, US-003 login mode and resume)

`createMcpOAuthProvider(opts: McpOAuthProviderOptions): McpOAuthProvider` is today's `StoreOAuthProvider` with the
file store replaced by `opts.store`, and nax's naming made host options:

```ts
interface McpOAuthProviderCommon {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;          // clientId and scope are read from it
  readonly store: McpOAuthStore;
  readonly clientName: string;              // nax passes "nax"
  /** Appended to "needs sign-in" in every McpAuthRequiredError this provider raises; absent: "needs sign-in". */
  readonly signInHint?: string;             // nax passes "run nax mcp login <id>"
  /** Connect mode's advertised placeholder redirect URI; default "http://127.0.0.1/callback". */
  readonly placeholderRedirectUrl?: string;
  /** The clock for `savedAt` on every store write; default () => new Date(). */
  readonly now?: () => Date;
}
export type McpOAuthProviderOptions =
  | (McpOAuthProviderCommon & { readonly mode: "connect" })
  | (McpOAuthProviderCommon & {
      readonly mode: "login";
      readonly redirectUri: string;
      readonly onRedirect: (authorizationUrl: URL) => void | Promise<void>;
      /** A web sign-in's second request: the state, verifier, client and discovery begin produced. */
      readonly resume?: McpOAuthPendingSignIn;
    });
```

Behaviour is today's, per mode: `connect` reads and writes through the store and refuses registration and redirect
with `McpAuthRequiredError`; `login` keeps everything in memory. New: a `login` provider given `resume` returns
`resume.state` from `state()`, `resume.codeVerifier` from `codeVerifier()`, and `resume.discoveryState` from
`discoveryState()`. A `login` provider's `clientInformation()` precedence is: a client saved during this provider's
life, then `resume.clientInformation`, then the configured `oauth.clientId`, then the store's client only when the
store's `redirectUri` equals this login's. `ready()`, `redirectUrl`, `clientMetadata` (with `client_name` =
`opts.clientName`), `invalidateCredentials` and issuer stamping keep today's semantics. `codeVerifier()` with no
saved verifier and no `resume` throws `NaxError` code `MCP_OAUTH_NO_VERIFIER`, message
`no PKCE code verifier was saved for this flow`, context `{ stage: "mcp" }` (the moved provider has no server id).

### Web sign-in (US-004 begin, US-005 finish)

```ts
export interface McpOAuthBeginInput {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;         // grant must be authorization_code (or the block absent)
  readonly redirectUri: string;            // the host's own callback, e.g. https://host/api/mcp-oauth/callback
  readonly clientName: string;
  readonly fetch: typeof fetch;            // the host's own (address-guarded) fetch
  readonly signal?: AbortSignal;
  /** The host's current entry for this server, so a client registered for the same redirect URI is reused. */
  readonly entry?: McpOAuthEntry;
}
export interface McpOAuthBegun { readonly authorizationUrl: URL; readonly pending: McpOAuthPendingSignIn }
export function beginMcpOAuthSignIn(input: McpOAuthBeginInput): Promise<McpOAuthBegun>;

export interface McpOAuthFinishInput {
  readonly pending: McpOAuthPendingSignIn;
  readonly oauth?: McpOAuthConfig;
  readonly clientName: string;
  readonly callback: { readonly code?: string; readonly state?: string; readonly iss?: string; readonly error?: string };
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;               // savedAt; default () => new Date()
}
/** The entry to store: url, redirectUri, tokens, clientInformation, issuer, savedAt. The host writes it. */
export function finishMcpOAuthSignIn(input: McpOAuthFinishInput): Promise<McpOAuthEntry>;
```

`begin`: an `oauth.grant` of `client_credentials` rejects `McpOAuthSignInError` reason `begin_failed` before any
request. Otherwise it builds a `login` provider over an in-memory store seeded with `input.entry` (an `entry` whose
`url` differs from `serverUrl` is ignored, as if absent), whose
`onRedirect` captures the URL, and calls the SDK's
`auth(provider, { serverUrl, fetchFn: safeOAuthFetch(input.fetch, { signal }), scope })` (scope only when
`oauth.scope` is set). It resolves only when the SDK called `onRedirect`; then it returns the URL and `pending`
(the provider's state, its saved verifier, the client in use, its discovery state, serverUrl, redirectUri). Every
rejection of `auth()` and a flow that ends without `onRedirect` reject `McpOAuthSignInError` reason `begin_failed`.
Nothing is stored by begin. Begin's messages go through the same message helper as finish's (below).

`finish`, in order: an `oauth.grant` of `client_credentials` rejects reason `exchange_refused` before any request;
`callback.state` must equal `pending.state` (else reason `state_mismatch`, no request); a non-empty
`callback.error` rejects reason `exchange_refused`, no request (an empty `error` counts as absent); an absent or
empty `callback.code` rejects reason `exchange_refused`, no request; then it redeems with `auth(provider, { serverUrl: pending.serverUrl, authorizationCode: code, iss: callback.iss,
fetchFn: safeOAuthFetch(fetch, { signal }) })` on a `login` provider with an empty in-memory store, `redirectUri:
pending.redirectUri`, an `onRedirect` that throws, and `resume: pending`; every rejection of
that call (a refused code, an `iss` the SDK rejects, a token answer without `access_token`, a network failure)
rejects reason `exchange_refused`. On success it returns the entry; the issuer recorded is the discovery state's
authorization-server metadata `issuer`, else its authorization-server URL (today's `signInIssuer`). Messages:
C0/C1 control characters (`/[\u0000-\u001f\u007f-\u009f]/g`) are removed, and the code and the verifier are
replaced by `[redacted]` (today's `printableReason` rule, moved as a module-private helper). The SDK may still
re-attempt protected-resource discovery during the exchange when the discovery state lacks it, and it retries a
refused exchange once (today's behaviour).

### Refresh (US-006) and machine tokens (US-007)

```ts
export interface McpOAuthRefreshInput {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly entry: McpOAuthEntry;
  readonly clientName: string;
  readonly signInHint?: string;
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}
/** A new entry with the rotated tokens and savedAt; the input entry is never mutated. */
export function refreshMcpOAuthSession(input: McpOAuthRefreshInput): Promise<McpOAuthEntry>;

export interface McpClientCredentialsOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly issuer: string;                 // the pin: the secret is only ever sent to this issuer
  readonly scope?: string;
}
export function createMcpClientCredentialsProvider(opts: McpClientCredentialsOptions): ClientCredentialsProvider;
export interface McpMintedToken { readonly accessToken: string; readonly expiresAt?: Date }
export function mintMcpClientCredentialsToken(
  input: McpClientCredentialsOptions & { readonly serverUrl: string; readonly fetch: typeof fetch;
    readonly signal?: AbortSignal; readonly now?: () => Date },
): Promise<McpMintedToken>;
```

`refreshMcpOAuthSession`, in order: an `oauth.grant` of `client_credentials`, an `entry.url` different from
`serverUrl`, or an entry whose `tokens.refresh_token` is not a non-empty string rejects `McpAuthRequiredError`
"needs sign-in[: <hint>]" before any request. Otherwise it runs a `connect` provider (with `now`) over an in-memory
store seeded with `input.entry` through `auth(provider, { serverUrl, fetchFn: safeOAuthFetch(fetch, { signal }) })`
(awaiting the provider's `ready()` first, as today) and resolves the in-memory store's entry after the call. Any rejection of that call rejects `McpAuthRequiredError`
"needs sign-in[: <hint>]"; an `McpAuthRequiredError` the provider itself raised is rethrown unwrapped.
`createMcpClientCredentialsProvider` is today's `machineProvider` minus the environment read: an empty
`clientSecret` throws `McpAuthRequiredError` "needs sign-in: oauth client secret is empty".
`mintMcpClientCredentialsToken` runs `auth` with that provider through `safeOAuthFetch` and resolves its access
token, with `expiresAt` = `now()` + `expires_in` seconds when the token answer carries `expires_in`. An empty
secret rejects with the provider's `McpAuthRequiredError` before any request; every rejection of `auth()` (a
refused client, an issuer mismatch, a network failure) rejects `McpAuthRequiredError`
`needs sign-in: client credentials were refused`, with no `cause`.

### nax on the moved code (US-008)

- `packages/nax/src/mcp/oauth-guard.ts` re-exports `safeOAuthFetch` and `SafeOAuthFetchOptions` from
  `@nathapp/nax-agent/mcp`.
- `packages/nax/src/mcp/oauth-store.ts` keeps the file store; `McpOAuthEntry` becomes a re-export of the nax-agent
  type.
- `packages/nax/src/mcp/oauth-provider.ts`: `createStoreOAuthProvider(opts)` keeps its `MCP_OAUTH_NO_URL` refusal
  for a server with no `url`, then returns `createMcpOAuthProvider({ ...mode fields, serverUrl: opts.server.url,
  oauth: opts.server.oauth, store: <file store for opts.serverId bound to that url, via readMcpOAuthEntry /
  writeMcpOAuthEntry>, clientName: OAUTH_CLIENT_NAME, signInHint: "run nax mcp login <id>",
  placeholderRedirectUrl: CONNECT_REDIRECT_URL })`; `StoreOAuthProvider` is a type alias of `McpOAuthProvider`.
- `packages/nax/src/mcp/oauth-hook.ts`: `machineProvider` keeps both of its checks unchanged, before anything else
  (`MCP_OAUTH_INCOMPLETE` for a missing clientId/clientSecretEnv/issuer; `McpAuthRequiredError` "mcp server <id>:
  oauth.clientSecretEnv <VAR> is not set" with context `{ stage: "mcp", serverId }` for an unset or empty
  variable), then builds the provider with `createMcpClientCredentialsProvider`. Its interactive refresh path
  (`authorize`, `refreshStoredSession`) stays as is, now running on the wrapped provider.
- `src/cli/mcp-login.ts` is unchanged (it reaches the moved code through the wrappers).

### Imports inside nax-agent

The moved code imports nothing from packages/nax: `NaxError` from `#src/infra/nax-error`, `McpAuthRequiredError`
from `#src/mcp/errors`, `McpOAuthConfig` from `#src/mcp/config-types`, the SDK from `@modelcontextprotocol/client`
(already a nax-agent dependency). `test/unit/mcp/entry-isolation.test.ts` keeps holding: the root entry never
reaches `src/mcp/`, and `./mcp-config` never reaches the SDK (the new modules are reached only from
`src/mcp/index.ts`).

### Test fixture (US-001)

`packages/nax/test/helpers/fake-oauth-server.ts` is copied to `packages/nax-agent/test/helpers/fake-oauth-server.ts` (nax's copy stays: four unedited nax tests import it)
(its `McpOAuthEntry` import becomes `#src/mcp/oauth-types`), with these additions, all defaulting to today's
behaviour: option `omitExpiresIn` (token answers carry no `expires_in`); option `tokenAnswerWithoutAccessToken`
(the `authorization_code` grant answers 200 with a body that has `token_type` but no `access_token`); option
`rejectRegistration` (`POST /register` answers 400
`{"error":"invalid_client_metadata","error_description":"rejected secret-reg-1"}`); the recorded
`FakeOAuthTokenRequest` gains `code_verifier` and `refresh_token`; and the server exposes `issuedAccessTokens()`
returning the access tokens it has issued, in order.

### Integration

Read (unchanged): the SDK's `auth`, `ClientCredentialsProvider`, `OAuthClientProvider`,
`StoredOAuthClientInformation`, `StoredOAuthTokens`, `OAuthDiscoveryState`; `McpAuthRequiredError`;
`McpOAuthConfig`; `NaxError`.

Changed. The baselines locate the code only; the targets are the interface to implement.
- `packages/nax-agent/src/mcp/index.ts` — Baseline: exports connection, config, lock, pool, prompt, mention and
  provider names. Target: also exports every public name in the Placement table and the `McpOAuthConfig` type.
- `packages/nax/src/mcp/oauth-provider.ts` — Baseline: defines `StoreOAuthProvider` over the file store. Target: a
  wrapper over `createMcpOAuthProvider` as in "nax on the moved code".
- `packages/nax/src/mcp/oauth-guard.ts` — Baseline: defines `safeOAuthFetch`. Target: re-exports it.
- `packages/nax/src/mcp/oauth-hook.ts` — Baseline: `machineProvider` constructs `ClientCredentialsProvider`.
  Target: its checks unchanged, then `createMcpClientCredentialsProvider`.
- `packages/nax/src/mcp/oauth-store.ts` — Baseline: declares `McpOAuthEntry`. Target: re-exports it.

### Failure Handling

| Case | Behaviour |
|---|---|
| begin or finish given `oauth.grant` `client_credentials` | rejects `McpOAuthSignInError` (`begin_failed` / `exchange_refused`), no request |
| begin: discovery, registration or authorization start fails, or no redirect | rejects `McpOAuthSignInError` reason `begin_failed` |
| finish: `callback.state` differs from `pending.state` or is absent | rejects reason `state_mismatch`, no request |
| finish: callback carries `error` | rejects reason `exchange_refused`, no request; message names the error, control characters removed |
| finish: no `callback.code` | rejects reason `exchange_refused`, no request |
| finish: the exchange is refused, `iss` rejected, the answer has no access token, or the network fails | rejects reason `exchange_refused`; message carries `[redacted]` in place of the code and verifier |
| any call: the authorization server answers an OAuth error document | the SDK sees only `{"error":"<code>"}` (the guard) |
| refresh: `client_credentials` grant, entry url differs, or no refresh token | rejects `McpAuthRequiredError`, no request |
| refresh: refused or network failure | rejects `McpAuthRequiredError` "needs sign-in[: <hint>]" |
| mint: empty client secret | rejects `McpAuthRequiredError` before any request |
| mint: refused, issuer differs from `issuer`, or network failure | rejects `McpAuthRequiredError` "needs sign-in: client credentials were refused"; no token request carries the secret to another issuer |
| connect-mode provider asked to register or redirect | rejects `McpAuthRequiredError` (today's behaviour) |

## Out of Scope

- Any change to nax's file store, `nax mcp login`, `nax mcp logout`, the loopback listener, `createNaxMcpAuth` (including its own interactive refresh path, which keeps running on the wrapped provider rather than calling `refreshMcpOAuthSession`), `mcpScopeDemand` or the "run nax mcp login" wording; nax's behaviour is unchanged.
- Rebuilding `nax mcp login` on `beginMcpOAuthSignIn` / `finishMcpOAuthSignIn`; it keeps its own flow through the wrapped provider.
- A new package entry: everything is exported from the existing `./mcp` entry.
- Storing pending sign-ins, single use and expiry of a pending sign-in, binding a pending sign-in to the person who began it, and serialising refreshes of one session across processes: these are the host's (nax-agent returns values and never persists them).
- Chaining a `cause` on `McpOAuthSignInError` or on the `McpAuthRequiredError` that refresh and mint raise: deliberately none (against `error-handling.md`'s default), because an SDK error from an OAuth exchange can carry request values; the message and the fixed reason are the whole diagnostic.
- Abort behaviour beyond the guard: `signal` is only threaded into `safeOAuthFetch`; no AC pins an abort of begin, finish, refresh or mint.
- A constant-time comparison of the callback `state`: the state is single-use and host-bound; finish compares it with plain equality.
- Token revocation at the authorization server, token introspection, and per-person sign-in.
- An address guard on the requests begin, finish, refresh and mint make; the host supplies a guarded `fetch`.
- A `resourceMetadataUrl` input on `refreshMcpOAuthSession` (a 401 challenge value only a connection has).
- Any change outside packages/nax-agent and packages/nax (the ACP package, koda, the website).
- Releasing or versioning packages; the changelog entry goes under an `## [Unreleased]` heading only.
- Editing any existing test under packages/nax/test; they must pass unedited. Existing tests under packages/nax-agent/test may change only where a story's Modifies names them.

## Stories

1. **US-001: OAuth guard, entry and store types, and the fake OAuth server in nax-agent** — `Workdir: packages/nax-agent` — No dependencies.
   `safeOAuthFetch` moved in; `McpOAuthEntry`, `McpOAuthStore`, `McpOAuthPendingSignIn`, `McpOAuthSignInError`
   added; `McpOAuthConfig` type-exported; the fake OAuth server copied in with its new options.
2. **US-002: connect-mode OAuth provider over a host store** — `Workdir: packages/nax-agent` — Depends on US-001.
   `createMcpOAuthProvider` in `connect` mode with `clientName`, `signInHint`, `placeholderRedirectUrl`, `now`.
3. **US-003: login-mode provider and resume** — `Workdir: packages/nax-agent` — Depends on US-002.
   `login` mode, client precedence and `resume`.
4. **US-004: begin a web sign-in** — `Workdir: packages/nax-agent` — Depends on US-003.
   `beginMcpOAuthSignIn`.
5. **US-005: finish a web sign-in** — `Workdir: packages/nax-agent` — Depends on US-004.
   `finishMcpOAuthSignIn`.
6. **US-006: refresh outside a connection** — `Workdir: packages/nax-agent` — Depends on US-002.
   `refreshMcpOAuthSession`.
7. **US-007: client-credentials tokens** — `Workdir: packages/nax-agent` — Depends on US-002.
   `createMcpClientCredentialsProvider`, `mintMcpClientCredentialsToken`.
8. **US-008: nax on the nax-agent OAuth code** — `Workdir: packages/nax` — Depends on US-003, US-007.
   nax's guard, entry type, provider and machine provider become wrappers; existing tests unedited.
9. **US-009: docs and changelog** — `Workdir: packages/nax-agent` — Depends on US-005, US-006, US-007.
   **No-test:** README and CHANGELOG prose only.

Nine stories, one capability (the moved OAuth rules plus the host calls built on them, used by nax): the split
follows modules, packages and the AC gate, not independent features. Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax/src/mcp/oauth-guard.ts` — the code to move
- `packages/nax/test/unit/mcp/oauth-guard.test.ts` — the behaviour the moved guard keeps
- `packages/nax/src/mcp/oauth-store.ts` — `McpOAuthEntry` shape
- `packages/nax/test/helpers/fake-oauth-server.ts` — the fixture to copy (nax's copy stays: four unedited nax tests import it)
- `packages/nax-agent/src/mcp/index.ts` — the entry to export from

**US-002**
- `packages/nax/src/mcp/oauth-provider.ts` — the code to move (connect mode)
- `packages/nax/test/unit/mcp/oauth-provider.test.ts` — the behaviour the moved provider keeps
- `packages/nax-agent/src/mcp/errors.ts` — `McpAuthRequiredError`
- `packages/nax-agent/src/mcp/config-types.ts` — `McpOAuthConfig`

**US-003**
- `packages/nax/src/mcp/oauth-provider.ts` — login mode, `#client`, `state()`
- `packages/nax/test/unit/mcp/oauth-provider.test.ts` — login behaviour to keep
- `packages/nax-agent/src/mcp/oauth-provider.ts` — created by US-002; this story adds login mode and `resume` to it

**US-004**
- `packages/nax/src/cli/mcp-login.ts` — `runSignIn`: the steps begin performs
- `packages/nax/test/integration/cli/mcp-login.test.ts` — the end-to-end shape of a sign-in against the fake server
- `packages/nax-agent/src/mcp/oauth-provider.ts` — created by US-002 and US-003, used here
- `packages/nax-agent/src/mcp/oauth-guard.ts` — created by US-001, used here

**US-005**
- `packages/nax/src/cli/mcp-login.ts` — `redeemCode`, `commitSignIn`, `signInIssuer`, `printableReason`, `CONTROL_CHARS`, `REDACTED`
- `packages/nax/test/integration/cli/mcp-login-failures.test.ts` — refusal behaviour to keep
- `packages/nax-agent/src/mcp/oauth-web.ts` — created by US-004; this story adds `finishMcpOAuthSignIn` to it

**US-006**
- `packages/nax/src/mcp/oauth-hook.ts` — `authorize`, `refreshStoredSession`
- `packages/nax/test/integration/mcp/oauth-connect.test.ts` — refresh behaviour to keep
- `packages/nax-agent/src/mcp/oauth-provider.ts` — created by US-002, used here
- `packages/nax-agent/src/mcp/oauth-guard.ts` — created by US-001, used here

**US-007**
- `packages/nax/src/mcp/oauth-hook.ts` — `machineProvider`, `machineAuth`
- `packages/nax/test/integration/mcp/oauth-machine.test.ts` — machine sign-in behaviour to keep
- `packages/nax-agent/src/mcp/oauth-guard.ts` — created by US-001, used here

**US-008**
- `packages/nax/src/mcp/oauth-provider.ts` — becomes the wrapper
- `packages/nax/src/mcp/oauth-guard.ts` — becomes a re-export
- `packages/nax/src/mcp/oauth-hook.ts` — `machineProvider`
- `packages/nax/src/mcp/oauth-store.ts` — the file store the wrapper binds
- `packages/nax/test/integration/mcp/oauth-machine.test.ts` — pins the unchanged environment messages

**US-009**
- `packages/nax-agent/README.md` — the MCP section to extend
- `packages/nax-agent/CHANGELOG.md` — gains an `## [Unreleased]` heading above `## [0.96.3]`

### Creates

**US-001**
- `packages/nax-agent/src/mcp/oauth-guard.ts`
- `packages/nax-agent/src/mcp/oauth-types.ts`
- `packages/nax-agent/test/helpers/fake-oauth-server.ts`
- `packages/nax-agent/test/unit/mcp/oauth-guard.test.ts`
- `packages/nax-agent/test/unit/mcp/oauth-types.test.ts`
- `packages/nax-agent/test/unit/helpers/fake-oauth-server.test.ts`

**US-002**
- `packages/nax-agent/src/mcp/oauth-provider.ts`
- `packages/nax-agent/test/unit/mcp/oauth-provider-connect.test.ts`

**US-003**
- `packages/nax-agent/test/unit/mcp/oauth-provider-login.test.ts`

**US-004**
- `packages/nax-agent/src/mcp/oauth-web.ts`
- `packages/nax-agent/test/integration/mcp/oauth-web-begin.test.ts`

**US-005**
- `packages/nax-agent/test/integration/mcp/oauth-web-finish.test.ts`

**US-006**
- `packages/nax-agent/src/mcp/oauth-refresh.ts`
- `packages/nax-agent/test/integration/mcp/oauth-refresh.test.ts`

**US-007**
- `packages/nax-agent/src/mcp/oauth-machine.ts`
- `packages/nax-agent/test/integration/mcp/oauth-machine.test.ts`

**US-008**
- `packages/nax/test/unit/mcp/oauth-provider-delegation.test.ts`

**US-009**
None.

### Modifies

**US-001**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `McpOAuthSignInError` and `safeOAuthFetch`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-001 names and the `McpOAuthConfig` type (regenerate with `bun run api:update`).

**US-002**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `McpOAuthProvider` and `createMcpOAuthProvider`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-002 names (regenerate with `bun run api:update`).

**US-003**
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the login-mode option fields (regenerate with `bun run api:update`).

**US-004**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `beginMcpOAuthSignIn`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-004 names (regenerate with `bun run api:update`).

**US-005**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `finishMcpOAuthSignIn`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-005 names (regenerate with `bun run api:update`).

**US-006**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `refreshMcpOAuthSession`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-006 names (regenerate with `bun run api:update`).

**US-007**
- `packages/nax-agent/test/unit/mcp/public.test.ts` — the exact mcp entry export list gains `createMcpClientCredentialsProvider` and `mintMcpClientCredentialsToken`; the invariant stays "exactly these runtime names, no `_` seam".
- `packages/nax-agent/api/nax-agent.api.txt` — the API snapshot gains the US-007 names (regenerate with `bun run api:update`).

**US-008**
None. Every existing packages/nax test passes unedited; the wrappers keep every name, message and behaviour.

**US-009**
None. README and CHANGELOG are listed under Context Files and are this story's whole output.

### Seams

- US-008 consumes US-002/US-003's `createMcpOAuthProvider` (nax's `createStoreOAuthProvider` returns its provider),
  pinned by US-008's instance AC; and US-007's `createMcpClientCredentialsProvider` (nax's machine hook builds its
  provider with it). The machine wiring has no delegation test (module mocking is banned by the rule store); it
  is pinned only by behaviour, through the unedited `packages/nax/test/integration/mcp/oauth-machine.test.ts`.
- US-004 and US-005 consume US-001's guard: pinned by begin's `rejectRegistration` AC and finish's
  `echoTokenError` AC (an error description never reaches the message). US-006 and US-007 pin it through a spied
  `console.warn` and the rejection message never carrying the refresh token or the client secret.

## Acceptance Criteria

### US-001 — OAuth guard, entry and store types, and the fake OAuth server in nax-agent

- `[unit]` `safeOAuthFetch` is importable from `@nathapp/nax-agent/mcp` and, given a base fetch answering status 400 with body `{"error":"invalid_grant","error_description":"refresh token rt-SECRET is wrong"}`, the response it returns has body `{"error":"invalid_grant"}`.
- `[unit]` `safeOAuthFetch` given a base fetch answering status 200 with body `{"error":"invalid_client","error_description":"secret s-1"}` returns a response whose body is `{"error":"invalid_client"}`.
- `[unit]` `safeOAuthFetch` given a base fetch answering status 500 with the non-JSON body `oops s-1` returns a response whose body is `{"error":"server_error"}`.
- `[unit]` `safeOAuthFetch` given a base fetch answering status 200 with body `{"access_token":"at","token_type":"Bearer"}` returns a response whose body is that same text.
- `[unit]` a request made through `safeOAuthFetch(base, { signal })` whose `signal` is already aborted reaches `base` with an `init.signal` that is aborted.
- `[unit]` `new McpOAuthSignInError("m", "state_mismatch")`, imported from `@nathapp/nax-agent/mcp`, is an instance of `NaxError` with `code` `MCP_OAUTH_SIGN_IN_FAILED`, `reason` `state_mismatch` and context `{ stage: "mcp", reason: "state_mismatch" }`.
- `[unit]` a function declared to take an `McpOAuthStore` and return its `read()` result, given an object whose `read` resolves an `McpOAuthEntry` with `url` `https://x.test/mcp`, resolves that entry (both types imported from `@nathapp/nax-agent/mcp`).
- `[unit]` the fake OAuth server, started with default options, answers `GET /.well-known/oauth-authorization-server` with status 200 and a JSON document whose `issuer` equals its own origin.
- `[unit]` the fake OAuth server started with `omitExpiresIn: true` issues, for a `client_credentials` grant from a pre-registered client, a token answer with no `expires_in` member.
- `[unit]` the fake OAuth server started with `rejectRegistration: true` answers `POST /register` with status 400 and an `error` of `invalid_client_metadata`.
- `[unit]` after the fake OAuth server issues a token for a `client_credentials` grant, `issuedAccessTokens()` returns an array whose last element is that answer's `access_token`.

### US-002 — connect-mode OAuth provider over a host store

- `[unit]` `createMcpOAuthProvider({ mode: "connect", serverUrl, store, clientName: "koda" })` returns a provider whose `clientMetadata.client_name` is `koda`.
- `[unit]` a `connect` provider over a store whose `read` resolves an entry with `tokens` `{access_token:"at-1",refresh_token:"rt-1",token_type:"Bearer"}` resolves `tokens()` to that object.
- `[unit]` a `connect` provider's `saveTokens(t)` calls the store's `write` exactly once.
- `[unit]` the entry that `saveTokens(t)` writes has `tokens` equal to `t` and `url` equal to `serverUrl`.
- `[unit]` the entry that `saveTokens(t)` writes carries forward the stored entry's `clientInformation`.
- `[unit]` the entry that `saveTokens(t)` writes has `savedAt` equal to the ISO string of the date `now()` returns when `now` is given.
- `[unit]` a `connect` provider's `saveClientInformation` with a `client_id` different from the store's rejects with `McpAuthRequiredError` whose message is `needs sign-in: run x` when `signInHint` is `run x`.
- `[unit]` the same refusal on a provider without `signInHint` has the message `needs sign-in`.
- `[unit]` a `connect` provider's `redirectToAuthorization(url)` rejects with `McpAuthRequiredError`.
- `[unit]` a `connect` provider's `redirectUrl`, after `ready()`, is the store entry's `redirectUri` when the entry has one.
- `[unit]` a `connect` provider whose store entry has no `redirectUri` reports `redirectUrl` equal to `placeholderRedirectUrl` when that option is set.
- `[unit]` a `connect` provider whose store entry has no `redirectUri` and no `placeholderRedirectUrl` option reports `redirectUrl` `http://127.0.0.1/callback`.
- `[unit]` a `connect` provider returns two different `state()` values on two calls.
- `[unit]` a provider with `oauth.clientId` `cfg-1` resolves `clientInformation()` to an object with `client_id` `cfg-1`, and after `ready()` the store's `read` is not called again.
- `[unit]` after `invalidateCredentials("client")` a `connect` provider resolves `clientInformation()` to `undefined`.
- `[unit]` after `invalidateCredentials("client")` a `connect` provider resolves `tokens()` to `undefined`.
- `[unit]` `invalidateCredentials("client")` on a `connect` provider never calls the store's `write`.
- `[unit]` `codeVerifier()` on a `connect` provider with no saved verifier throws a `NaxError` with code `MCP_OAUTH_NO_VERIFIER`.

### US-003 — login-mode provider and resume

- `[unit]` a `login` provider with `redirectUri` R over a store whose entry has `redirectUri` R and `clientInformation` `{client_id:"c-1"}` resolves `clientInformation()` to an object with `client_id` `c-1`.
- `[unit]` a `login` provider with `redirectUri` R over a store whose entry has a `redirectUri` other than R resolves `clientInformation()` to `undefined`.
- `[unit]` a `login` provider's `saveTokens` never calls the store's `write`.
- `[unit]` a `login` provider's `saveClientInformation` never calls the store's `write`.
- `[unit]` after `saveTokens(t)` a `login` provider resolves `tokens()` to `t`.
- `[unit]` a `login` provider's `redirectToAuthorization(url)` calls `onRedirect` with `url`.
- `[unit]` a `login` provider without `resume` returns the same `state()` value on two calls.
- `[unit]` a `login` provider's `state()` without `resume` is a base64url string of 43 characters.
- `[unit]` a `login` provider given `resume` with `state` `s-1` returns `s-1` from `state()`.
- `[unit]` a `login` provider given `resume` with `codeVerifier` `v-1` returns `v-1` from `codeVerifier()`.
- `[unit]` a `login` provider given `resume` with `discoveryState` D resolves `discoveryState()` to D.
- `[unit]` a `login` provider given `resume` with `clientInformation` `{client_id:"c-9"}` and an `oauth.clientId` of `cfg-1` resolves `clientInformation()` to an object with `client_id` `c-9`.
- `[unit]` a `login` provider that saved client `{client_id:"c-new"}` during its life and was given `resume` with `clientInformation` `{client_id:"c-9"}` resolves `clientInformation()` to an object with `client_id` `c-new`.
- `[unit]` a `login` provider's `clientMetadata.redirect_uris` is `[R]` for its `redirectUri` R.

### US-004 — begin a web sign-in

- `[integration]` against the fake OAuth server, `beginMcpOAuthSignIn` with no `oauth.clientId` and `redirectUri` `https://host.test/cb` registers one client whose `redirect_uris` are `["https://host.test/cb"]`.
- `[integration]` the client that begin registers has `client_name` equal to the given `clientName`.
- `[integration]` the `authorizationUrl` begin resolves points at the fake server's `/authorize` path.
- `[integration]` the `authorizationUrl` begin resolves carries the query parameter `redirect_uri` `https://host.test/cb`.
- `[integration]` the `authorizationUrl` begin resolves carries `code_challenge_method` `S256`.
- `[integration]` the `authorizationUrl` begin resolves carries a `state` equal to `pending.state`.
- `[integration]` the `pending` begin resolves has a non-empty `codeVerifier`, `serverUrl` equal to the given server url and `redirectUri` `https://host.test/cb`.
- `[integration]` the `pending` begin resolves has a `discoveryState` whose authorization server url has the same origin as the fake server.
- `[integration]` begin given `entry` whose `redirectUri` is `https://host.test/cb` and whose `clientInformation` is a client the fake server registered makes no `POST /register` request.
- `[integration]` begin with `oauth.scope` `read write` resolves an `authorizationUrl` whose `scope` query parameter is `read write`.
- `[integration]` every request the fake server receives during begin was made through the supplied `fetch` (a spy wrapping the global fetch records the same number of requests the fake server recorded).
- `[integration]` begin against the fake server started with `rejectRegistration: true` rejects with `McpOAuthSignInError` reason `begin_failed` whose message does not include `secret-reg-1`.
- `[unit]` begin with `oauth.grant` `client_credentials` rejects with `McpOAuthSignInError` reason `begin_failed` and the supplied `fetch` is never called.
- `[unit]` begin whose supplied `fetch` rejects every request with a network error rejects with `McpOAuthSignInError` reason `begin_failed`.

### US-005 — finish a web sign-in

- `[integration]` following begin's authorization URL to the fake server's auto-approving `/authorize` and passing the redirected `code` and `state` to `finishMcpOAuthSignIn` with that `pending` resolves an entry whose `tokens.access_token` is the last element of the fake server's `issuedAccessTokens()`.
- `[integration]` the entry finish resolves has `redirectUri` `https://host.test/cb` and `url` equal to the server url.
- `[integration]` the entry finish resolves has `issuer` equal to the fake server's issuer.
- `[integration]` the entry finish resolves has `clientInformation.client_id` equal to the client begin registered.
- `[integration]` the entry finish resolves has `savedAt` equal to the ISO string of the date `now()` returns when `now` is given.
- `[integration]` the `authorization_code` token request the fake server records during finish carries `code_verifier` equal to `pending.codeVerifier`.
- `[unit]` finish with `callback.state` `other` rejects with `McpOAuthSignInError` reason `state_mismatch` and the supplied `fetch` is never called.
- `[unit]` finish with no `callback.state` rejects with `McpOAuthSignInError` reason `state_mismatch` whose `cause` is undefined.
- `[unit]` finish with a matching state and `callback.error` `access_denied` rejects with `McpOAuthSignInError` reason `exchange_refused` whose message includes `access_denied`, and the supplied `fetch` is never called.
- `[unit]` finish with a matching state and `callback.code` `""` rejects with `McpOAuthSignInError` reason `exchange_refused` and the supplied `fetch` is never called.
- `[unit]` finish whose `callback.error` is `x\u001b[2Jy` rejects with a message that includes `x[2Jy` and no U+001B character.
- `[integration]` finish against the fake server started with `rejectCodeExchange: true` and `echoTokenError: true` rejects with `McpOAuthSignInError` reason `exchange_refused` whose message includes neither the code nor `pending.codeVerifier`.
- `[integration]` finish against the fake server started with `tokenAnswerWithoutAccessToken: true` rejects with `McpOAuthSignInError` reason `exchange_refused`.
- `[integration]` finish whose `callback.iss` is `https://evil.test` while the fake server's issuer differs rejects with `McpOAuthSignInError` reason `exchange_refused`, and the fake server records no `authorization_code` token request.
- `[unit]` finish with `oauth.grant` `client_credentials` rejects with `McpOAuthSignInError` reason `exchange_refused`.

### US-006 — refresh outside a connection

- `[integration]` `refreshMcpOAuthSession` given an entry whose `refresh_token` the fake server accepts resolves an entry whose `tokens.access_token` is the last element of the fake server's `issuedAccessTokens()`.
- `[integration]` the entry refresh resolves has a `tokens.refresh_token` different from the input entry's (the fake server rotates it).
- `[integration]` the entry refresh resolves has `clientInformation` and `redirectUri` equal to the input entry's.
- `[integration]` the entry refresh resolves has `savedAt` equal to the ISO string of the date `now()` returns when `now` is given.
- `[integration]` after a successful refresh the input `entry` object still holds its original `tokens`.
- `[integration]` refresh against the fake server started with `rejectRefresh: true` rejects with `McpAuthRequiredError` whose message is `needs sign-in: run x` when `signInHint` is `run x`.
- `[integration]` refresh against the fake server started with `rejectRefresh: true` and `echoTokenError: true` writes no `console.warn` line that includes the input entry's refresh token, and its rejection message does not include it either.
- `[unit]` refresh given an entry whose tokens have no `refresh_token` rejects with `McpAuthRequiredError` and the supplied `fetch` is never called.
- `[unit]` refresh given an entry with no `tokens` rejects with `McpAuthRequiredError`.
- `[unit]` refresh given an entry whose `url` differs from `serverUrl` rejects with `McpAuthRequiredError`.
- `[unit]` refresh with `oauth.grant` `client_credentials` rejects with `McpAuthRequiredError`.
- `[unit]` refresh whose supplied `fetch` rejects every request with a network error rejects with `McpAuthRequiredError`.

### US-007 — client-credentials tokens

- `[unit]` `createMcpClientCredentialsProvider({ clientId: "m-1", clientSecret: "", issuer })` throws `McpAuthRequiredError` whose message is `needs sign-in: oauth client secret is empty`.
- `[unit]` `mintMcpClientCredentialsToken` with an empty `clientSecret` rejects with `McpAuthRequiredError` and the supplied `fetch` is never called.
- `[integration]` `mintMcpClientCredentialsToken` for client `m-1` pre-registered on the fake server resolves `accessToken` equal to the last element of the fake server's `issuedAccessTokens()`.
- `[integration]` mint with `now` fixed at T against the fake server with default options resolves `expiresAt` equal to T plus 3600 seconds.
- `[integration]` mint against the fake server started with `omitExpiresIn: true` resolves a result with no `expiresAt`.
- `[integration]` mint with an `issuer` different from the fake server's issuer rejects with `McpAuthRequiredError`, and the fake server records no token request carrying the client secret.
- `[integration]` mint whose client secret the fake server does not accept, against the fake server started with `echoTokenError: true`, rejects with `McpAuthRequiredError` whose message includes neither that secret nor the fake server's error description.

### US-008 — nax on the nax-agent OAuth code

- `[unit]` nax's `createStoreOAuthProvider({ mode: "connect", serverId: "s", server })` from `@/mcp` returns an instance of `McpOAuthProvider` from `@nathapp/nax-agent/mcp`.
- `[unit]` nax's `safeOAuthFetch` from `@/mcp/oauth-guard` is the same function object as `safeOAuthFetch` from `@nathapp/nax-agent/mcp`.
- `[unit]` a nax `login` provider from `createStoreOAuthProvider` reports `clientMetadata.client_name` `nax`.

### US-009 — docs and changelog

**No-test:** README and CHANGELOG prose only.

- `[review]` `packages/nax-agent/README.md` has a section on MCP OAuth for hosts that names `beginMcpOAuthSignIn`, `finishMcpOAuthSignIn`, `refreshMcpOAuthSession`, `mintMcpClientCredentialsToken`, `createMcpOAuthProvider` and `safeOAuthFetch`, and states that the host stores the pending sign-in and the entry, and serialises refreshes of one session.
- `[review]` `packages/nax-agent/CHANGELOG.md` has a new `## [Unreleased]` heading above `## [0.96.3]` whose `### Added` lists the MCP OAuth names exported from `@nathapp/nax-agent/mcp`.
