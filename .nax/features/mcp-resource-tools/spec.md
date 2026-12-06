# SPEC: MCP resources as agent tools

## Summary

An MCP server can publish resources (documents, schemas, records addressed by URI) alongside its tools. nax
connects to MCP servers but only ever asks them for tools, so an agent cannot see a server's resources. This
feature gives every agent session two built-in, read-only tools per MCP server that advertises resources:
`<server>__list_resources` lists the server's resources and resource templates, and
`<server>__read_resource` reads one resource by URI. They are added by nax-agent's MCP provider, so nax runs,
nax chat and every embedder that uses `createMcpProviders` (koda's native threads) get them without changes of
their own.

## Motivation

This is step 2a of the MCP gap work (step 0 SDK v2 #3132, step 1 SSE #3134). Servers such as documentation,
database and ticket servers expose their content as resources rather than tools; with no way to list or read
them, the agent works without that content. Claude Code offers the same two capabilities
(list MCP resources, read an MCP resource). Step 2b, later, adds the person-facing side in nax chat
(`@server:uri` mentions and MCP prompts as `/` commands).

## Design

### Gating (user ruling)

A server's resources follow its tools: the two resource tools are offered for a server only when all of these
hold, and no lock format change is made.

1. The server is configured and `enabled` (the provider already skips a disabled server).
2. The server advertised the `resources` capability in its `initialize` response.
3. The MCP lock admits at least one of the server's own tools (`applyLock` returns a non-empty `admitted`).
   A server a person never vouched for gets no resource tools.
4. When the server sets `allowedTools`, a resource tool is offered only if its local name (`list_resources` or
   `read_resource`) is in that list, exactly like a server tool.
5. If the server's discovered tools (from `pool.listTools`, before the lock or `allowedTools` filter) include one
   named `list_resources` or `read_resource`, the built-in one of that name is not added, whether or not the
   server's own tool is admitted, and whether or not the server advertises resources; the provider logs a warning once per server,
   `[provider] <server> tool <name> shadows the built-in resource tool`.

`nax mcp lock` and the lock file are unchanged: the resource tools are not discovered tools, so they are never
pinned, withheld or reported through `onWithheld`.

### The two tools

| Local name | Input schema | Read-only | Result text |
|:--|:--|:--|:--|
| `list_resources` | `{ "type": "object", "properties": {}, "additionalProperties": false }` | yes | the list format below |
| `read_resource` | `{ "type": "object", "properties": { "uri": { "type": "string", "description": "The resource URI, from list_resources or a filled-in template" } }, "required": ["uri"], "additionalProperties": false }` | yes | the contents format below |

Both are advertised `readOnly: true` (they only read, by protocol definition, so the lock's read-only vouching
does not apply to them). Each request is sent once: the pool never re-dispatches a resource request. Each call uses the server's `timeoutMs` and the
caller's `maxBytes`, like a server tool call.

List format (`formatResourceList`, new file `packages/nax-agent/src/mcp/resource-text.ts`):

```
Resources (2):
- file:///docs/a.md  a.md (text/markdown): The first doc
- db://users  users
Resource templates (1):
- db://users/{id}  user (application/json): One user by id
```

Each line is `- <uri or uriTemplate>  <name>`, then ` (<mimeType>)` when the server sent one, then
`: <description>` when the server sent a non-empty one. Both headers are always present, with `(0)` when empty.

Contents format (`formatResourceContents`, same file). One block per content item, in the server's order:

```
--- file:///docs/a.md (text/markdown) ---
# A
body text
--- file:///docs/logo.png (image/png) ---
[binary content, 2048 bytes, not shown]
```

The header is `--- <uri> ---`, with ` (<mimeType>)` before the closing `---` when the item has one. A text item's
body is its `text`; a blob item's body is `[binary content, <n> bytes, not shown]` where `<n>` is the decoded
length of its base64 `blob` (`Buffer.from(blob, "base64").length`). A read that returns no items yields `(no contents)`.

### Integration

Read only (verified):

- `packages/nax-agent/src/mcp/provider.ts` `createMcpProviders(args)`: one `ToolProvider` per enabled server;
  `tools(workdir)` lists through `args.pool.listTools`, applies the lock with `applyLock`, filters by
  `allowedTools`, and maps each admitted tool to a `ProviderTool` whose `run` calls `args.pool.call` with
  `replaySafety`.
- `packages/nax-agent/src/mcp/lock.ts` `applyLock(locked, discovered)` returns `{ admitted, withheld }`.
- `packages/nax-agent/src/mcp/result-text.ts`: the precedent for a pure text-formatting module next to the
  connection layer.
- SDK v2 `Client` (`@modelcontextprotocol/client` 2.4.0): `getServerCapabilities()`,
  `listResources(params?, options?)` and `listResourceTemplates(params?, options?)` (with no `cursor` they walk
  every page, capped at 64 pages, and throw at the cap), `readResource({ uri }, options?)`. The list and read
  verbs are cacheable: `options.cacheMode` `"use"` (default) may answer from the SDK's response cache when a
  server sent a `ttlMs`; nax passes `cacheMode: "bypass"` on every list and read so each call reaches the server.

Changed. The baseline locates the code and is never the interface to implement:

- `McpConnection` (`packages/nax-agent/src/mcp/types.ts`).
  Baseline: `kind`, `pid`, `tools`, `instructions?`, `call`, `onClose`, `close`.
  Target: adds three OPTIONAL members, so every existing object typed as `McpConnection` (test fakes in
  nax-agent, nax-agent-acp and nax) still type-checks: `readonly resources?: boolean`, `listResources?(opts: { signal: AbortSignal; timeoutMs: number }): Promise<McpResourceList>` and
  `readResource?(uri: string, opts: { signal: AbortSignal; timeoutMs: number }): Promise<McpResourceContents>`.
  `listResources` requests `resources/list` and `resources/templates/list`; when the templates request answers a
  JSON-RPC method-not-found error (code -32601), the list carries `templates: []` and the call still succeeds;
  any other templates error fails the whole list.
  `connectMcp` always sets all three: `resources` is `client.getServerCapabilities()?.resources !== undefined`,
  and both methods call the SDK with `{ signal, timeout: timeoutMs, cacheMode: "bypass" }`. Both reject with `McpCallError` on any failure, with messages `MCP resource list failed: <message>` and
  `MCP resource read <uri> failed: <message>`; on a closed connection the message reason is
  `the connection is closed`, and on an SDK request timeout it is `timed out after <timeoutMs> ms`.
- New SDK-free types in `packages/nax-agent/src/mcp/types.ts`:
  `McpResourceList = { resources: readonly { uri; name; mimeType?; description? }[]; templates: readonly
  { uriTemplate; name; mimeType?; description? }[] }` and
  `McpResourceContents = readonly ({ uri; mimeType?; text: string } | { uri; mimeType?; blobBytes: number })[]`.
- `McpServerConnection` (`packages/nax-agent/src/mcp/server-types.ts`) and `connectMcpServer`
  (`packages/nax-agent/src/mcp/server-connect.ts`).
  Target: the server-layer connection adds the same three members, OPTIONAL for the same reason:
  `readonly resources?: boolean`, `listResources?(opts: { timeoutMs }): Promise<McpResourceList>` and
  `readResource?(uri, opts: { timeoutMs }): Promise<McpResourceContents>`.
  `connectMcpServer` always sets them, forwarding to the shared connection with
  `AbortSignal.timeout(timeoutMs)` as the signal.
- `McpPool` (`packages/nax-agent/src/mcp/pool.ts`).
  Target: three optional methods, so a host's own pool implementation still type-checks:
  `resources?(serverId, workdir): Promise<boolean>` (connects on demand like `listTools`; false when the server
  is unknown, disabled or did not advertise resources);
  `listResources?(serverId, workdir, opts: { timeoutMs; maxBytes }): Promise<McpServerCallResult>` and
  `readResource?(serverId, workdir, uri, opts: { timeoutMs; maxBytes }): Promise<McpServerCallResult>`.
  The last two get the connection through the pool's existing `entry(serverId, workdir)` (connecting on demand);
  when it resolves undefined they return the pool's existing unavailable answer
  (`MCP server "<id>" is unavailable; its tools cannot be called for this hop.`, `isError: true`). A connection
  whose `resources` is not `true`, or that lacks the method, answers `isError: true` with content
  `MCP server "<id>" offers no resources`. Each request is raced against `timeoutMs` like a tool call attempt; at
  the deadline the answer is `isError: true` with content `MCP resource read <uri> failed: timed out after
  <timeoutMs> ms` (list: `MCP resource list failed: timed out after <timeoutMs> ms`). A request is never
  re-dispatched, even when its connection reports a close. A connection's rejection message is passed through `redactMcpReason(message, server)` (as `call`'s
  `rejectionResult` does) before it becomes `content`. They format with `resource-text.ts`, cut the text with
  `cutToByteCap` from `#src/tools/truncate`, cap the text at `maxBytes` with `bytesPreTruncation` set as for a
  call, and return any failure as data (`isError: true`, the `McpCallError` message as `content`), never a throw.
  `createMcpPool` implements all three.
- `createMcpProviders` `tools(workdir)` (`packages/nax-agent/src/mcp/provider.ts`).
  Target: after the existing mapping, appends the resource tools per the Gating rules, each `run` calling
  `args.pool.listResources` / `args.pool.readResource`. A pool without these optional methods yields no resource
  tools.

### Fixture

`inMemoryServer` in `packages/nax-agent/test/helpers/mcp-servers.ts` gains an optional fifth parameter
`resources?: { list: readonly { uri: string; name: string; mimeType?: string; description?: string }[];
templates?: readonly { uriTemplate: string; name: string; mimeType?: string; description?: string }[];
read: (uri: string) => ReadResourceResult | Promise<ReadResourceResult> }`. When given, the server declares the
`resources` capability and answers `resources/list`, `resources/templates/list` and `resources/read`; when
absent, nothing changes (no `resources` capability).

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| `resources/read` answers a JSON-RPC error (unknown URI) | `read_resource` returns `isError: true` with content starting `MCP resource read <uri> failed:` and containing the server's message |
| A list or read exceeds the server's `timeoutMs` | the tool returns `isError: true`; nothing is thrown to the session |
| `read_resource` is called with no `uri` or an empty one | `isError: true` with content `read_resource needs a non-empty uri`; no request is sent |
| The server did not advertise `resources` | no resource tools are offered for it |

## Out of Scope

- `@server:uri` resource mentions and MCP prompts as `/` commands in nax chat (G18 step 2b, a later feature).
- MCP prompts in any form.
- Resource subscriptions (`resources/subscribe`), `notifications/resources/updated` and `notifications/resources/list_changed`.
- Resource tools for MCP servers that an ACP client hands to the nax ACP agent (`packages/nax-agent-acp`).
- Resource tools for a server the lock admits no tool of, including a server that offers resources but no tools.
- Any change to the MCP lock format, `nax mcp lock`, or the `onWithheld` reporting.
- Returning a blob's bytes or an image to the model; a blob is described by size only.
- Any listing of resources in nax chat's `/mcp` view.
- Pinning the SDK's 64-page list cap: a list over it fails like any other list failure, and no test builds 65 pages.
- A new export name from `@nathapp/nax-agent/mcp` beyond the `McpResourceList` and `McpResourceContents` types.

## Stories

1. **US-001: resource reads in the connection layer** — `Workdir: packages/nax-agent` — No dependencies.
   `connectMcp` records the `resources` capability and gains `listResources` and `readResource`;
   `connectMcpServer` forwards them. The in-memory fixture server gains resources.
2. **US-002: resource reads in the pool** — `Workdir: packages/nax-agent` — Depends on US-001.
   `createMcpPool` gains `resources`, `listResources` and `readResource`, formatting through the new
   `resource-text.ts`.
3. **US-003: list_resources and read_resource tools** — `Workdir: packages/nax-agent` — Depends on US-001, US-002.
   `createMcpProviders` appends the two resource tools per the Gating rules.
4. **US-004: resource tools docs and changelog** — `Workdir: .` — Depends on US-001, US-002, US-003. The MCP guide
   describes the two tools and their gating; the nax-agent CHANGELOG records them.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent/src/mcp/connect.ts` — `connectMcp`, `liveConnection`, `listAll`
- `packages/nax-agent/src/mcp/types.ts` — `McpConnection`, where the new types go
- `packages/nax-agent/src/mcp/server-types.ts` — `McpServerConnection`
- `packages/nax-agent/src/mcp/server-connect.ts` — `connectMcpServer`
- `packages/nax-agent/test/unit/mcp/connect.test.ts` — in-memory connect test patterns
- `packages/nax-agent/test/unit/mcp/server-connect.test.ts` — stub `deps.connect` pattern

**US-002**
- `packages/nax-agent/src/mcp/pool.ts` — `McpPool`, `createMcpPool`, `entry`, `call`, `unavailableForHop`
- `packages/nax-agent/src/mcp/result-text.ts` — the text-formatting precedent
- `packages/nax-agent/test/helpers/mcp-pool-fakes.ts` — fake server connections for pool tests

**US-003**
- `packages/nax-agent/src/mcp/provider.ts` — `createMcpProviders`
- `packages/nax-agent/src/mcp/pool.ts` — the `McpPool` type and `createMcpPool`
- `packages/nax-agent/test/unit/mcp/connect.test.ts` — replacing `_mcpTransportDeps.create` with an in-memory transport
- `packages/nax-agent/src/mcp/lock.ts` — `applyLock`
- `packages/nax-agent/test/unit/mcp/provider.test.ts` — provider test patterns with a stub pool

**US-004**
- `docs/guides/mcp-and-interception.md` — the MCP section
- `packages/nax-agent/CHANGELOG.md` — Keep a Changelog format

### Creates

**US-001**
- `packages/nax-agent/test/unit/mcp/connect-resources.test.ts` — connection-layer and `connectMcpServer` resource tests

**US-002**
- `packages/nax-agent/src/mcp/resource-text.ts` — `formatResourceList`, `formatResourceContents`
- `packages/nax-agent/test/unit/mcp/resource-text.test.ts` — format tests
- `packages/nax-agent/test/unit/mcp/pool-resources.test.ts` — pool resource tests

**US-003**
- `packages/nax-agent/test/unit/mcp/provider-resources.test.ts` — resource tool gating and dispatch tests

**US-004**
None.

### Modifies

**US-001**
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `inMemoryServer` gains the optional fifth `resources` parameter described in Design; with it absent the server is unchanged.
- `packages/nax-agent/src/mcp/index.ts` — exports the `McpResourceList` and `McpResourceContents` types.
- `packages/nax-agent/api/nax-agent.api.txt` — the api snapshot lists the two new type names `McpResourceList` and `McpResourceContents`.

**US-002**
None: the pool's existing fakes omit the optional resource members, so they still type-check and their assertions are unchanged.

**US-003**
None: the provider's existing tests stub a pool without the optional resource methods, so their tool lists are unchanged.

**US-004**
- `docs/guides/mcp-and-interception.md` — gains a short subsection on the two resource tools: names, gating (resources capability, at least one locked tool, `allowedTools`, name shadowing) and that they are read-only.
- `packages/nax-agent/CHANGELOG.md` — the file already opens with `## [Unreleased]` and `### Added`; an entry appended there records the resource tools and the new connection and pool methods.

### Seams

- US-002 consumes the connection methods US-001 adds: its pool ACs use fake server connections carrying `resources`, `listResources` and `readResource`.
- US-003 consumes the pool methods US-002 adds: the US-003 ACs build providers with `createMcpProviders` over a
  stub pool whose `resources`, `listResources` and `readResource` are spies, trigger the provider's
  `tools(workdir)` and the returned tools' `run`, and assert the spies' calls.

## Acceptance Criteria

### US-001 — resource reads in the connection layer

- `[unit]` `connectMcp` to an in-memory fixture server given the `resources` option returns a connection whose `resources` is `true`.
- `[unit]` `connectMcp` to an in-memory fixture server without the `resources` option returns a connection whose `resources` is `false`.
- `[unit]` `connection.listResources` returns the fixture's resources and templates with `uri`, `name`, `mimeType` and `description` as the fixture listed them.
- `[unit]` `connection.listResources` against a fixture server that declares resources but has no `resources/templates/list` handler returns its resources and `templates` equal to `[]`.
- `[unit]` `connection.readResource("file:///docs/a.md")` returns one text item whose `text` is the fixture's text for that URI.
- `[unit]` `connection.readResource` for a fixture blob item whose `blob` is the base64 of 2048 bytes returns an item with `blobBytes` 2048.
- `[unit]` two `connection.readResource` calls for one URI, where the fixture's read result carries `ttlMs: 60000` and its text changes between the calls, return the new text on the second call.
- `[unit]` `connection.readResource` for a URI the fixture's `read` rejects with a `ProtocolError` throws `McpCallError` whose message starts `MCP resource read <uri> failed:` and contains the fixture's message.
- `[unit]` `connection.readResource` after `connection.close()` throws `McpCallError` whose message contains `the connection is closed`.
- `[unit]` `connection.readResource` against a fixture whose `read` never answers throws `McpCallError` whose message contains `timed out after 200 ms` when called with `timeoutMs: 200`.
- `[unit]` `connectMcpServer` with a stub `deps.connect` returning a connection with `resources: true` returns a server connection whose `resources` is `true`, and whose `readResource("file:///a", { timeoutMs: 500 })` calls the stub connection's `readResource` with `file:///a`, an `AbortSignal` and `timeoutMs: 500`.
- `[unit]` `connectMcpServer` with a stub connection, `listResources({ timeoutMs: 500 })` calls the stub connection's `listResources` once and returns its list.

Build/static gate note (US-001): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`; `check:api` passes with the snapshot update authorised in Modifies.

### US-002 — resource reads in the pool

- `[unit]` `formatResourceList` with two resources (one with `mimeType` and `description`, one with neither) and one template returns exactly the five-line example text of Design § The two tools.
- `[unit]` `formatResourceList` with no resources and no templates returns `Resources (0):` and `Resource templates (0):` on two lines.
- `[unit]` `formatResourceContents` with one text item `{ uri: "file:///docs/a.md", mimeType: "text/markdown", text: "# A" }` returns `--- file:///docs/a.md (text/markdown) ---` followed by a line `# A`.
- `[unit]` `formatResourceContents` with one blob item of `blobBytes: 2048` returns a body line `[binary content, 2048 bytes, not shown]`.
- `[unit]` `formatResourceContents` with no items returns `(no contents)`.
- `[unit]` `pool.resources(serverId, workdir)` from `createMcpPool` over a server whose connection reports `resources: true` returns `true`, and returns `false` for a server id not in the pool's servers.
- `[unit]` `pool.readResource(serverId, workdir, uri, { timeoutMs, maxBytes })` returns `isError: false` and `content` equal to `formatResourceContents` of the connection's result.
- `[unit]` `pool.readResource` with `maxBytes` smaller than the formatted text returns `content` of at most `maxBytes` bytes and `bytesPreTruncation` equal to the formatted text's byte length.
- `[unit]` `pool.readResource` for a server whose connect fails returns `isError: true` with content `MCP server "<id>" is unavailable; its tools cannot be called for this hop.`
- `[unit]` `pool.readResource` for a server whose connection's `resources` is absent returns `isError: true` with content `MCP server "<id>" offers no resources`.
- `[unit]` `pool.readResource` with `timeoutMs: 100` whose connection's `readResource` never settles returns, after the deadline, `isError: true` with content `MCP resource read <uri> failed: timed out after 100 ms`, and the connection's `readResource` was called exactly once.
- `[unit]` `pool.readResource` whose connection rejects with `McpCallError` returns `isError: true` with that error's message as `content`, and does not throw.
- `[unit]` `pool.readResource` for a server configured with header `Authorization: Bearer res-secret-4242`, whose connection rejects with a message containing `res-secret-4242`, returns `content` in which `res-secret-4242` is replaced by `***`.
- `[unit]` `pool.listResources` with `timeoutMs: 100` whose connection's `listResources` never settles returns `isError: true` with content `MCP resource list failed: timed out after 100 ms`.
- `[unit]` `pool.listResources` for a server whose connection's `resources` is absent returns `isError: true` with content `MCP server "<id>" offers no resources`.
- `[unit]` `pool.listResources(serverId, workdir, { timeoutMs, maxBytes })` returns `isError: false` and `content` equal to `formatResourceList` of the connection's list.

Build/static gate note (US-002): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`.

### US-003 — list_resources and read_resource tools

- `[unit]` providers from `createMcpProviders` over a stub pool whose `resources` returns true and whose lock admits one server tool `search` list tools `search`, `list_resources` and `read_resource` from `tools(workdir)`.
- `[unit]` with the same setup, the `list_resources` and `read_resource` tools are both `readOnly: true`.
- `[unit]` with the same setup, `read_resource`'s `inputSchema` requires `uri` of type string and allows no other property.
- `[unit]` when the stub pool's `resources` returns false, `tools(workdir)` lists only `search`.
- `[unit]` when the lock admits none of the server's tools, `tools(workdir)` lists no `list_resources` and no `read_resource`, even with `resources` returning true.
- `[unit]` when the stub pool has no `resources` method, `tools(workdir)` lists only `search`.
- `[unit]` with `allowedTools: ["search", "read_resource"]`, `tools(workdir)` lists `search` and `read_resource` and not `list_resources`.
- `[unit]` when the server's own discovered tools include one named `list_resources`, `tools(workdir)` lists exactly one `list_resources`, whose `run` calls `pool.call` and not `pool.listResources`.
- `[unit]` running `read_resource` with input `{ uri: "file:///docs/a.md" }` calls the stub pool's `readResource` once with the server id, the workdir, `file:///docs/a.md` the server's `timeoutMs` and the run context's `maxBytes`, and returns the pool's `content` with `resultBytesPreTruncation` equal to the pool's `bytesPreTruncation`.
- `[unit]` when the server's discovered tools include `read_resource` but the lock withholds it, `tools(workdir)` lists no `read_resource` at all.
- `[unit]` with a discovered server tool named `list_resources`, two `tools(workdir)` listings log the warning `[provider] <server> tool list_resources shadows the built-in resource tool` exactly once.
- `[unit]` running `read_resource` with input `{}` returns `isError: true` with content `read_resource needs a non-empty uri` and does not call `pool.readResource`.
- `[unit]` running `read_resource` with input `{ uri: 42 }` returns `isError: true` with content `read_resource needs a non-empty uri` and does not call `pool.readResource`.
- `[unit]` running `read_resource` with input `{ uri: "" }` returns `isError: true` with content `read_resource needs a non-empty uri` and does not call `pool.readResource`.
- `[unit]` running `list_resources` with input `{}` calls the stub pool's `listResources` once with the server id, the workdir, the server's `timeoutMs` and the run context's `maxBytes`.
- `[unit]` a `read_resource` result whose pool answer is `isError: true` is returned with `isError: true` and the pool's `content`.
- `[unit]` in the case where the lock admits none of the server's tools, at least one `onWithheld` entry is made, every entry names a server tool, and none is named `list_resources` or `read_resource`.
- `[integration]` `createMcpProviders` over a real `createMcpPool` (one url server, with `_mcpTransportDeps.create` replaced for the test to return the in-memory fixture server's client transport, as `connect.test.ts` does) connected to the fixture server with resources, with a lock admitting one fixture tool, lists `read_resource`, and running it for a fixture URI returns text containing that URI's fixture text.
- `[integration]` in the same setup, running `list_resources` returns text whose first line is `Resources (<n>):` with `<n>` the fixture's resource count, and which contains each fixture resource URI.

Build/static gate note (US-003): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`.

### US-004 — resource tools docs and changelog

**No-test:** documentation only; no code loads these files.

- `[review]` `docs/guides/mcp-and-interception.md`, the MCP section: a subsection names `<server>__list_resources` and `<server>__read_resource` and says both are read-only.
- `[review]` `docs/guides/mcp-and-interception.md`, the same subsection: states the gating (the server advertises resources, the lock admits at least one of its tools, `allowedTools` applies to the two names, and a server tool of the same name wins).
- `[review]` `packages/nax-agent/CHANGELOG.md`, existing `## [Unreleased]`, `### Added`: the two resource tools and the new `McpConnection` and `McpPool` resource methods.
