# SPEC: MCP TypeScript SDK v1 to v2

## Summary

Move every MCP SDK use in nax from the v1 package `@modelcontextprotocol/sdk` (^1.32.1) to the v2 packages
`@modelcontextprotocol/client`, `@modelcontextprotocol/server` and `@modelcontextprotocol/core` (2.4.0), with no
change in behaviour. Three packages use the SDK: `nax-agent-acp` (the MCP tool host, a server that offers a
session's embedder tools to an ACP agent), `nax-agent` (the MCP client: `connectMcp` and its transports) and `nax`
(dependency checks and a test fixture). Approved design: `docs/superpowers/specs/2026-12-06-mcp-sdk-v2-design.md`.

## Motivation

v2 is the SDK's stable line and replaces the single v1 package; new spec work (the 2026-07-28 revision, the
`AuthProvider` interface, RFC 9207 `iss` validation, enforced `https:` token endpoints) lands only there. nax's
next MCP features (the SSE transport, resources and prompts, OAuth servers) are built on v2, so moving first
keeps a regression from this move separate from any feature bug.

## Design

### Packages (installed before the run)

The maintainer commits the manifest changes and `bun.lock` on the feature branch before `nax run` (a story
session has no network). The declarations during the run:

| Package | `dependencies` | `devDependencies` |
|:--|:--|:--|
| `packages/nax-agent-acp` | `@agentclientprotocol/sdk`, `@modelcontextprotocol/server` ^2.4.0, `zod` (v1 `@modelcontextprotocol/sdk` already removed) | `@modelcontextprotocol/client` ^2.4.0 |
| `packages/nax-agent` | `@modelcontextprotocol/client` ^2.4.0, `@modelcontextprotocol/core` ^2.4.0, `zod`, v1 `@modelcontextprotocol/sdk` (kept until after the run) | `@modelcontextprotocol/server` ^2.4.0 |
| `packages/nax` | `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `@modelcontextprotocol/server` (^2.4.0 each; nax declares every runtime dependency of the two packages it bundles), v1 `@modelcontextprotocol/sdk` (kept until after the run) | |

nax-agent-acp's manifest is final before the run because US-001 owns every v1 import in that package (until
US-001 lands, that package's v1 imports do not resolve, so no other story depends on them); nax-agent and nax keep v1 declared so their v1 imports resolve until US-002 and US-003 move them. The
maintainer removes v1 from those two manifests after the run (see Out of Scope).

Where the v2 symbols live (checked in the 2.4.0 tarballs):

- `@modelcontextprotocol/client`: `Client`, `StreamableHTTPClientTransport`, `InMemoryTransport`, `SdkError`,
  `SdkErrorCode`, `ProtocolError`, types `Tool`, `CallToolResult`, `Transport`.
- `@modelcontextprotocol/client/stdio`: `StdioClientTransport`, `getDefaultEnvironment`.
- `@modelcontextprotocol/core`: `ListToolsResultSchema`, `ToolSchema` (zod schemas; the client and server
  packages do not re-export them).
- `@modelcontextprotocol/server`: `Server`, `WebStandardStreamableHTTPServerTransport`, `InMemoryTransport`, types
  `Tool`, `CallToolResult`. Request handlers are registered by method string (`"tools/list"`, `"tools/call"`).
- `@modelcontextprotocol/server/stdio`: `StdioServerTransport` (test fixtures).

### Integration

The baseline shapes below exist only to locate the code. They are never the interface to implement.

Read only (unchanged by this feature):
- `McpTransportConfig`, `McpConnection`, `ConnectMcpOptions`, `McpCallOptions`, `McpToolInfo`
  (`packages/nax-agent/src/mcp/types.ts`): SDK-free public types; they stay SDK-free.
- `McpCallError`, `McpConnectError` (`packages/nax-agent/src/mcp/errors.ts`).
- `resultText` (`packages/nax-agent/src/mcp/result-text.ts`).
- `ToolCalls` (`packages/nax-agent-acp/src/client/tool-calls.ts`) list/call/drain behaviour.

Changed:

- `packages/nax-agent-acp/src/client/tool-host.ts` `serveMcp`
  - Baseline: a fresh v1 `Server` per POST with handlers registered on `ListToolsRequestSchema` /
    `CallToolRequestSchema`, a v1 `StreamableHTTPServerTransport({ enableJsonResponse: true })` driven by
    `transport.handleRequest(req, res, body)` on `node:http` objects; `res.on("close")` aborts the call's signal.
  - Target: a fresh v2 `Server` per POST with handlers on `"tools/list"` / `"tools/call"`, served through
    `WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })` behind a small `node:http` to
    `Request` bridge inside `tool-host.ts`. The bridge hands MCP the body the gate already read and capped, writes
    the `Response` status, headers and body back to `res`, and settles when `res` closes (v2's JSON-response
    promise is not resolved by `transport.close()`, so the bridge must not await it past a close). The call's
    signal still aborts when `res` closes or the host stops. Responses stay JSON (`content-type:
    application/json`), not an SSE stream. The server keeps v2's default supported protocol versions, which are
    the same five 2025 versions v1 answered.
- `packages/nax-agent-acp/src/client/tool-calls.ts`: `Tool` and `CallToolResult` types from
  `@modelcontextprotocol/server` instead of v1 `types.js`.
- `packages/nax-agent/src/mcp/transport.ts` `_mcpTransportDeps.create`
  - Baseline: builds v1 `StdioClientTransport` (with `getDefaultEnvironment()` overlay, piped stderr tail) and
    v1 `StreamableHTTPClientTransport` (`requestInit.headers`, optional `fetch`, `terminateSession` on close).
  - Target: the same two transports from `@modelcontextprotocol/client/stdio` and `@modelcontextprotocol/client`,
    same options, same `TransportHandle` shape.
- `packages/nax-agent/src/mcp/connect.ts`
  - Baseline: `listPage` calls `client.request({method:"tools/list"}, LenientListToolsSchema, ...)` where
    `LenientListToolsSchema` extends v1 `ListToolsResultSchema`/`ToolSchema` with untyped `annotations`, then
    calls the private v1 `client["cacheToolMetadata"](page.tools)` so v1 `callTool` validates
    `structuredContent` against each tool's `outputSchema`. `callTool` passes `undefined` as a result schema.
    `connectFailure` classifies `McpError` with `ErrorCode.RequestTimeout` as a timeout.
  - Target: `LenientListToolsSchema` built from `@modelcontextprotocol/core`'s `ListToolsResultSchema` and
    `ToolSchema`, still sent through `client.request`. No private member of `Client` is read or called. The raw
    listed tool entries are kept by name, and `callTool` takes `(params, options)` with the listed entry passed
    as the `toolDefinition` call option, so v2 validates `structuredContent` against that tool's `outputSchema`.
    `connectFailure` classifies as a timeout: `deadline.aborted`, or `error instanceof SdkError` with
    `error.code === SdkErrorCode.RequestTimeout`. A JSON-RPC error with code `-32001` sent by a server is no
    longer read as a timeout (v2 has no protocol-level timeout code); it reports the server's message.
- `packages/nax/scripts/check-package-boundaries.ts` `ACP_SRC_DEPS`
  - Baseline: `new Set([ACP_SDK, "@modelcontextprotocol/sdk", "zod"])`.
  - Target: `new Set([ACP_SDK, "@modelcontextprotocol/server", "zod"])`.

### Approach

One move, client and server together (design approach A). Moving only the client would leave nax bundling two
SDKs; folding the move into the SSE feature would mix a no-behaviour change with new behaviour.

### Test strategy

Most ACs pin behaviour that v1 already has: they are regression guards that pass before and after the move. The
red-first anchors are the US-001 content-type AC (v2's default would answer an SSE stream), the US-002
outputSchema-compile AC (v1 failed the whole connect), and the US-003 boundary and bundling ACs. The new US-002
tests go in `packages/nax-agent/test/unit/mcp/connect.test.ts`, using hooks the shared test servers gain.

### Error text

v1 prefixed protocol errors with `MCP error <code>: `; v2 `ProtocolError` and `SdkError` carry the bare message.
The prefix is not re-created. nax's own wording stays: `MCP connect failed: <reason>`,
`timed out after <N> ms`, `MCP call <name> failed: <message>`.

### Failure Handling

| Failure | Behaviour after the move |
|:--|:--|
| A request times out during connect | `McpConnectError` whose message is `MCP connect failed: timed out after <timeoutMs> ms` |
| A tool call times out | `McpCallError` whose message starts `MCP call <name> failed:` and contains `Request timed out` |
| A tool with an `outputSchema` returns no `structuredContent` and `isError` is not true | `McpCallError` (the call does not return a result) |
| A tool's `structuredContent` does not match its `outputSchema` | `McpCallError` |
| A listed tool's `outputSchema` cannot be compiled | connect succeeds; a call to that tool throws `McpCallError` before any request is sent (v2 difference: v1 failed the listing) |
| A listed tool's `annotations.readOnlyHint` is not a boolean | the tool is kept, without `readOnly` (the page is not rejected) |
| The tool host gate refuses (path, method, Host, Origin, token, body size, invalid JSON) | the same status codes as today (404, 405, 403, 401, 413, 400), before MCP is involved |
| The agent closes the HTTP request while a tool call runs | the call's signal aborts with `TurnEndAbort` and the request handling settles |

## Out of Scope

- The maintainer adds the v2 packages listed in Design to the three `package.json` files, removes `@modelcontextprotocol/sdk` from `packages/nax-agent-acp/package.json`, and commits `bun.lock` on the feature branch before the run; no story edits a `package.json` or `bun.lock`.
- The maintainer runs `bun run test:node` in `packages/nax-agent` and `packages/nax-agent-acp` after the run; no story runs the Node leg.
- The maintainer removes `@modelcontextprotocol/sdk` from `packages/nax-agent/package.json` and `packages/nax/package.json` and updates `bun.lock` after the run; no story removes a dependency.
- The maintainer updates the dependency line in `.nax/mono/packages/nax-agent-acp/context.md` to name `@modelcontextprotocol/server` and runs `nax generate` after the run; no story edits `.nax/` or the generated `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `codex.md` files.
- SSE transport support for MCP servers (a later feature).
- MCP resources and prompts (a later feature).
- OAuth for MCP servers, including the v2 `AuthProvider` interface (a later feature).
- The 2026-07-28 protocol revision: neither the client nor the tool host opts into `server/discover`, per-request `_meta` or `subscriptions/listen`.
- Re-creating v1's `MCP error <code>: ` message prefix.
- Reading a server-sent JSON-RPC error with code `-32001` as a timeout.
- Any change to public exports or the api snapshots of `@nathapp/nax-agent` and `@nathapp/nax-agent-acp`.
- Adding `@modelcontextprotocol/node`, `hono` or `@hono/node-server` as a dependency of any package.
- Any change to the tool host gate (path, method, Host, Origin, bearer token, body caps) or its status codes; the gate cases not restated as ACs here (another host's token, a wrong Host header, a streamed body over the cap, a query string on the path) stay pinned by the existing `packages/nax-agent-acp/test/unit/client/tool-host.test.ts`.

## Stories

1. **US-001: nax-agent-acp tool host on v2** — `Workdir: packages/nax-agent-acp` — no dependencies. The tool
   host serves each POST with a v2 `Server` through `WebStandardStreamableHTTPServerTransport` with JSON responses
   behind a `node:http` bridge; `tool-calls.ts` takes its types from `@modelcontextprotocol/server`; the package's
   test client, fixtures, packaging tests and packed-package test move to the v2 package names.
2. **US-002: nax-agent MCP client on v2** — `Workdir: packages/nax-agent` — no dependencies. `transport.ts` and
   `connect.ts` import from `@modelcontextprotocol/client`, `@modelcontextprotocol/client/stdio` and
   `@modelcontextprotocol/core`. The lenient tools/list schema is rebuilt on core's schemas, the private
   `cacheToolMetadata` reach is replaced by the `toolDefinition` call option, the timeout classification uses
   `SdkError`, and nax-agent's test servers, fixtures and packed-package test move to the v2 packages.
3. **US-003: nax checks and fixtures on v2** — `Workdir: packages/nax` — depends on US-001, US-002. The package
   boundary check admits `@modelcontextprotocol/server` (not `@modelcontextprotocol/sdk`) in nax-agent-acp source,
   and nax's MCP test fixture moves to `@modelcontextprotocol/server`.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent-acp/src/client/tool-host.ts` — the gate and the per-POST MCP server
- `packages/nax-agent-acp/src/client/tool-calls.ts` — the tool list and call handler the server delegates to
- `packages/nax-agent-acp/test/unit/client/tool-host.test.ts` — gate, round-trip and abort behaviour to keep
- `packages/nax-agent-acp/test/helpers/mcp-client.ts` — the test MCP client
- `packages/nax-agent-acp/test/unit/server/mcp/bridge-integration.test.ts` — connects nax-agent's client to the echo fixture server
- `docs/superpowers/specs/2026-12-06-mcp-sdk-v2-design.md` — the approved design

**US-002**
- `packages/nax-agent/src/mcp/connect.ts` — the client, lenient listing, metadata cache reach, timeout classification
- `packages/nax-agent/src/mcp/transport.ts` — stdio and streamable-HTTP transport construction
- `packages/nax-agent/test/helpers/mcp-servers.ts` — the in-process test servers import the v1 server, v1 request schemas, v1 InMemoryTransport and the v1 node:http StreamableHTTPServerTransport; they move to @modelcontextprotocol/server (handlers by method string, InMemoryTransport from the v2 package). httpServer() moves to WebStandardStreamableHTTPServerTransport served by Bun.serve (Request in, Response out; no node bridge needed in a test), and keeps its four behaviours: stateful sessions (a session id generator and one transport per session id), capture of every request's headers, counting of DELETE requests, and close() closing every transport before the server stops. FixtureTool gains an optional outputSchema, an optional structuredContent result and a hook that makes tools/list answer a JSON-RPC error, serving the same tools and pages as before.
- `packages/nax-agent/test/unit/mcp/connect.test.ts` — the behaviour this story must keep
- `packages/nax-agent/test/unit/mcp/connect-http.test.ts` — header, DELETE-on-close and down-server behaviour over HTTP

**US-003**
- `packages/nax/scripts/check-package-boundaries.ts` — `ACP_SRC_DEPS`
- `packages/nax/scripts/lib/agent-bundling.ts` — the rule that nax declares its bundled packages' dependencies
- `packages/nax/test/fixtures/mcp/fake-server.ts` — nax's MCP test server
- `packages/nax/test/integration/mcp/stdio-server.test.ts` — a consumer of the fake server

### Creates

**US-001**
None.

**US-002**
None.

**US-003**
None.

### Modifies

**US-001**
- `packages/nax-agent-acp/test/helpers/mcp-client.ts` — the test client imports the v1 Client and its HTTP transport; it moves to @modelcontextprotocol/client with the same calls.
- `packages/nax-agent-acp/test/fixtures/mcp-echo-server.mjs` — the echo fixture server imports v1; it moves to @modelcontextprotocol/server, answering the same tool.
- `packages/nax-agent-acp/test/fixtures/fake-agent/mcp.ts` — the fake agent's MCP client imports v1; it moves to @modelcontextprotocol/client.
- `packages/nax-agent-acp/test/unit/client/tool-calls-abandoned.test.ts` — imports the CallToolResult type from v1 types.js; it moves to @modelcontextprotocol/server with the same assertions.
- `packages/nax-agent-acp/test/unit/client/tool-host-instructions.test.ts` — imports LATEST_PROTOCOL_VERSION from v1 types.js; it moves to the LATEST_PROTOCOL_VERSION export of @modelcontextprotocol/server and still asserts the initialize instructions.
- `packages/nax-agent-acp/test/unit/client/tool-host.test.ts` — gains the content-type and initialize-version ACs of US-001; existing gate, round-trip and abort assertions stay unchanged.
- `packages/nax-agent-acp/test/unit/packaging/release-metadata.test.ts` — the exact runtime dependency list read from the real manifest names @modelcontextprotocol/sdk; it now names @agentclientprotocol/sdk, @modelcontextprotocol/server and zod (the manifest the maintainer committed before the run).
- `packages/nax-agent-acp/test/unit/packaging/stage-manifest.test.ts` — the sample manifest's dependencies name @modelcontextprotocol/sdk; they now name @modelcontextprotocol/server with the same staging assertions.
- `packages/nax-agent-acp/test/node/pack-smoke.test.ts` — the clean consumer install lists only the packed tarballs and type packages; it adds @modelcontextprotocol/client@^2.4.0 because the copied fake-agent fixture imports it and it is only a devDependency of nax-agent-acp.

**US-002**
- `packages/nax-agent/test/helpers/mcp-servers.ts` — the in-process test servers import the v1 server, v1 request schemas and v1 InMemoryTransport; they move to @modelcontextprotocol/server (handlers by method string, InMemoryTransport from the v2 package) and FixtureTool gains an optional outputSchema, an optional structuredContent result and a hook that makes tools/list answer a JSON-RPC error, serving the same tools and pages as before.
- `packages/nax-agent/test/unit/mcp/connect.test.ts` — the dynamic import of v1 inMemory.js (the never-answers-initialize case) moves to the v2 InMemoryTransport, and the file gains the outputSchema, compile-failure and tools/list-error ACs of US-002; no existing assertion about returned tools, results or nax's own error wording changes.
- `packages/nax-agent/test/unit/mcp/entry-isolation.test.ts` — the MCP-entry assertion expects the v1 client module to be reachable; it now expects @modelcontextprotocol/client and @modelcontextprotocol/client/stdio to be reachable from @nathapp/nax-agent/mcp, and the light-entry assertions keep refusing every @modelcontextprotocol specifier.
- `packages/nax-agent/test/fixtures/mcp/stdio-server.mjs` — the stdio fixture server imports v1; it moves to @modelcontextprotocol/server and its stdio subpath, answering the same tools.
- `packages/nax-agent/test/node/fixtures/packed-mcp-server.mjs` — the packed-package fixture server imports v1; it moves to @modelcontextprotocol/server and its stdio subpath, answering the same tools.
- `packages/nax-agent/test/node/pack-smoke.test.ts` — the clean consumer install lists only the packed tarballs and type packages; it adds @modelcontextprotocol/server@^2.4.0 because the copied packed-mcp-server fixture imports it and it is only a devDependency of nax-agent.

**US-003**
- `packages/nax/test/unit/scripts/check-package-boundaries.test.ts` — cases that expect the v1 package to be allowed in nax-agent-acp source now expect @modelcontextprotocol/server to be allowed and the v1 package to be refused, and the pinned message becomes "nax-agent-acp src/ may import only @agentclientprotocol/sdk, @modelcontextprotocol/server, zod".
- `packages/nax/test/unit/scripts/agent-bundling.test.ts` — the synthetic manifests name the v1 package at ^1.30.0; they now name @modelcontextprotocol/server at ^2.4.0, and the expected failure text names that package, with the same bundling rule asserted.
- `packages/nax/test/fixtures/mcp/fake-server.ts` — nax's fake MCP server imports v1; it moves to @modelcontextprotocol/server and its stdio subpath, answering the same tools.

### Seams

None: no story introduces a symbol another story calls. US-003 depends on US-001 and US-002 because
`ACP_SRC_DEPS` refuses `@modelcontextprotocol/server` in nax-agent-acp source until US-003 changes it, and its
bundling fixtures describe the manifests the first two stories run against.
Between US-001 and US-003, `bun run check:package-boundaries` in `packages/nax` reports the nax-agent-acp
source import of `@modelcontextprotocol/server`; US-001 and US-002 run their own package's gates, which do not
include that check, and US-003 clears it. Between US-001 and US-002, nax-agent's v1 client talks to US-001's
v2 echo fixture server in `bridge-integration.test.ts`; both speak the same 2025 protocol versions, so that test
is expected to pass unchanged.

## Acceptance Criteria

### US-001 — nax-agent-acp tool host on v2

- `[unit]` a `tools/list` request with the host's token to `createToolHost(...).start()`'s URL answers 200 with exactly the session's tools from `ToolCalls.list()`.
- `[unit]` a `tools/list` request with the host's token answers with response header `content-type` starting `application/json`.
- `[unit]` a `tools/call` request with the host's token runs `ToolCalls.call` with the request's tool name and arguments and answers its result.
- `[unit]` an MCP `initialize` to a host created with `instructions: "use the tools"` answers `instructions` equal to `"use the tools"`.
- `[unit]` an MCP `initialize` to a host created without `instructions` answers no `instructions` field.
- `[unit]` an MCP `initialize` requesting protocol version `2025-11-25` answers protocol version `2025-11-25`.
- `[unit]` an MCP `initialize` requesting protocol version `2025-03-26` answers protocol version `2025-03-26`.
- `[unit]` a `server/discover` request with the host's token answers a JSON-RPC error, not a discovery result (regression guard).
- `[unit]` closing the HTTP request while a `tools/call` is running aborts the signal `ToolCalls.call` received, with a `TurnEndAbort` reason.
- `[unit]` closing the HTTP request while a `tools/call` is running lets the host's `stop()` resolve within its bounded close wait.
- `[unit]` `stop()` while a `tools/call` is running aborts the signal `ToolCalls.call` received.
- `[unit]` a request body of exactly `MAX_BODY_BYTES - 1024` bytes of valid JSON-RPC reaches the MCP server and is answered 200.
- `[unit]` a request with a declared `content-length` over `MAX_BODY_BYTES` answers 413 and `ToolCalls.call` is not invoked.
- `[unit]` a request with an `Origin` header answers 403 even with the host's token, and `ToolCalls.call` is not invoked.
- `[unit]` a `tools/list` request with no `Authorization` header answers 401.
- `[unit]` a GET to the host's `/mcp` path answers 405 with header `allow: POST`.
- `[unit]` a POST whose body is not valid JSON answers 400.
- `[integration]` an ACP session whose agent is the fake agent calls an embedder tool through the tool host and the embedder's handler receives that call's arguments.

Build/static gate note (US-001): the bridge in `tool-host.ts` is split into small helpers so `check:complexity` and `check:file-sizes` in `check:all` stay within their ratchets. The `pack-smoke.test.ts` edit runs only under the Node leg (`bun run test:node`), which no story gate runs; the maintainer runs it after the run. no source or test file in `packages/nax-agent-acp` imports `@modelcontextprotocol/sdk`; verified by `bun run typecheck` in `packages/nax-agent-acp` (the v1 package is no longer declared there, so an import fails to resolve).

### US-002 — nax-agent MCP client on v2

- `[unit]` `connectMcp` over an in-memory transport to a server listing tools across two pages returns every tool of both pages in `connection.tools`.
- `[unit]` `connectMcp` keeps a listed tool whose `annotations.readOnlyHint` is the string `"yes"` and gives it no `readOnly` key, while the other tools on that page are still returned.
- `[unit]` `connectMcp` returns `connection.instructions` equal to the server's `initialize` instructions string.
- `[unit]` `connection.call` for a tool declaring an `outputSchema` returns the result text when the tool's `structuredContent` matches that schema.
- `[unit]` `connection.call` throws `McpCallError` when a tool declaring an `outputSchema` returns a result with no `structuredContent` and `isError` not true.
- `[unit]` `connection.call` throws `McpCallError` when a tool's `structuredContent` does not match its declared `outputSchema`.
- `[unit]` `connectMcp` succeeds against a server listing a tool whose `outputSchema` cannot be compiled, and `connection.call` for that tool throws `McpCallError` without the server receiving a `tools/call` request.
- `[unit]` `connection.call` returns the result text, with no throw, for a tool that declares no `outputSchema` and returns only text content.
- `[unit]` `connection.call` for a tool that never answers throws `McpCallError` whose message starts `MCP call hang failed:` and contains `Request timed out` once `timeoutMs` elapses.
- `[unit]` `connectMcp` against a server that never answers its first request throws `McpConnectError` whose message is `MCP connect failed: timed out after <timeoutMs> ms`.
- `[unit]` `connectMcp` against a server whose `tools/list` answers a JSON-RPC error throws `McpConnectError` whose message starts `MCP connect failed:` and contains the server's error message.
- `[unit]` `_mcpTransportDeps.create` for a `stdio` config returns a handle whose `pid()` is a number once the transport has started and whose `stderrTail()` returns at most `STDERR_TAIL_BYTES` bytes of the child's stderr.
- `[unit]` `connection.close()` on an HTTP connection sends one DELETE to the server's MCP endpoint, counted by the HTTP test server.
- `[unit]` `_mcpTransportDeps.create` for an `http` config with a `fetch` option sends every request of the connection through that `fetch`, with the configured headers on each request.
- `[integration]` `connectMcp` over stdio to the fixture server `test/fixtures/mcp/stdio-server.mjs` lists its tools and a `connection.call` returns the fixture's text result.

Build/static gate note (US-002): the `pack-smoke.test.ts` edit runs only under the Node leg (`bun run test:node`), which no story gate runs; the maintainer runs it after the run. `bun run typecheck` and `bun run check:all` in `packages/nax-agent`; the import-reachability update to `entry-isolation.test.ts` is authorised in Modifies. No file in `packages/nax-agent` imports `@modelcontextprotocol/sdk` after this story; the maintainer's post-run removal of the v1 declaration makes typecheck enforce it.

### US-003 — nax checks and fixtures on v2

- `[unit]` the package boundary check reports no violation for a nax-agent-acp source file importing `@modelcontextprotocol/server`.
- `[unit]` the package boundary check reports a violation for a nax-agent-acp source file importing `@modelcontextprotocol/sdk`, with the message `nax-agent-acp src/ may import only @agentclientprotocol/sdk, @modelcontextprotocol/server, zod`.
- `[unit]` the package boundary check reports a violation for a nax-agent-acp source file importing `@modelcontextprotocol/client`.
- `[unit]` `checkAcpBundling` reports `nax-agent-acp depends on @modelcontextprotocol/server@^2.4.0; nax must declare the same in dependencies (found undefined)` for a nax manifest missing that dependency.
- `[integration]` nax's MCP stdio integration test connects to `test/fixtures/mcp/fake-server.ts` and lists the fixture's tools.

Build/static gate note (US-003): `bun run check:all` in `packages/nax` runs the boundary and bundling checks over the real manifests.
