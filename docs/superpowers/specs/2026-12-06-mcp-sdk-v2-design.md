# MCP TypeScript SDK v1 to v2 (design)

Date: 2026-12-06. Status: approved 2026-12-06.

## 1. Intent

nax speaks MCP through the v1 TypeScript SDK (`@modelcontextprotocol/sdk` ^1.32.1). The SDK's stable
line is now v2 (`@modelcontextprotocol/client` / `server` / `core` 2.4.0), which replaces the single v1
package and is where new spec work lands (the 2026-07-28 revision). This change moves nax to v2 with
**no change in behaviour**. It is step 0 of a series that closes nax's MCP gaps against other coding
agents; the later steps build on v2:

1. SSE servers (the deprecated HTTP+SSE transport, still used by some servers).
2. MCP resources and prompts.
3. OAuth servers. v2 brings what v1 lacks here: the `AuthProvider` interface, `iss` validation on the
   authorization callback (RFC 9207), and `https:` token endpoints enforced. Building OAuth on v1 would be
   redone on v2.

Why now and not later: v1 is the previous line, and every later step would otherwise be written twice.

## 2. Goals, non-goals, anti-goals

Goals
- Every `@modelcontextprotocol/sdk` import in `packages/*/src`, `test`, fixtures and scripts moves to the
  v2 packages. `@modelcontextprotocol/sdk` leaves every `package.json`.
- Identical behaviour: same tools listed (including the lenient read of a malformed `annotations`
  field, `connect.test.ts` AC-3), same call results including `outputSchema` enforcement on
  `structuredContent`, same redaction, same timeouts, same tool-host gate (path, method, Host, Origin,
  bearer, body cap), same `initialize` instructions, same abort of an in-flight tool call when the
  agent's HTTP connection closes. nax's own error wording stays (`MCP connect failed: ...`,
  `timed out after N ms`); see section 6 for the SDK's inner text.
- Existing tests pass with only import and error-type edits. A test whose assertion has to change is a
  finding to report, not something to edit silently.

Non-goals
- No new MCP features (SSE, resources, prompts, OAuth): steps 1 to 3.
- No move to the 2026-07-28 protocol. v2 2.4.0 still negotiates up to `2025-11-25`, the same list as
  v1 1.32 (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`), so the wire protocol does
  not change in this step.
- No public API change in `@nathapp/nax-agent` or `@nathapp/nax-agent-acp`. Their exported types are
  SDK-free today (`src/mcp/types.ts` says so) and stay that way.

Anti-goals (a failure even if the tests pass)
- An SDK type leaking into a public export or the `api` snapshot.
- A new runtime dependency the package-boundary check (`packages/nax/scripts/check-package-boundaries.ts`)
  would have refused, added by widening the check instead of by decision.
- A light entry (`./mcp-config` and the others that `entry-isolation.test.ts` guards) starting to load
  the SDK.
- Error codes compared as numbers after the move: v2 local errors (`SdkError`) use string codes, so a
  numeric `-32000`/`-32001` check silently stops matching.

## 3. Where v1 is used today (origin/main `77497a471`, v0.96.1)

Source
- `nax-agent/src/mcp/connect.ts`: `Client`; `ErrorCode`, `McpError`, `ListToolsResultSchema`,
  `ToolSchema` from `types.js`.
- `nax-agent/src/mcp/transport.ts`: `StdioClientTransport`, `getDefaultEnvironment`,
  `StreamableHTTPClientTransport`, `Transport`.
- `nax-agent-acp/src/client/tool-host.ts`: the MCP tool host, a server. `Server`,
  `StreamableHTTPServerTransport` (one fresh stateless server and transport per POST),
  `CallToolRequestSchema`, `ListToolsRequestSchema`.
- `nax-agent-acp/src/client/tool-calls.ts`: types `CallToolResult`, `Tool`.

Dependencies and checks
- `@modelcontextprotocol/sdk` in `nax-agent`, `nax-agent-acp` and `nax` `package.json`. `nax` declares it
  because the bundling check requires nax to declare every runtime dependency of nax-agent-acp.
- `check-package-boundaries.ts` (`ACP_SRC_DEPS`), `agent-bundling.test.ts`,
  `nax-agent-acp` packaging tests (`release-metadata`, `stage-manifest`), `entry-isolation.test.ts`
  (asserts `@modelcontextprotocol/sdk/client/index.js` is reached only from the MCP entry).

Tests and fixtures
- `nax-agent`: `test/unit/mcp/connect.test.ts`, `test/helpers/mcp-servers.ts`,
  `test/fixtures/mcp/stdio-server.mjs`, `test/node/fixtures/packed-mcp-server.mjs`.
- `nax-agent-acp`: `test/helpers/mcp-client.ts`, `test/fixtures/mcp-echo-server.mjs`,
  `test/fixtures/fake-agent/mcp.ts`, `test/unit/client/tool-calls-abandoned.test.ts`,
  `tool-host-instructions.test.ts`.
- `nax`: `test/fixtures/mcp/fake-server.ts`.

## 4. Constraints

- Runtime is Bun (tests and CLI) plus the Node test leg (`test/node`, the packed-package checks). v2
  requires Node >= 20 and is ESM-first with a CJS build.
- The tool host runs on `node:http` (127.0.0.1, ephemeral port) with its own gate in front of MCP. The
  gate stays as it is.
- The connection layer is the only SDK consumer in nax-agent (`transport.ts` and `connect.ts`); keep it so.
- v2 validates spec results against the spec schema. A server whose `tools/list` was accepted by v1 but
  fails v2 validation would change behaviour; `connect.ts` already validates tools itself
  (`ToolSchema`), so the builder confirms the two agree.

## 5. Approaches

A. Move both client and server to v2 in one change (chosen).
   `@modelcontextprotocol/client` in nax-agent; `@modelcontextprotocol/server` in nax-agent-acp; v1 gone.
   One dependency story, one release. Medium size: about 4 source files and 12 test/fixture/check files.

B. Client only, leave the tool host on v1.
   Smaller, but nax-agent-acp would depend on both v1 and v2 (it depends on nax-agent), the bundle carries
   two SDKs, and the boundary check has to admit both. Rejected: it trades a small saving now for a
   permanent second SDK.

C. Wait until steps 1 to 3 need it and migrate inside step 1.
   Rejected: it mixes a no-behaviour-change move with new behaviour, so a regression cannot be told apart
   from a feature bug.

## 6. Decided

- Approach A. v1 leaves every package.
- Packages: `@modelcontextprotocol/client` (nax-agent; stdio from its `./stdio` subpath) and
  `@modelcontextprotocol/server` (nax-agent-acp), both pinned the way v1 is pinned today (caret on the
  current minor). `@modelcontextprotocol/core` only if a schema constant is needed that the client or
  server package does not re-export.
- `nax` declares the same MCP packages as nax-agent-acp (the bundling rule is kept, the names change).
- The boundary check, bundling test, packaging tests and entry-isolation test are updated to the new
  package names, with the same rules: the light entries must not reach any `@modelcontextprotocol/*`
  package, and the MCP entry's reachability assertion names both `@modelcontextprotocol/client` and
  `@modelcontextprotocol/client/stdio`.
- Error mapping: `McpError`/`ErrorCode` become `ProtocolError`/`ProtocolErrorCode`; local timeouts and
  not-connected become `SdkError` with `SdkErrorCode`. The one classification site in source is the
  timeout check in `connect.ts` `connectFailure` (`ErrorCode.RequestTimeout`); it must still classify a v2
  request timeout as a timeout. Test helpers and fixtures that match codes follow the same mapping.
- SDK inner error text (my call): v1 prefixed protocol errors with `MCP error <code>: ` (v1
  `types.js` `McpError` constructor); v2 `ProtocolError` and `SdkError` carry the bare message. The prefix
  is dropped and not re-created; nax's own prefixes stay. The CHANGELOG entry says so. No test asserts the
  prefix today (`connect.test.ts` matches `toContain("Request timed out")`).
- `callTool` drops its result-schema argument. `request` keeps one: `tools/list` still goes through
  `request` with the lenient schema (correction: v2 `request` still takes a schema).
- Tool metadata cache (my call): `connect.ts` today calls v1's private `client["cacheToolMetadata"]`
  after its lenient `tools/list`, so `callTool` enforces each tool's `outputSchema`. v2 has no such method.
  The enforcement is kept, through v2's public route (the `toolDefinition` call option, or v2's own list
  cache if it can be filled without the strict schema), not by reaching into a private member. A tool
  whose `outputSchema` v1 accepted must still be callable; any difference in how v2 compiles or enforces
  an `outputSchema` is reported, not silently accepted.
- Tool host protocol versions (my call): the v2 server package also answers 2026-07-28-era requests
  (`server/discover`, per-request `_meta`). This step keeps the tool host to the versions it answers
  today (`supportedProtocolVersions` = the 2025-11-25 list, or v2's equivalent setting). Opening the
  modern era is a later step.
- The official codemod (`npx @modelcontextprotocol/codemod@latest v1-to-v2`) may be used for the mechanical
  part; every `@mcp-codemod-error` marker is resolved by hand.
- Release: a nax minor or patch is the maintainer's call at release time; the CHANGELOG `[Unreleased]`
  entry says the SDK moved and that behaviour is unchanged.

## 7. Left to the builder

- Tool host transport. v2's server package offers `WebStandardStreamableHTTPServerTransport` and
  `PerRequestHTTPServerTransport` (Request/Response), and `@modelcontextprotocol/node` offers
  `NodeStreamableHTTPServerTransport` (node req/res) but brings `hono` and `@hono/node-server` as runtime
  dependencies. Preference: a server-package transport with a small `node:http` to `Request` bridge, so
  nax-agent-acp gains no new dependency. The bridge must pass the body the gate already read (the gate
  enforces the 1 MiB cap before MCP sees it) and must carry the connection-close abort to the tool call,
  as `res.on("close")` does today. If the bridge turns out to be more than a small function, stop and
  bring the trade-off back rather than adding `@modelcontextprotocol/node`.
- Whether `PerRequestHTTPServerTransport` replaces the "fresh stateless server and transport per POST"
  pattern or the pattern stays with the web-standard transport.
- Exact pins and lockfile update (`bun install`, lockfile committed).
- How the lenient `tools/list` schema is rebuilt on v2's exported schemas (`@modelcontextprotocol/core`
  if the client package does not re-export them); the behaviour (which tools are accepted, which are
  dropped and how that is reported) must not change.

## 8. Done when

- `grep -r "@modelcontextprotocol/sdk" packages` finds nothing outside lockfile history.
- Repo gates green: root `check:all` and typecheck, each package's test suite, the Node packed-package
  leg.
- A live check through the CLI: a stdio server and a streamable-HTTP server list and call tools, and an
  ACP agent calls an embedder tool through the tool host (the existing fake-agent path is enough).
