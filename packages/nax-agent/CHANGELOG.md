# Changelog

All notable changes to `@nathapp/nax-agent` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). While the version is `0.x`, a minor
release may change the public API.

## [Unreleased]

### Fixed

- The native turn loop sends a failed request whose reply says `x-should-retry: false` once more at most. Before, it
  could send a request that a provider may already have billed nine times.

## [0.96.29] - 2027-01-01

Everything from canary.1 to canary.6.

### Added

- `agent.native.gateway.fallback: "direct"` sends a routed request to its provider when the gateway cannot be reached
  (#3271). Off by default. Only a failure to connect (connection refused, or a host name that does not resolve) counts:
  any answer from the gateway, a rejected key or a reached limit included, stays final, and so do a reset connection, a
  TLS error and a timeout.
- After such a failure, routed requests of the process go direct for 60 seconds, with one warning. Direct requests use
  nax's own credential for the provider, do not carry the gateway key or `tagHeader`, and are not counted by the gateway.

### Changed

- A sandboxed command refused a built-in credential path such as `~/.kube` now gets a note naming that path and the
  `unsandboxed` next step. Before, the note listed the writable folders, which cannot fix a blocked read. A path that `filesystem.denyRead` also covers does not get the next step. On Linux the
  sandbox hides the path instead of refusing it, so no note appears there.
- The `web__search` and `web__fetch` descriptions say when to use them: when the person asks, gives a URL, or invokes a
  skill that needs the web. Otherwise the model works from the repository and tools such as `gh api`, and asks first
  (#3292).
- `renderProviderInstructions` applies its size caps only to MCP server text. Instructions of `static` providers are
  rendered in full in their own `## nax tools` section, after `## MCP servers`. Entries take an optional `kind`; one
  without it stays capped. `ResolvedProviderTools.instructions` entries carry `kind` (#3293).

### Fixed

- With `agent.native.gateway.fallback: "direct"`, a classify request sent straight to the provider drops every credential
  header before the provider's own is added, not only `authorization`, and is refused if a header still holds the gateway
  key (#3276). No bundled model was affected.
- Provider instructions no longer use up the budget for repository guides (`AGENTS.md`, `CLAUDE.md`) in native sessions
  (#3293).

## [0.96.29-canary.6] - 2026-12-31

### Changed

- The `web__search` and `web__fetch` descriptions say when to use them: when the person asks, gives a URL, or invokes a
  skill that needs the web. Otherwise the model works from the repository and tools such as `gh api`, and asks first
  (#3292).
- `renderProviderInstructions` applies its size caps only to MCP server text. Instructions of `static` providers are
  rendered in full in their own `## nax tools` section, after `## MCP servers`. Entries take an optional `kind`; one
  without it stays capped. `ResolvedProviderTools.instructions` entries carry `kind` (#3293).

### Fixed

- Provider instructions no longer use up the budget for repository guides (`AGENTS.md`, `CLAUDE.md`) in native sessions
  (#3293).

## [0.96.29-canary.5] - 2026-12-31

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.4] - 2026-12-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.3] - 2026-12-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.29-canary.2] - 2026-12-29

### Changed

- A sandboxed command refused a built-in credential path such as `~/.kube` now gets a note naming that path and the
  `unsandboxed` next step. Before, the note listed the writable folders, which cannot fix a blocked read. A path that `filesystem.denyRead` also covers does not get the next step. On Linux the
  sandbox hides the path instead of refusing it, so no note appears there.

### Fixed

- With `agent.native.gateway.fallback: "direct"`, a classify request sent straight to the provider drops every credential
  header before the provider's own is added, not only `authorization`, and is refused if a header still holds the gateway
  key (#3276). No bundled model was affected.

## [0.96.29-canary.1] - 2026-12-29

### Added

- `agent.native.gateway.fallback: "direct"` sends a routed request to its provider when the gateway cannot be reached
  (#3271). Off by default. Only a failure to connect (connection refused, or a host name that does not resolve) counts:
  any answer from the gateway, a rejected key or a reached limit included, stays final, and so do a reset connection, a
  TLS error and a timeout.
- After such a failure, routed requests of the process go direct for 60 seconds, with one warning. Direct requests use
  nax's own credential for the provider, do not carry the gateway key or `tagHeader`, and are not counted by the gateway.

## [0.96.28] - 2026-12-29

### Changed

- A gateway (`agent.native.gateway`) can carry ChatGPT Codex requests (#3244). Provider `openai-codex` is now routed
  like any other: always when `providers` is not set, and otherwise when it is listed. Before, it always went direct. The
  gateway must hold the ChatGPT sign-in; none is needed or read on the machine nax runs on. To keep Codex direct, list
  the providers to route without `openai-codex`.
- Routed Codex requests use the SSE transport, and never fall back to a direct call.

## [0.96.27] - 2026-12-28

### Changed

- The native backend confines the temp writes of a sandboxed session (`ask`, `full`, `review`) to a folder of its own,
  `/tmp/nax/session-<hex>`, where `TMPDIR` points, and removes it when the last session with that id closes. Before, its commands could
  write anywhere in `/tmp` although `allowSharedTmp` was off. As in `nax run`, macOS's per-user temp folder stays writable. A tool that writes to a fixed
  path in `/tmp` needs `filesystem.allowSharedTmp: true` (#3262).
- The command-safety guard no longer exempts a temp-only command that runs outside the sandbox.

### Added

- `nativeBackend({ keepTmpUntilExit: true })` keeps that folder until the process exits.

## [0.96.26] - 2026-12-27

### Changed

- The sandbox follows a link on the way to a write root only where commands normally cannot make one. An
  `allowWrite` entry may pass through a link directly in `/` or in the home folder, and a worktree's shared
  git folders may not be links. A warning lists what was left out: name the folder the link leads to.
- On macOS, as on Linux, a command cannot remove or replace a write root itself, the built-in caches
  included, nor replace an `allowWrite` file by a rename. It can still change everything inside a folder.
- On macOS a command cannot write to what it may not read outside the session root.

### Added

- `sandboxWriteRoots`: the write roots of a policy input, and the ones left out.

## [0.96.25] - 2026-12-27

### Changed

- Sandboxed commands on macOS cannot connect to a local socket at or below a path they may not read. The
  SSH agent's socket (`SSH_AUTH_SOCK`) and glab's macOS folder are now such paths. Linux already refused
  every local socket.

### Fixed

- The helper process for file changes in a pinned directory starts without that directory's
  `bunfig.toml` and `.env`.

## [0.96.24] - 2026-12-27

### Changed

- An adapter failure sets `authReadFailed` for any credential that could not be read or was refused,
  not only the gateway key (#3249).

### Fixed

- When a command or git call is aborted or times out, a child process that was being started at that
  moment is now stopped too. It could keep running before (#3251).
- A git call's time limit and abort now also cover its output. A process that git left holding the
  output open could hang the call after git had exited; the call now ends as timed out (#3256).

## [0.96.23] - 2026-12-26

### Added

- `nativeBackend` takes `gateway`, which sends provider requests through one pass-through gateway
  (#3245). A request goes to `<url>/p/<provider>` plus the provider's own path, and carries the
  gateway key instead of the provider's key. The key is the stored credential with the id `gateway`,
  or else the `keyEnv` variable (default `NAX_GATEWAY_KEY`). `providers` limits which providers are
  routed. `openai-codex` always goes direct.
- `requestTag` on a session is sent in the header named by `gateway.tagHeader` (#3245).
- `NativeGatewayOptions`, `NativeGatewaySchema`, `DEFAULT_GATEWAY_KEY_ENV`, `GATEWAY_CREDENTIAL_ID`,
  `hasGatewayKey` and `isGatewayRouted` are exported (#3245).
- An adapter failure carries `auth`, the credential identity of the failed routed request (`null` when
  it has none), and `authReadFailed` when the gateway key could not be read (#3245, #3247).

### Changed

- `providersWithoutCredentials` takes the gateway as an optional second argument. A routed provider
  counts as missing only when no gateway key is available (#3245).

## [0.96.22] - 2026-12-26

### Added

- `nativeBackend` takes `commandEnv`, variables to add to the session's Bash commands, and
  `stripEnvVars`, host variables to keep out of them (#3238). They apply to the `ask`, `full` and
  `review` profiles.
- Masked variables, `sandbox.credentials.maskedEnv` (#3237). A sandboxed command sees a dummy value,
  and the sandbox proxy puts the real one into requests to the listed hosts. This needs
  `network.allowedDomains`; without it, or outside the sandbox, the variable is withheld.
- The exec credential helper can be asked for a named secret, which is where a masked variable's
  value comes from. `createExecSecretSource` and `defaultSecretSource` are exported (#3237).

## [0.96.21] - 2026-12-25

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.20] - 2026-12-24

### Fixed

- The temp-only command check no longer passes a bare `$HOME`, or a command that may use the current
  directory when that directory is unknown (#3231). For example, `cp -r $HOME /tmp/x` skipped the
  safety check. Some harmless commands are now checked too, such as `ls > /tmp/x` after `cd $DIR`.

## [0.96.19] - 2026-12-24

### Fixed

- The temp-only command check trusts a `cd` only inside its own `&&` list, and never after `||`.
  Before, a command after a `cd` that failed could read outside the allowed folders without the
  safety check (#3222).
- `GitCommit` no longer fails for the whole repository when a folder holding a submodule was
  replaced by a symlink (#3222).
- A tracked nax run file under a replaced folder leaves the commit, so it is no longer reported as
  skipped (#3222).

## [0.96.18] - 2026-12-23

### Changed

- `~/.azure`, `~/.gnupg` and `~/.kube` are unreadable inside the sandbox, with no per-folder
  opt-out. `az`, GPG signing and `kubectl` must be approved to run outside it (#3217).
- `GitCommit` treats each path as a literal path, so a glob such as `src/*.ts` is refused (#3217,
  #3220).
- A permission rule with an unclosed or misordered parenthesis is an error instead of a silently
  altered rule (#3217).

### Fixed

- `GitCommit` leaves nax run files out of a named folder and lists what it skipped (#3217). It also
  commits a folder that a file or a symlink replaced, and very large folders (#3220).
- The temp-only command check no longer exempts network clients such as `curl`, or commands that
  follow a `cd` that may have failed in a `||` or `;` list (#3217).
- `ScratchpadList` finds entries relative to the scratchpad, and spilled tool output is never
  written through a link (#3217).
- A failed sandbox start is tried again, up to three times (#3217).
- The per-user fallback temp folder is used only when the current user owns it (#3217).
- Web fetches refuse private IPv4 addresses embedded in IPv6 forms, and fetched pages cannot open a
  fake content fence (#3217).
- An MCP connection that failed with an error is retried on the next use, so trusting a folder takes
  effect without a restart (#3217).
- An ask link that throws is logged, with the command text redacted (#3217).

## [0.96.17] - 2026-12-22

### Fixed

- A turn cancelled while `ask_human` waits for an answer ends at once. The question spends no
  budget and is not recorded (#3209).
- A memory pull applies nothing while an outbox entry cannot be read, and the sync fails naming the
  file. Marking an unreadable entry reports the error instead of skipping it (#3209).

## [0.96.16] - 2026-12-22

### Changed

- The MCP lock is now version 2: it also pins each tool's description and each server's
  instructions. A version-1 lock fails closed until it is refreshed with `nax mcp lock` (#3206).

### Fixed

- `htmlToText` runs in linear time on hostile pages (unterminated tags, unclosed `<title>` and
  `<pre>`, long attributes), which were quadratic (#3206).
- A url MCP connection whose session is lost (HTTP 404) is reconnected (#3206).
- Tool policy hardening (#3205): a remembered approval covers only its exact plain-word command;
  a tool outside an operation's advertised set is refused; a redirected scratchpad directory is
  refused; gated Bash tracks `builtin cd`, `command cd`, `pushd` and keyword-prefixed `cd`;
  install commands containment-check `..`, specifier schemes and flag-attached values; `-i` and
  `-g` are refused only in package-manager commands; a `.nax/` symlink to a glob-named path no
  longer disables the sandbox.

## [0.96.15] - 2026-12-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.14] - 2026-12-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.13] - 2026-12-21

### Added

- `createNativeClassify(options)`: a model-backed classify on a nax-ai classifier model given as
  `"provider/model"`, with once-only initialisation, a per-call timeout and a never-reject
  contract (`unavailable` for an unknown model or provider). Exported with the `ClassifyQuestion`
  and `ClassifyResult` types; nax's story classifier uses it (#3191, #3192).

## [0.96.12] - 2026-12-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.11] - 2026-12-18

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.10] - 2026-12-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.9] - 2026-12-15

### Added

- `AgentSessionHostPorts.unavailableToolReason(toolName)`: a host can explain why a tool name
  the session does not advertise is unavailable (for example a tool its MCP lock withheld). When
  it returns a text, the model's call is denied with that text instead of failing as an unknown
  tool (#3170).
- `ToolCallRecord.processCleanup` and `ToolResult.audit.processCleanup` record the process group
  a Bash or RunCommand call ran in and how its leftover processes were cleaned up (#3172).

### Fixed

- A native Bash or RunCommand command that started a background process (for example
  `(server &)` with its output redirected) no longer leaves it running after the command, the
  session or the run ends. Once the command exits, its process group gets SIGTERM, then SIGKILL
  after 150 ms. The exit code is kept, and the model is told when the OS refuses the cleanup.
  Timeouts and cancellation still kill immediately (#3171, #3172).

## [0.96.8] - 2026-12-12

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.7] - 2026-12-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.6] - 2026-12-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.5] - 2026-12-09

### Fixed

- CommonJS consumers can load every subpath. Each published `exports` entry now carries a
  `default` condition beside `import`, so `require("@nathapp/nax-agent/mcp")` loads the ESM build
  on Node 22.12+ and Bun instead of failing with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The published
  manifest also adds `main`, `types` and `typesVersions`, so TypeScript with
  `moduleResolution: "node"` resolves the root and every subpath's declarations.

## [0.96.4] - 2026-12-09

### Added

- Host-facing MCP OAuth APIs in `@nathapp/nax-agent/mcp`: `safeOAuthFetch`,
  `createMcpOAuthProvider`, `createMcpClientCredentialsProvider`,
  `mintMcpClientCredentialsToken`, `beginMcpOAuthSignIn`, `finishMcpOAuthSignIn` and
  `refreshMcpOAuthSession`.
- MCP OAuth types: `SafeOAuthFetchOptions`, `McpOAuthEntry`, `McpOAuthStore`,
  `McpOAuthPendingSignIn`, `McpOAuthSignInError`, `McpOAuthProvider`,
  `McpOAuthProviderOptions`, `McpClientCredentialsOptions`, `McpMintedToken`,
  `McpOAuthBeginInput`, `McpOAuthBegun`, `McpOAuthFinishInput`, `McpOAuthRefreshInput` and
  `McpOAuthConfig`.

## [0.96.3] - 2026-12-08

### Changed

- The native todo tool's result now names the in-progress and next pending items (for example `Todo updated: 1/3 completed. In progress: "b". Next: "c".`), and its instructions tell the model the user sees the list update live.

### Added

- Native sessions opened with `todo: true` now nudge a stale todo list: every 10 tool calls without a todo update while an item is still open, the next tool result is prefixed with a `[todo]` progress notice. The count spans turns and a resumed session seeds its list from the transcript.

### Fixed

- Several `before_tool` nudges on one call are now joined (in handler order, separated by a blank line) instead of the last one winning.

## [0.96.2] - 2026-12-08

### Added

- Host-neutral MCP prompt and resource-mention rules in `@nathapp/nax-agent/mcp`: `createMcpPromptAccess`
  and `createMcpResourceAccess` gate access through the host's providers, `prepareMcpPrompt` parses,
  fetches and frames a prompt for a turn, and `expandMcpMentions` resolves resource mentions with an
  optional host hook and shared budget.
- OAuth configuration for URL MCP servers (`grant`, `clientId`, `clientSecretEnv`, `issuer`,
  `scope` and `callbackPort`); the MCP entry exports `McpAuthHook` and `McpUnauthorizedContext`,
  and `createMcpPool` accepts an `auth` resolver. `McpAuthRequiredError` marks a connect failure
  that requires the host's sign-in flow.
- MCP prompts on the connection and pool: prompt capability discovery, prompt listing and `prompts/get`,
  with exported `McpPromptArgument`, `McpPromptInfo`, `McpPromptContent`, `McpPromptMessage`,
  `McpPromptResult` and `McpPromptAnswer` types.
- `ProviderTool.builtin`, set on a tool the provider itself offers rather than one the server
  discovered — today `<server>__list_resources` and `<server>__read_resource`. A consumer asking
  whether one of those built-ins is offered reads this marker, not the local name: a server tool
  named `read_resource` shadows the built-in, which is then omitted while its name is still listed.
- `McpPool.resourceEntries(serverId, workdir, opts)`, a structured listing of an MCP server's resources and resource templates for consumers such as the chat picker.
- The `transport` field of an `mcp` server config: `"http"` or `"sse"`, optional, with no schema
  default. A `url` server without it stays streamable HTTP and carries no `transport` key;
  `transport` together with `command` is refused (`transport applies only to a url server`), and
  any other value is a schema error.
- The `sse` connection kind, for MCP servers that offer only the 2024-11-05 HTTP+SSE transport.
  `McpTransportConfig` gains `{ kind: "sse", url, headers, fetch? }`, built on the SDK's
  `SSEClientTransport` with the injected `fetch`; `McpConnection.kind` is now
  `"stdio" | "http" | "sse"`, `connectMcpServer` maps `transport: "sse"` to it, and the pool
  forwards the server's `transport` to it. The MCP lock is unchanged: it pins tool input schemas
  per server id, not the transport.
- Read-only MCP resource tools `<server>__list_resources` and `<server>__read_resource` for
  eligible resource-capable servers. `McpConnection` adds optional `resources`, `listResources`
  and `readResource`; `McpPool` adds optional `resources`, `listResources` and `readResource`.

## [0.96.1] - 2026-12-06

- No changes in this package. Released in lockstep with the other nax packages.

## [0.96.0] - 2026-12-05

### Added

- Todo list types `TodoItem` and `TodoStatus`, the constants `TODO_MAX_ITEMS` and `TODO_MAX_TEXT`,
  and `normalizeTodoList(entries, "strict" | "lenient")`.
- A `todo_list` session event (`source: "tool" | "acp"`, whole list in `items`) on `SessionEventBody`
  and `TurnEvent`.
- Optional `AgentSession.todos?()`: the current todo list (or `undefined`), kept from `todo_list`
  events and rebuilt from the stored transcript on resume.
- The `todo` native backend option: `todo: true` advertises the built-in `nax-todo__todo` tool
  (not for profile `none`; list it in `allowedTools` to keep it). Each valid call emits one
  `todo_list` event.
- Optional `BackendOpenContext.emit`, which a backend uses to put an event body into the live turn.

## [0.95.5] - 2026-12-04

### Changed

- An MCP connect failure (`McpConnectError`) no longer names the host's working directory in its
  message: it reads `MCP server "<id>" failed to connect: <error>`, and the directory is in the
  error's `context.workdir` (#3122).
- A memory path refused as outside its scope (`MEMORY_PATH_OUTSIDE`) no longer names the memory root
  or the note path in its message: it reads `memory path is outside the "<scope>" memory scope`, and
  both paths are in the error's `context` (#3122).

## [0.95.4] - 2026-12-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.3] - 2026-12-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.2] - 2026-12-03

### Added

- nax's MCP server layer is public in `@nathapp/nax-agent/mcp`: the config schema
  (`parseMcpConfig`, `McpConfigSchema`, `McpServerSchema`), the lock check (`schemaHash`,
  `applyLock`, `parseMcpLock`, `readMcpLockAt`, `lockedReadOnlyTools`), the connection pool
  (`createMcpPool`, `connectMcpServer`) and the tool providers (`createMcpProviders`). The host
  supplies the lock (`readLock`), the refresh hint, a pre-connect check (`beforeConnect`), its
  client name and, for HTTP servers, its own `fetch`.
- `@nathapp/nax-agent/mcp-config`, a light entry with only the MCP config schema and types; it
  never loads the MCP SDK.
- An HTTP `McpTransportConfig` takes an optional `fetch`, used for every request of the connection.
- A withheld tool (`WithheldTool`, `McpWithheldEntry`) carries its schema hash and description.

## [0.95.1] - 2026-12-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.95.0] - 2026-12-01

### Added

- `@nathapp/nax-agent/web`, a public entry for giving a native session web search and fetch.
  `createSessionWeb` takes what the host has resolved (a search backend, fetch limits, the
  repository's remote hosts, its sandbox config, a stored exposure snapshot) and returns the tool
  provider, the exposure guard, the exposure state and the sandbox to open the session with. The
  building blocks (`createWebToolProvider`, `createSearchBackend`, `createWebExposure`,
  `createWebExposureGuard`, `extractWebUrls`, `remoteUrlHost`, `gitRemoteHostsOf`,
  `DEFAULT_WEB_EXPOSED_DOMAINS`) are exported too.
- A search backend's `apiKey` may be a function (`SearchKey`), called once per search under the search's
  own deadline and cancellation. A function that throws, answers nothing or runs out of time fails
  that search as a tool error naming only the backend, so a
  host can revoke a key mid-session without the key reaching the model.

## [0.94.9] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.8] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.7] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.6] - 2026-11-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.5] - 2026-11-30

### Added

- `choiceAnswers` option on `createAgentSession` and `resumeAgentSession`, `"structured"` (default)
  or `"text"` (#3087). Set `"text"` when your host can only answer with text: the backend's ask port
  then has no `askChoices`, so a choice form falls back to `askQuestion`. ACP asks one field at a
  time; native asks the whole rendered form once. The type is exported as `ChoiceAnswerMode`.

### Removed

- `MemorySaveInput.indexOverflows`. A save is no longer refused with `MEMORY_FULL` when the host's
  index projection is full: the note is staged, delivered and indexed like any other. A host that
  passed `indexOverflows` should drop it; compaction is now how a full index is handled.

## [0.94.4] - 2026-11-29

### Fixed

- Closing a native session now waits for the tool calls it already admitted (#3082). Before, `close`
  resolved straight away and a Write or Edit could land after the session closed. The wait is
  capped at `MAX_CANCEL_GRACE_MS`; tools still running at the cap are logged as a warning with
  `sessionId` and `tools`.
- Write, Edit, Delete and ScratchpadWrite check the turn's abort signal right before they touch
  the disk. A cancelled turn returns an error result and changes nothing, and leaves no empty
  directory behind.

## [0.94.3] - 2026-11-28

### Added

- Light entry points `@nathapp/nax-agent/credentials`, `@nathapp/nax-agent/runtime` and
  `@nathapp/nax-agent/redact` (#3079). They export `configureCredentials`, the runtime slot and the
  redaction helpers without loading the session, tool, sandbox or provider code. The root entry
  still exports all of them.

## [0.94.2] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.1] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.94.0] - 2026-11-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.93.0] - 2026-11-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.16] - 2026-11-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.15] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.14] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.13] - 2026-11-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.12] - 2026-11-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.11] - 2026-11-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.10] - 2026-11-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.9] - 2026-11-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.8] - 2026-11-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.7] - 2026-11-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.6] - 2026-11-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.5] - 2026-11-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.4] - 2026-11-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.3] - 2026-11-14

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.2] - 2026-11-14

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.1] - 2026-11-13

- No changes in this package. Released in lockstep with the other nax packages.

## [0.92.0] - 2026-11-11

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8] - 2026-11-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.7] - 2026-11-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.6] - 2026-11-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.5] - 2026-11-09

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.4] - 2026-11-05

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.3] - 2026-11-05

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.2] - 2026-11-04

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.8-canary.1] - 2026-11-03

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7] - 2026-11-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.12] - 2026-11-01

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.11] - 2026-10-31

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.10] - 2026-10-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.9] - 2026-10-30

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.8] - 2026-10-29

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.7] - 2026-10-29

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.6] - 2026-10-28

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.5] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.4] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.3] - 2026-10-27

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.2] - 2026-10-26

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.7-canary.1] - 2026-10-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.6] - 2026-10-24

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.5] - 2026-10-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.4] - 2026-10-23

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.3] - 2026-10-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.2] - 2026-10-22

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.1] - 2026-10-21

- No changes in this package. Released in lockstep with the other nax packages.

## [0.91.0] - 2026-10-20

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.4] - 2026-10-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.3] - 2026-10-19

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.2] - 2026-10-18

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.1] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.90.0] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.89.0] - 2026-10-17

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0] - 2026-10-16

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0-canary.2] - 2026-10-15

- No changes in this package. Released in lockstep with the other nax packages.

## [0.88.0-canary.1] - 2026-10-13

- Bash guard for nax run state (#2490): `git update-index --skip-worktree` / `--assume-unchanged` (and the `--no-` forms) on a `.nax` path, `git stash` / `push` / `pop` / `apply` in a repo that holds a `.nax/` directory (unless the pathspec excludes `.nax`), and `git checkout` / `restore` of a `.nax` path are now refused in every segment of a compound command, in gated and raw mode, also behind `git -C`/`-c`, env assignments, `env`/`command`/`nice`/`timeout`/`xargs` wrappers and `bash -c`/`eval`, plus a coarse text backstop for wrappers it cannot enumerate. `RULE_SET_VERSION` is now 4 (git global options, `-c alias.*` and more wrappers are resolved when locating the subcommand).
- Bash guard gaps closed (#2493): whole-tree reverts (`git reset --hard`, `git checkout .`, `git restore [--source=REV] .`, `:/`, `*`, the root, exclusion-only pathspecs) are refused unless a full `.nax` exclusion follows `--`; the `.nax` presence check also finds a `.nax/` up to three levels below the root (cached per compiled policy); `\git`, `GIT_WORK_TREE` / `GIT_DIR` / `GIT_CONFIG_*` assignments, `git config alias.X <verb>`, `!` aliases and aliases that begin with global options, unknown git global options (fail closed to the text backstop; `--attr-source` is now a known separate-value global), `python|node|perl|ruby -c|-e` code and verbs built by shell expansion are all read; `git checkout feature/.nax` (a branch name) is no longer a false positive. `RULE_SET_VERSION` is now 6 (`locateGit` reads `\git`, re-skips globals after an alias expansion, follows alias chains of any length and never expands an alias over a git builtin).
- Bash guard, final pass (#2493): a shell name or `-c` cluster anywhere in a segment triggers the quoted-string scan again (`if sh -c "..."`, `find -exec sh -c`, `su -c`, `setsid bash -c` were let through by round 2); `git clean` counts as a dry run only for an `n` before any `e` in a short cluster (`-fdenx` is `-e nx`, a real clean); `--literal-pathspecs` / `GIT_LITERAL_PATHSPECS` with an exclusion pathspec on checkout, restore, stash or clean is refused (it turns every exclusion into a literal path). The command guard stops here; detect-and-repair of nax run state is tracked in #2497.
- Bash guard, review round 2 (#2493): the covering exclusion must be the top-anchored `/**` form (real git: a glob without the `/**` matches only the `.nax` directory entry, not the files in it, and a relative glob is taken from the working directory); a `:(...)` pathspec with an `attr:` element, or whose magic is not exactly `exclude`, is no exclusion; `checkout-index`, `read-tree` and `clean` operands that name `.nax` are refused; long options are matched by any prefix git accepts (`--k`, `--f`, `--a`); the gated screen accepts the exact covering pathspec instead of rejecting its quoted `*`; the quoted-string scan covers only shells, interpreters and exec-style wrappers (`grep "git stash"`, `gh ... --body "..."`, `printf`, `sed` are no longer refused); `git clean -n` / `--dry-run` is allowed. Not covered, documented: git subcommands that execute a string (`rebase -x`, `submodule foreach`, `bisect run`, `difftool -x`, `fetch --upload-pack=`), executing environment variables (`GIT_EXTERNAL_DIFF`, `GIT_PAGER`, `GIT_EDITOR`, `GIT_SSH_COMMAND`), executing config keys beyond the listed ones (`remote.*.uploadpack`, `uploadpack.packObjectsHook`, `core.alternateRefsCommand`, `merge.*.driver`, `core.gitProxy`, `protocol.ext.allow` with `ext::` URLs), `deno eval` in raw mode, and commands built by string arithmetic in an interpreter.
- Bash guard, review round 1 (#2493): alias chains have no depth limit (a cycle is refused); backslash-built words (`g\it`, `st\ash`) are read; `restore --staged` is index-only only when every flag is known (`--wor`, `-SW` count as worktree); more interpreters and any quoted string next to a guarded verb are scanned; git config keys that execute commands (`core.fsmonitor`, `core.hooksPath`, `diff.external`, `include.path`, ...) are refused through `-c`, `--config-env` and `git config`; an alias over a git builtin is not expanded; the covering exclusion is now `':(top,exclude,glob)**/.nax/**'` (the literal `:!.nax` only counts while the root `.nax` is the only one); `checkout -f`, `switch -f`, `reset --keep|--merge`, `clean`, `checkout-index -a -f` and `read-tree -u --reset` are refused while a `.nax/` exists; an expansion head needs a `git` token in the segment. A `.nax/` below the root, for example a test fixture within three levels, makes `git stash` refused for the whole repository. The nested scan caches a found `.nax` but re-scans an empty result after one second.
- Native errors: a `quota` kind from `@nathapp/nax-ai` (usage-limit and token-plan 429s) now maps to
  `fail-quota` instead of a transient rate limit.

## [0.87.1] - 2026-10-12

- No changes in this package. Released in lockstep with the other nax packages.

## [0.87.0] - 2026-10-11

- No changes in this package. Released in lockstep with the other nax packages.

## [0.86.0] - 2026-10-10

- No changes in this package. Released in lockstep with the other nax packages.

## [0.85.1] - 2026-10-10

### Added

- `nativeBackend({ compaction })`: `{ enabled?, compactAtPercent?, keepRecentPercent? }`, validated with the same schema as nax's `execution.compaction` (integer percentages of the context window, 50-99 and 5-79, `keepRecentPercent` at least 20 points below `compactAtPercent`). An invalid value throws `AGENT_SESSION_INVALID_OPTIONS`. `compactionSettingsSchema`, `DEFAULT_COMPACTION` and `resolveCompaction` are on `./internal` for nax and the ACP server (#2427).

### Changed

- Behaviour change: conversational sessions (`createAgentSession`, `resumeAgentSession`) now compact their history by default, as `nax run` does. A history past `compactAtPercent` (default 90) of the window is summarised before the round trip, and a context-overflow error is compacted and retried once, so long chats no longer end `errored` at the window. Each compaction adds one billed summary call; it emits no `usage` event. The existing `compaction` event (`reason: "proactive" | "overflow"`) is now emitted on the session stream, and the stored transcript after the turn is the compacted history. Pass `compaction: { enabled: false }` to `nativeBackend` for the old behaviour (#2427).

### Fixed

- Secret redaction now masks values under secret-named keys in JSON text (`{"apiKey": "..."}`, including JSON escaped inside a JSON string) and in env, dotenv, shell and YAML-style lines (`API_TOKEN=...`, `export KEY="..."`, `password: ...`, `Authorization: Bearer ...`), keeping the key and structure. This reaches `tool_result.preview`, `tool_call.input` and the run log. Usage counts (`tokens`, `max_tokens`) and references (`$VAR`, `process.env.X`) are left alone (#2346).

## [0.85.0] - 2026-10-09

### Added

- `listProviderModels(providerId, catalogOverrides?)` and `ProviderModel`: the tool-capable models the catalog offers for one provider, as plain data (#2414).

## [0.84.0] - 2026-10-09

- Versioning: released in lockstep with `@nathapp/nax`, `@nathapp/nax-ai` and the other agent package at one shared version, starting at 0.84.0 (previously 0.3.x).

### Added

- `createTerminalAuthInteraction({ log, style?, openUrl? })`, `PromptCancelledError`, `TerminalStyle` and `PLAIN_STYLE`: the terminal login UI (hidden secret entry, arrow-key picker, browser handoff for OAuth), moved from the nax CLI so `nax-agent login` shares it (S5-4).
- `loginProviderIds()`: the providers `runLogin` can log in to (S5-4).
- `displayToolInput` and `toolResultPreview`: the live tool-display masking, for replaying stored transcripts (S5-1).
- `answerable?: false` on the `approval_requested` and `question` session events, set for profile auto-decisions and noted questions (S5-2).
- `carryHistoryAcrossModels` (`nativeBackend` option and `OpenSessionOpts`): keep a session's history across a model change; each assistant message records its origin model (S5-3).

## [0.3.1] - 2026-10-07

### Added

- `attachTurnSpend(err, spend)` and `readTurnSpend(err)`, with the `FailedTurnSpend` type: a backend attaches the spend a failed turn had already incurred to the error it throws, and the turn's `turn_end` reports it (#2367).
- `OpenSessionOpts.toolAudit` (optional `{ dir, header }`): the tool-audit ledger location and header for an S1 adapter that writes its own ledger (nax's ACP adapter, S4b). nax-agent itself does not read it; native takes its sink from coding-tool support.
- `resultBytes` (optional) on the `tool_result` turn event: the UTF-8 byte length of the full result before the preview cap.
- `ToolAuditHeader` is exported from the package entry.
- `AGENT_SESSION_RATE_LIMITED` error code (a backend's rate-limited turn).
- `tool_progress` turn event: a running tool's liveness beat (no content), for S1 callers such as nax's idle watchdog. The session facade does not forward it as a session event.

### Fixed

- `turn_end` of an errored, cancelled or timed-out turn carries `costSource` when the failed turn's spend says how it was priced (#2367).

## [0.3.0] - 2026-10-06

The backend seam for S4. Breaking: `createAgentSession` takes a `SessionBackend`. nax behaviour unchanged.

### Changed

- **Breaking:** `CreateAgentSessionOptions.backend` is a `SessionBackend` (was `"native"`). `model`, `credentials`, `catalogOverrides`, `loopHandlers`, `hostPorts`, `bashApproval` and `allowUnsandboxed` move into `nativeBackend({ ... })`. A native-only key at the top level is `AGENT_SESSION_INVALID_OPTIONS`.
- `resumeAgentSession` refuses a document written by another backend kind (`AGENT_SESSION_BACKEND_MISMATCH`); documents without a `backend` field are native.

### Added

- `SessionBackend`, `BackendOpenContext`, `OpenedBackend`, `BackendInfo`, `TurnContribution`, `SessionAskPort`, `ApprovalRequest`, and `nativeBackend` with `NativeBackendOptions`. `AgentSession.backend` reports the backend's kind and capabilities.
- The `ask` profile: every Write, Edit, Delete, GitCommit and Bash is approved through `answer()`; it requires `bashApproval: "gated"` and the sandbox floor of `full`.
- `ApprovalDecidedBy` gains `"profile"`; `usage` and `turn_end` gain `costSource` (`computed` | `reported` | `unpriced`; `CostSource`); `TurnResult` gains `costSource`.
- Error codes `AGENT_SESSION_BACKEND_UNAVAILABLE`, `AGENT_SESSION_AUTH_REQUIRED`, `AGENT_SESSION_CAPABILITY_UNSUPPORTED`, `AGENT_SESSION_BACKEND_MISMATCH`.
- `TranscriptDoc.backend` and `TranscriptDoc.acp` (`TranscriptAcpRecord`), optional and additive (schemaVersion stays 1).
- `TranscriptAcpRecord.costUsd`: the ACP agent's cumulative cost reading at the session's last priced turn, so a resumed ACP session prices its next turn from it.
- Backend kit on `.`: `redactSecrets`, `capStrings`, `killProcessGroup`, `isProcessAlive`, `TOOL_CALL_INPUT_BYTES`, `TOOL_RESULT_PREVIEW_BYTES`, `createStderrTail` (`StderrTail`), and `NaxError`, the base class of `AgentSessionError`, so a backend can throw codes outside `AgentSessionErrorCode` (S4 spec §5.7).
- `getLogger` on `.`: the logger the host installed with `setAgentLogger`, or a silent no-op, so a backend can log through the host's logger.
- `SessionAskPort.askQuestion(text, { signal })`: an extra abort source combined with the turn signal, as `ApprovalRequest.signal` is for approvals, so a backend can settle a question when its own request scope ends (S4 spec §6.3 step 5).

## [0.2.0] - 2026-10-05

The conversational session API for embedders. nax behaviour unchanged.

### Added

- `createAgentSession` and `resumeAgentSession`: a multi-turn session with streamed `SessionEvent`s, embedder tools (`EmbedderTool`, approval `"never" | "always"`), approvals and questions answered with `session.answer()`, `cancel()`, `close()`, and the `none` / `read` / `full` tool profiles. Types: `AgentSession`, `CreateAgentSessionOptions`, `AgentSessionHostPorts`, `AgentSessionProfile`, `EmbedderToolContext`, `EmbedderToolResult`, `SessionEvent`, `SessionEventBase`, `SessionEventBody`, `TurnEndStatus`, `ApprovalDecidedBy`, `AnswerReply`, `AnswerStatus`. Errors: `AgentSessionError` with `AgentSessionErrorCode` (`AGENT_SESSION_*`).
- `resumeAgentSession` reopens a stored session after a restart; a turn the dead process left running is reported as `lastTurn.status: "interrupted"`.
- Facade sessions retry a transient provider fault after text has streamed (3 attempts) and emit `stream_reset` for the voided deltas.
- The `TranscriptStore` port: `TranscriptDoc`, `TurnMarker`, `createFileTranscriptStore`, `createMemoryTranscriptStore` (`MemoryTranscriptStore`). `OpenSessionOpts` gains `transcriptStore`, `retainOnClose` and `systemPrompt`.
- Native model calls stream. `SendTurnOpts.onTurnEvent` receives `TurnEvent`s (`TurnEventSink`): text and thinking deltas, `stream_reset`, `tool_call`, `tool_result`, per-call `usage` and `compaction`. Payloads are redacted and byte-capped.
- Per-session credential sources (`CredentialSource`: `memory`, `exec`) and adapter-owned clients (`NativeSessionAdapterOptions`); `AuthStamp.source` may be `memory`.
- The loop-handler and loop-event types are public on `.`: `LoopHandlerSet`, `LoopHandlerEntry`, `LoopHandlerContext`, `LoopEvent`, `LoopEventMap`, `PayloadOf`, `PatchOf`, `ExternalHandlerOf`, `CompleteCallOptions` and the `Before*` / `After*` / `TransformContext*` payload, patch and outcome types. So are the command-interceptor types `CommandInterceptor`, `InterceptRequest`, `InterceptResult`, `ShellInterceptRequest` and `ShellInterceptResult`.
- The `OwnedPathsPolicy` host port with `EMPTY_OWNED_PATHS_POLICY` and `OwnedBashCandidate`: which paths the host owns the writes to, and how its refusals read. nax supplies its own policy; an embedder that injects nothing gets the empty policy.

### Changed

- `resolveWithin` gains a required third parameter (`ownedPaths`). `SandboxPolicyInput` gains `ownedPaths` (required) and `projectStateDir` (optional), and `buildSandboxPolicy` follows.
- Three `ProtectedPathsPolicy` fields (`projectStateDir`, `credentialDir`, `trustStoreFile`) become optional; the sandbox skips the absent ones.
- `Read`, `Glob` and `Grep` refuse a symlink-resolved host credential directory or trust-store file when the workdir contains it, regardless of grant.
- `./internal` (outside semver): the module-scope native session maps are replaced by a per-adapter `NativeSessionState`.

## [0.1.0] - 2026-10-03

First published version. Extracted from nax, where it was the native agent.

### Added

- The session contract, the native session adapter and `nativeComplete`, the tool set, permission
  resolution, the OS sandbox, command-safety and the cost core, behind `@nathapp/nax-agent`.
- Process-wide slots: `setAgentLogger`, `configureCredentials`, and `setAgentRuntime` with a Node
  default (`nodeRuntime`).
- Host ports: `runDeclaredCommand`, `ProtectedPathsPolicy`, `commandInterceptor`.
- `@nathapp/nax-agent/internal`, nax-only and outside semver.
- `api/nax-agent.api.txt`: the built public API, checked in CI.

### Notes

- Requires Node.js >= 22.19.0. No Bun APIs ship in the package.
- `.` exports no `_`-prefixed name; test seams and reset hooks are on `./internal` only.
