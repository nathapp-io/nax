# @nathapp/nax-agent

nax's native coding agent as a package: the session contract, the native session adapter and its turn loop over `@nathapp/nax-ai`, the tool set, permission resolution, the OS sandbox, command-safety and cost accounting.

> **Pre-1.0.** Until `1.0` the API of `.` may change in any minor release. Pin an exact version.

## Install

```bash
npm install @nathapp/nax-agent
```

Requires **Node.js >= 22.19.0**. The package is ESM only and ships no Bun code: it runs on Node, and on Bun, with the default runtime.

## Entry points

- **`@nathapp/nax-agent`** is the supported entry. Every export is named, and none starts with `_`. Its exact names are pinned in [`api/nax-agent.api.txt`](api/nax-agent.api.txt), which CI compares with the built declarations.
- **`@nathapp/nax-agent/internal`** is **nax-only and outside semver.** nax bundles this package and reaches below the public entry for shared helpers, `NaxError`, deep modules and the `_*Deps` test seams. Names, shapes and behaviour there can change in any release, patch included, and a change there is not a breaking change. Do not import it from another project.
- **`@nathapp/nax-agent/mcp`** — the shared MCP connection layer; see below.
- **`@nathapp/nax-agent/web`** — web search and fetch for a native session; see [Web tools](#web-tools-nathappnax-agentweb).
- **`@nathapp/nax-agent/credentials`**, **`/runtime`** and **`/redact`** are light entries; see [Light entries](#light-entries).

## Process-wide slots

The host installs these once, near startup. They are module-level, so they apply to everything in the process.

| Slot | Install | When unset |
|:-----|:--------|:-----------|
| Logger | `setAgentLogger(logger)` (`null` clears) | Logging is silent: `getLogger()` is a no-op logger and `getSafeLogger()` is `null`. |
| Credentials | `configureCredentials({ configDir, readAuthConfig })` | The first credential read throws `NaxError` with code `CREDENTIALS_NOT_CONFIGURED`. There is no default config directory. |
| Runtime | `setAgentRuntime(runtime)` (`null` clears) | `getAgentRuntime()` returns `nodeRuntime`, built on `node:child_process` and `node:fs`. |

`AgentRuntime` is the process and glob contract (`spawn`, `glob`, `globSync`). The Node default is complete; install your own only to change how the agent spawns processes or expands globs.

## Light entries

The root entry loads the whole agent: sessions, tools, the sandbox and the provider client. A process that is mostly idle, such as a daemon that creates a session only when a job arrives, can install the slots and redact its logs without that cost:

| Entry | Exports |
|:------|:--------|
| `@nathapp/nax-agent/credentials` | `configureCredentials`, types `CredentialsConfig`, `CredentialAuthConfig` |
| `@nathapp/nax-agent/runtime` | `getAgentRuntime`, `setAgentRuntime`, `nodeRuntime`, the `AgentRuntime` types |
| `@nathapp/nax-agent/redact` | `redactSecrets`, `capStrings` |

```ts
import { configureCredentials } from "@nathapp/nax-agent/credentials";
import { redactSecrets } from "@nathapp/nax-agent/redact";

configureCredentials({ configDir, readAuthConfig });

// Later, only when a session is needed:
const { createAgentSession } = await import("@nathapp/nax-agent");
```

These are the same functions and the same slots the root entry exports, so what you install through a light entry is what a later session reads. Each light entry loads a handful of small modules and no dependency. Measured on Bun 1.4.5 (macOS arm64), importing all three adds about 4 MiB of resident memory, against about 26 MiB for the root entry.

## Ports the host supplies

Three pieces of host knowledge are passed in as data or functions, because the package cannot know them. Their behaviour when you omit them differs, so check each one.

- **`runDeclaredCommand`** runs a command your project declared (a test or lint command), never one the model wrote. If you do not supply it, the `RunCommand` tool answers `exit 1` with "no declared-command runner is configured for this session" and starts no process. It fails closed. `createAgentSession` does not accept a runner yet: `hostPorts.runDeclaredCommand` throws `AGENT_SESSION_INVALID_OPTIONS`, so a session's `RunCommand` always refuses.
- **`ProtectedPathsPolicy`** (`hostPorts.protectedPaths` on the facade) names the paths you own and want kept away from the agent: git pathspecs the Git tool excludes from its default view, gitignore patterns `GitCommit` refuses to stage, the project state directory, the credential directory and the trust-store file the sandbox protects. If you do not supply it, the Git tool excludes nothing from its default view, and `GitCommit` fails closed: it refuses every path and stages nothing until the policy supplies a non-empty `gitIgnorePatterns` (an empty list refuses the same way). Supply it whenever the agent works in a directory that holds files you own. Building a sandboxed session requires it.
- **`commandInterceptor`** (`hostPorts.commandInterceptor` on the facade) may rewrite a command before it runs (for example to prefix a wrapper binary). Rewrites are validated: an argv rewrite may only prefix the original argv with the provider's own binary, and a shell rewrite goes through the same narrowing. If you do not supply one, commands run unchanged. An interceptor that throws, or returns a rewrite that fails validation, is treated as a decline, and the original command runs.

## Repository instructions

Native sessions load repository-local instructions from the session workdir. In each directory, `AGENTS.override.md` takes precedence over `AGENTS.md`, with `CLAUDE.md` as a fallback. The native adapter's `OpenSessionOpts.instructionDirectories` adds package scopes relative to that workdir; a monorepo session can supply `["apps/api", "packages/client"]` to load each root-to-package chain. `OpenSessionOpts.instructionFileName` selects another Markdown basename, such as `TEAM.md`. A custom name loads only that filename in each directory, with no override or legacy fallback. Names must be nonhidden Markdown basenames without path separators, colon or control characters. More specific directory instructions override ancestor instructions within their scope. Other packages are discovered when authorized file tools enter them.

Local Markdown `@path.md` imports are deduplicated and bounded. Discovery stays inside the active checkout and respects protected paths and denied paths. Each session retains its own instructions outside compactable message history; transcripts record source paths, scopes and hashes. Resume reloads the applicable files from disk using the filename supplied again in the session options. ACP sessions use their CLI's instruction discovery.

## Conversational sessions

`createAgentSession` gives an embedder (for example a long-running Node service) a multi-turn chat with a person in the loop. Events stream, tools come from the embedder, history lives in a store the embedder supplies, and a turn can be cancelled or answered with an approval.

```ts
import { createAgentSession, createFileTranscriptStore, type EmbedderTool, nativeBackend } from "@nathapp/nax-agent";

const lookupOrder: EmbedderTool = {
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
  approval: "always", // ask the person before every run
  async run(input, { signal }) {
    return { content: JSON.stringify(await orders.get(input, { signal })) };
  },
};

const session = await createAgentSession({
  backend: nativeBackend({ model: "openai/gpt-5.4-mini" }),
  profile: "ask",
  workdir: "/abs/project",
  tools: [lookupOrder],
  transcriptStore: createFileTranscriptStore("/abs/state/sessions"),
});

for await (const event of session.send("Where is order 42?")) {
  if (event.type === "text_delta") process.stdout.write(event.text);
  if (event.type === "approval_requested") showApproval(event); // later: session.answer(event.requestId, { decision: "allow" })
  if (event.type === "turn_end") console.log(event.status, event.costUsd);
}
await session.close();
```

Profiles set what a session may do:

| Profile | Side effects |
|:--------|:-------------|
| `none` | no side effects; |
| `read` | read-only tools (Read, Glob, Grep, Git); |
| `review` | the read tools plus Bash; `bashApproval` and the sandbox floor apply; |
| `ask` | Write, Edit, Delete and GitCommit are put to `answer()`; Bash follows `bashApproval`; |
| `full` | no prompts; `bashApproval` and the sandbox floor apply. |

`createAgentSession` takes a `SessionBackend`. `nativeBackend(opts)` takes `instructionFileName` (default `AGENTS.md`), `model`, `credentials`, `catalogOverrides`, `loopHandlers`, `hostPorts`, `bashApproval`, `allowUnsandboxed` and `compaction`. The ACP backend ships in `@nathapp/nax-agent-acp`.

`usage.costSource` is `computed` (native), `reported` or `unpriced`; never sum `unpriced` rows as cost.

- **One turn at a time.** `send()` claims the session's turn slot at once. A second `send()` while a turn runs throws `AGENT_SESSION_BUSY`. The returned iterable is single-use, and the turn starts on its first `next()`. Breaking out of the loop cancels the turn.
- **Events.** `turn_start`, `text_delta`, `thinking_delta`, `stream_reset`, `tool_call`, `tool_result`, `approval_requested`, `approval_resolved`, `question`, `usage`, `compaction` and `turn_end`. Each carries `sessionId`, `turnId`, `at` and your `metadata`. `turn_end` is always last, and a failed turn arrives as `turn_end`, never as a throw.
- **Compaction (native only).** On by default, so a long chat keeps answering. When the history crosses `compactAtPercent` of the model's context window (default 90), the session summarises the older part with one extra model call, keeps the most recent `keepRecentPercent` of the window verbatim (default 30) and emits `compaction { reason: "proactive" }` before that round. A context-overflow error from the provider is compacted and retried once, emitting `compaction { reason: "overflow" }`. The summary call is billed but emits no `usage` event, so a turn's `usage` events cover the round trips only. The stored transcript after the turn is the compacted history, and `resumeAgentSession` loads it. Pass `nativeBackend({ model, compaction: { enabled, compactAtPercent, keepRecentPercent } })` to tune it, or `{ enabled: false }` to turn it off, in which case a conversation that outgrows the window ends `errored`. `compactAtPercent` is an integer from 50 to 99, `keepRecentPercent` an integer from 5 to 79 and at least 20 points below `compactAtPercent`; anything else throws `AGENT_SESSION_INVALID_OPTIONS`. The ACP backend ignores compaction: the external agent manages its own context.
- **Deltas are provisional.** `stream_reset` means the deltas of that round so far are void: the provider call was retried after a transient fault (up to 3 attempts; a rate-limit retry waits the provider's `retryAfter` silently, and `cancel()` ends the wait). `turn_end.output` and the stored transcript are authoritative. While your consumer lags, adjacent deltas are merged; control events are never merged or dropped.
- **Approvals and questions.** Answer them with `session.answer(requestId, { decision: "allow" | "deny" })` or `{ text }`. An unanswered one is denied after `approvalTimeoutMs` (default 600000, range 30000..3600000). `answer` returns `"accepted"`, `"expired"`, `"cancelled"` or `"unknown"`. Pass `choiceAnswers: "text"` (default `"structured"`) when your host answers with text only. This omits `askChoices` from the backend's ask port; fallback rendering through `askQuestion` is backend-specific: ACP asks one field at a time, while native asks the entire rendered form once.
- **Credentials.** A session's `credentials` (`memory` or `exec`) and `catalogOverrides` give it its own client. Without them it uses the process-wide `configureCredentials` slot.
- **History and restarts.** The store holds one document per session, saved at the end of every turn. `close()` keeps it. After a restart, `resumeAgentSession(sessionId, options)` reopens it with the same options you created it with; pass `instructions` and `tools` again, since they are not stored. If the process died mid-turn, `session.lastTurn` is `{ turnId, status: "interrupted" }`, and that turn's message is not in history. A resume with a different model throws `AGENT_SESSION_MODEL_MISMATCH`; a different reasoning effort (`[high]`) is the same model. Resuming with a different backend kind throws `AGENT_SESSION_BACKEND_MISMATCH`; a stored document with no `backend` field is native. Do not open one session id twice at once: the store has no lock.
- **Errors.** Every error is an `AgentSessionError` with a code `AGENT_SESSION_*`: `INVALID_OPTIONS`, `EXISTS`, `BUSY`, `CLOSED`, `INVALID_ANSWER`, `NOT_FOUND`, `SCHEMA_UNSUPPORTED`, `MODEL_MISMATCH`, `SANDBOX_UNAVAILABLE`, `TOOL_NAME_RESERVED`, `BACKEND_UNAVAILABLE`, `AUTH_REQUIRED`, `RATE_LIMITED`, `CAPABILITY_UNSUPPORTED` or `BACKEND_MISMATCH`. A stored document that cannot be read is a `NaxError` with `TRANSCRIPT_CORRUPT`.

## MCP connections (`@nathapp/nax-agent/mcp`)

A small MCP client for embedders that bridge MCP servers into their own tools.
The root entry never loads it.

```ts
import { connectMcp } from "@nathapp/nax-agent/mcp";

const connection = await connectMcp(
  { kind: "stdio", command: "my-mcp-server", args: [], env: { API_KEY: "..." }, cwd: "/repo" },
  { signal, timeoutMs: 30_000, clientInfo: { name: "my-app", version: "1.0.0" } },
);
connection.tools;                                   // listed once, every page
await connection.call("search", { q: "x" }, { signal, timeoutMs: 600_000, maxBytes: 1_048_576 });
await connection.close();                           // waits for the process; SIGKILL after 3 s
```

- Transports: `stdio`, streamable `http` and `sse` (a `url` server with `transport: "sse"`, the
  2024-11-05 HTTP+SSE transport). Both `url` transports take static `headers`; a `url` server
  without `transport` is streamable `http` and carries no `transport` key.
- `env` is laid over the default environment, so `PATH` is kept. Server stderr is
  never inherited; its last 512 bytes are attached to a connect failure.
- A server-side tool error is a result with `isError: true`; protocol errors,
  timeouts, aborts and closed connections throw `McpCallError`.
- `onClose` reports a stdio server that exits on its own; HTTP has no such signal.
- The facade (`createAgentSession`) has no `mcpServers` option: wrap MCP tools as
  `EmbedderTool`s yourself.

### MCP servers as session tools

The same entry carries nax's MCP server layer, so a host gives a native session MCP tools the way
nax does: one connection pool keyed by (server, workdir), one `ToolProvider` per server, and the
lock check that withholds any tool whose input schema no lock pins.

```ts
import { createMcpPool, createMcpProviders, parseMcpConfig } from "@nathapp/nax-agent/mcp";

const parsed = parseMcpConfig(repoConfig.mcp);       // the `mcp` block of a .nax/config.json
if (!parsed.ok) throw new Error(parsed.error);
const pool = createMcpPool({ servers: parsed.config.servers, clientName: "my-app", fetch: guardedFetch });
const toolProviders = createMcpProviders({
  config: parsed.config,
  pool,
  projectRoot: "/repo",
  readLock: async () => lock,                        // an McpLockFile you read or built (readMcpLockAt)
  lockRefreshHint: "approve the tools in settings",  // what the withheld warning tells a person
  onWithheld: (entry) => pending.push(entry),        // name, reason, schemaHash, description
});
// nativeBackend({ toolProviders }) ... then, when the session ends:
await pool.close();
```

- `stages` is nax's: pass `["*"]` to attach a server to every session.
- The lock is read once per `createMcpProviders` call (a failed read is retried on the next listing).
  A tool approved later is advertised once the host builds the providers again, e.g. at the next session.
- `beforeConnect(workdir)` runs before a server is first opened in a workdir; a rejection fails the
  listing (nax uses it for its folder-trust check). stdio servers run as host processes.
- `fetch` is used for every request of every HTTP server: how a host limits which addresses a
  server may reach. stdio servers ignore it.
- For URL servers, `createMcpPool` accepts an `auth(serverId, server)` resolver that returns an
  `McpAuthHook` or `undefined`. The SDK-independent hook supplies `token()` and optionally
  `onUnauthorized(context)`; the latter receives `McpUnauthorizedContext` so the host can refresh
  or replace credentials after an authorization failure. The pool emits `connect-failed` with
  `authRequired: true` when the hook reports `McpAuthRequiredError`; this sign-in failure is not
  retried or cached. Handle `McpAuthRequiredError` (code `MCP_AUTH_REQUIRED`) to distinguish a
  required sign-in from an ordinary connection failure. Embedders own the hook's credential
  storage and sign-in flow. This SDK-free hook contract is distinct from nax's store-backed SDK
  OAuth provider; nax waits for that provider's `ready()` before passing it to SDK auth or reading
  its synchronous getters.
- `@nathapp/nax-agent/mcp-config` exports only the config schema, for a config loader that must not
  load the MCP SDK.

### MCP OAuth for hosts

A host that runs MCP servers for people in a web app can keep the browser flow and credentials in its
own service. The host starts the sign-in, sends the authorization URL to the person's browser, and
forwards the callback values to the service; no nax-agent loopback listener or terminal login is
involved. These APIs are all on the existing `@nathapp/nax-agent/mcp` entry:

```ts
import {
  beginMcpOAuthSignIn,
  finishMcpOAuthSignIn,
  refreshMcpOAuthSession,
} from "@nathapp/nax-agent/mcp";

const begun = await beginMcpOAuthSignIn({
  serverUrl,
  redirectUri: "https://app.example/oauth/callback",
  clientName: "my-app",
  fetch: addressGuardedFetch,
});
await savePendingSignIn(accountId, begun.pending); // treat as secret-grade state
showAuthorizationLink(begun.authorizationUrl);

// In the callback handler, accountId comes from the authenticated host session,
// never from callback parameters. Read state before touching the pending record.
const query = new URL(request.url).searchParams;
const state = query.get("state");
if (!state) throw new Error("Invalid OAuth callback");
// Atomically match account + state + unexpired status, then remove and return it.
// No match returns undefined and leaves the pending record untouched.
const pending = await consumePendingSignIn(accountId, state);
if (!pending) throw new Error("Invalid OAuth callback");
const entry = await finishMcpOAuthSignIn({
  pending,
  clientName: "my-app",
  callback: {
    code: query.get("code") ?? undefined,
    state,
    iss: query.get("iss") ?? undefined,
    error: query.get("error") ?? undefined,
  },
  fetch: addressGuardedFetch,
});
// Use the pending flow's server identity, not an untrusted callback parameter.
await withOAuthSessionLock(accountId, pending.serverUrl, async () => {
  await saveOAuthEntry(accountId, pending.serverUrl, entry);
});

// Later, hold the same account-and-server lock across the entire load–refresh–save.
await withOAuthSessionLock(accountId, serverUrl, async () => {
  const current = await loadOAuthEntry(accountId, serverUrl);
  const refreshed = await refreshMcpOAuthSession({
    serverUrl,
    entry: current,
    clientName: "my-app",
    fetch: addressGuardedFetch,
  });
  await saveOAuthEntry(accountId, serverUrl, refreshed);
});
```

The host stores both the pending sign-in and the resulting `McpOAuthEntry`; nax-agent never persists
either. Pending state contains the PKCE verifier and must be handled as secret-grade data. The host is
responsible for binding pending state to the initiating account, enforcing its expiry and one-time use,
and persisting it securely. `consumePendingSignIn` above is a host-provided atomic conditional take:
it removes and returns a record only if it belongs to the authenticated account, its state equals the
callback state, and it has not expired. Missing or empty callback state is rejected before the take;
a missing, mismatched or expired record is rejected before calling `finishMcpOAuthSignIn`. A mismatch
must leave the record untouched, so a stale or unrelated callback cannot discard a valid pending flow.
Do not implement this as an unconditional take followed by validation, or as a separate read and delete
that can race another callback. The entry contains OAuth tokens and may include client information, so
store it in the host's protected credential store. When `finishMcpOAuthSignIn` succeeds, save the
returned entry; when `refreshMcpOAuthSession` succeeds, replace the stored snapshot with its returned
entry, which may contain a rotated refresh token.

Credential reads, writes and lock keys must include both the account and server identity: two accounts
using the same MCP URL must never share an entry. `withOAuthSessionLock` above is a host-provided lock
shared by all writers, including callback commits, and must coordinate across every worker/process that
can update that session. Refreshes consume rotating refresh tokens: hold the lock before loading the
snapshot until after saving its replacement, not just around the network call. nax-agent provides no
refresh lock or cross-process coordination. Its SDK provider queues its own writes and checks a stored
client's identity against the actual merge base, but cannot make an external read–write pair atomic.
Hosts using `createMcpOAuthProvider` must likewise serialize the provider's operations with other
writers, or implement conditional store updates that reject stale writes. Supply the host's own
address-guarded `fetch` to these APIs.
`safeOAuthFetch` wraps a fetch to sanitize OAuth error responses, but it does not enforce an address
policy. The other host-facing helpers are `createMcpOAuthProvider` for the MCP SDK provider and
`mintMcpClientCredentialsToken` for an issuer-pinned client-credentials exchange; protect client
secrets in host storage and pass the same guarded fetch. These helpers return values to the host and do
not persist credentials.

### MCP prompts and resource mentions for hosts

The MCP entry also exports the host-neutral rules for offering prompts and expanding resource
mentions. Build the access handles from the same pool and providers used by your session; **the host
passes its own providers to `createMcpPromptAccess` and `createMcpResourceAccess`**. Each handle asks
the provider for that server on every operation, so a filtered or read-only provider view governs
whether that server's prompts or resource tools are available.

```ts
import {
  createMcpPromptAccess,
  createMcpResourceAccess,
  expandMcpMentions,
  prepareMcpPrompt,
} from "@nathapp/nax-agent/mcp";

const prompts = createMcpPromptAccess({ ids, servers, providers, pool });
const resources = createMcpResourceAccess({ ids, servers, providers, pool });

// Parse the typed command's server, prompt and remaining argument line in your host UI.
const prepared = await prepareMcpPrompt({
  serverId: "docs",
  prompt: "review",
  rest: 'src/a.ts "be strict"',
  prompts,
  cwd: "/repo",
  model: "my-model",
  acceptsImages: async () => true,
});
if ("notice" in prepared) showNotice(prepared.notice);
else await sendTurn(prepared.message, { images: prepared.images });

const expanded = await expandMcpMentions("See @docs:mem://guide", {
  workdir: "/repo",
  resources,
});
await sendTurn(expanded.message, { images: expanded.images ?? [] });
```

`prepareMcpPrompt` looks up the current prompt listing, parses its declared arguments, fetches the
answer, and returns either a notice or a prepared user message plus images. Prompt messages are
flattened in order and framed as an `<mcp-prompt>` envelope, which is the same representation a
transcript reader can parse; supported images are returned separately for the turn. The host owns
dispatch, transcript storage and any UI. For example, if `/docs:review` declares required `file` and
optional `focus`, an empty rest is refused without a server request and returns
`{ notice: "usage: /docs:review <file> [focus]" }`.

`expandMcpMentions` recognizes resource mentions of the form `@server:uri` for the servers in the
resource handle. It returns the rewritten message and records, with images when present. A host may
supply the optional `other` hook to resolve its own non-resource tokens (for example file mentions);
that hook receives the same budget used for resource records, so its text and images share the
message limits rather than each branch maintaining a separate cap. Without a hook, non-resource
tokens remain ordinary text. File lookup and file reads remain the host's responsibility.

## Web tools (`@nathapp/nax-agent/web`)

Web search and fetch for a native session, with the posture `nax chat` uses: once the session has
read the web it is *exposed*, and from then on it asks before a `git push`, a command outside the
sandbox or with full network access, and a fetch of a URL the session was not shown. The root
entry never loads it.

```ts
import { nativeBackend } from "@nathapp/nax-agent";
import { createSearchBackend, createSessionWeb, extractWebUrls } from "@nathapp/nax-agent/web";

const web = createSessionWeb({
  search: createSearchBackend({ id: "tavily", apiKey: () => myVault.get("tavily") }), // per search
  maxResults: 8,
  fetch: { maxBytes: 200_000, timeoutMs: 15_000 },
  remoteHosts: ["github.com"],          // your repository's git hosts, kept after exposure
  snapshot: await loadSnapshot(id),     // a stored exposure, on resume
});
web.exposure.onChange((snapshot) => saveSnapshot(id, snapshot)); // persist on every change
const backend = nativeBackend({
  model: "openai/gpt-5.4-mini",
  toolProviders: [web.provider],
  sandbox: web.sandbox,
  hostPorts: { webExposure: web.guard },
});
web.exposure.recordUrls(extractWebUrls(userMessage)); // URLs the person typed need no ask
```

- `myVault`, `loadSnapshot` and `saveSnapshot` stand for your host's own key store and session
  storage: nax-agent persists neither.
- Omit `search` for fetch only; fetch needs no key. A key function runs under the search's own
  15 s budget and the turn's cancellation; one that throws, answers nothing or runs out of time
  fails that one search as a tool error.
- With no `sandbox` (or one with no `allowedDomains`), the session opens with every host routed
  through the sandbox proxy (`["*"]`), so the guard can narrow it after exposure to
  `exposedAllowedDomains` (default `DEFAULT_WEB_EXPOSED_DOMAINS`: package registries and GitHub
  content hosts) plus `remoteHosts`. A configured list is used as it is and intersects the exposed one.
- Record only text a person typed with `recordUrls`; never text the model or your host composed.
- `searchBaseUrl` (a self-hosted searxng) exempts that one origin from the private-address check.

## Status and roadmap

`0.x` may reshape `.` with a minor bump. `@nathapp/nax-agent-acp` provides an ACP backend for the same API. Both packages share one version. See [`CHANGELOG.md`](CHANGELOG.md).

Maintainers: releases are lockstep and tag-driven; see the [repo-root release procedure](https://github.com/nathapp-io/nax/blob/main/RELEASING.md).
The package's [`RELEASING.md`](RELEASING.md) keeps its acceptance records.

## License

MIT
