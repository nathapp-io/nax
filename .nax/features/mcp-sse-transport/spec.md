# SPEC: MCP servers over the HTTP+SSE transport

## Summary

nax connects to MCP servers over stdio and streamable HTTP. This feature adds the older HTTP+SSE transport
(a GET event stream for server messages, POSTs to an endpoint the stream names) as an explicit choice: a url
server sets `transport: "sse"` in its config. Nothing is guessed: a url server without the field stays
streamable HTTP. The same SSE support reaches the three places that see MCP server definitions: the `mcp`
config block (nax runs and nax chat), Claude Code `.mcp.json` servers that nax discovers, and the MCP servers an
ACP client hands to the nax ACP agent.

## Motivation

Some MCP servers still only speak HTTP+SSE (the transport the 2024-11-05 protocol defined). Today nax cannot
reach them at all:

- the `mcp` config schema has only `command` (stdio) and `url` (streamable HTTP), so an SSE server fails at
  connect;
- a discovered `.mcp.json` server with `"type": "sse"` is dropped with the warning
  `mcp server <id>: transport sse is not supported` (`packages/nax/src/resources/mcp-merge.ts`);
- the nax ACP agent advertises `mcpCapabilities: { http: true, sse: false }` and skips an SSE server from its
  client with `` `<name>`: SSE transport is not supported `` (`packages/nax-agent-acp/src/server/mcp/parse.ts`).

This is step 1 of the MCP gap work (after step 0, the SDK v2 move, merged in #3132). Embedders that read a
repository's `mcp` block through `parseMcpConfig` get SSE servers through the same field.

## Design

The MCP TypeScript SDK v2 client (`@modelcontextprotocol/client` 2.4.0, already a dependency of nax-agent)
ships `SSEClientTransport`. It is marked deprecated in favour of streamable HTTP, but the SDK keeps it for
servers that have not moved. nax uses it as is:

- `new SSEClientTransport(url, { requestInit: { headers }, fetch })`. The SDK sends `requestInit.headers` on the
  stream GET and on every POST, and routes every request through the given `fetch` (the host's address guard).
- The SDK refuses an `endpoint` event whose origin differs from the connection URL's origin
  (`Endpoint origin does not match connection origin`), and its default `redirectPolicy: "same-origin"` fails a
  redirect to another origin. nax keeps both defaults: it sets neither `redirectPolicy` nor `eventSourceInit`.
- An SSE connection has no MCP session to terminate: `close()` closes the transport (the stream) and sends no
  DELETE.

### Config shape

A url server may set `transport`:

```json
{
  "mcp": {
    "servers": {
      "legacy-docs": {
        "url": "https://docs.example.com/sse",
        "transport": "sse",
        "headers": { "Authorization": "Bearer <token>" },
        "stages": ["run"]
      }
    }
  }
}
```

- `transport` is `"http"` or `"sse"`, optional, with no schema default. Absent on a url server means streamable
  HTTP, exactly as today; the parsed config carries no `transport` key in that case.
- A server that sets `command` and `transport` is refused with the message
  `transport applies only to a url server` (a stdio server has no transport choice).
- Any other value is a schema error (the schema stays `.strict()`).
- The MCP lock is unchanged: it pins tool input schemas per server id, not transports, so switching a server
  between `http` and `sse` does not invalidate its lock entry.

### Integration

Read only (verified):

- `packages/nax-agent/src/mcp/connect.ts` `connectMcp(config: McpTransportConfig, opts: ConnectMcpOptions)`:
  builds the transport through `_mcpTransportDeps.create(config)`, and only treats `kind === "stdio"` specially
  (process exit tracking, `onSpawn`). An `sse` kind needs no change there beyond the type.
- `packages/nax-agent/src/mcp/redact.ts` `redactMcpUrl` and `packages/nax-agent-acp/src/server/mcp/secrets.ts`
  `mcpSecrets`: the latter takes headers and url secrets from every non-stdio server, so an `sse` server is
  scrubbed with no change.
- `packages/nax/src/resources/parse-mcp.ts`: already parses `.mcp.json` `"type": "sse"` into
  `{ transport: "sse", url, headers }` (`McpServerResource.server`).
- `packages/nax/src/chat/chat-mcp-listing.ts`: prints `row.transport` in the `/mcp` listing as given.

Changed. The baseline locates the code and is never the interface to implement:

- `McpServerSchema` (`packages/nax-agent/src/mcp/config-schema.ts`).
  Baseline: keys `command`, `url`, `headers`, `instructions`, `args`, `env`, `stages`, `allowedTools`,
  `timeoutMs`, `enabled`; refine "set exactly one of command or url".
  Target: adds `transport: z.enum(["http", "sse"]).optional()` and a second refine refusing `transport` together
  with `command`, message `transport applies only to a url server`.
- `McpServerConfig` (`packages/nax-agent/src/mcp/config-types.ts`).
  Target: adds `transport?: "http" | "sse"`.
- `McpTransportConfig` (`packages/nax-agent/src/mcp/types.ts`).
  Baseline: `{ kind: "stdio", ... } | { kind: "http", url, headers, fetch? }`.
  Target: adds `{ readonly kind: "sse"; readonly url: string; readonly headers: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch }`.
- `McpConnection.kind` (`packages/nax-agent/src/mcp/types.ts`).
  Baseline: `"stdio" | "http"`. Target: `"stdio" | "http" | "sse"`.
- `_mcpTransportDeps.create` (`packages/nax-agent/src/mcp/transport.ts`).
  Target: an `sse` config builds `SSEClientTransport` from `@modelcontextprotocol/client` with
  `requestInit: { headers }` and the config's `fetch` when set; `pid()` returns null, `stderrTail()` returns
  `""`, and the handle has no `terminate`.
- `connectMcpServer` args and `transportConfig` (`packages/nax-agent/src/mcp/server-connect.ts`).
  Target: args gain `transport?: "http" | "sse"`; a url with `transport: "sse"` maps to `kind: "sse"`, a url with
  `transport` absent or `"http"` maps to `kind: "http"` (unchanged), and `fetch` is passed for both url kinds.
- `createMcpPool` `open()` (`packages/nax-agent/src/mcp/pool.ts`).
  Target: passes `transport: server.transport` to `connectServer` when the server sets it.
- `ParsedServer` and `entryOf` (`packages/nax-agent-acp/src/server/mcp/parse.ts`).
  Target: a `kind: "sse"` variant with `name`, `url`, `headers`; `case "sse"` validates exactly like `http`
  (same `Http` structural schema, same "url is not valid" and "url must be http or https" skips).
- `createMcpConnector` (`packages/nax-agent-acp/src/server/mcp/connect.ts`).
  Target: an `sse` parsed server connects with `{ kind: "sse", url, headers }`.
- `initializeResponse` capabilities (`packages/nax-agent-acp/src/server/capabilities.ts`).
  Baseline: `mcpCapabilities: { http: true, sse: false }`. Target: `{ http: true, sse: true }`.
- `buildHttp` and `mergeCatalogMcpServers` (`packages/nax/src/resources/mcp-merge.ts`).
  Baseline: an `sse` entry is dropped with the warn `mcp server <id>: transport sse is not supported`.
  Target: an `sse` entry is built like an `http` one and its config carries `transport: "sse"`; an `http` entry's
  config carries no `transport` key, as today.
- `ChatMcpServerRow.transport` and its fill in `createChatMcp` (`packages/nax/src/chat/chat-mcp.ts`).
  Baseline: `"stdio" | "http"`, set from `server.url === undefined`.
  Target: `"stdio" | "http" | "sse"`: `stdio` without a url, else `server.transport ?? "http"`.

### SSE test server (novel shape)

There is no SSE server transport in the v2 server package, so nax-agent's test helpers gain a small hand-built
one next to `httpServer()` in `packages/nax-agent/test/helpers/mcp-servers.ts`. Skeleton:

```ts
export interface SseFixture {
  readonly url: string;                                   // the stream URL, e.g. http://127.0.0.1:<port>/sse
  readonly requests: readonly { method: string; path: string; headers: Record<string, string> }[];
  openStreams(): number;                                  // streams not yet cancelled by the client
  close(): Promise<void>;
}

export async function sseServer(opts: {
  endpoint?: string;        // data of the `endpoint` event; default `/messages?sessionId=<id>`
  streamStatus?: number;    // answer the GET with this status and no stream (e.g. 404)
  redirectTo?: string;      // answer the GET with 302 Location: redirectTo
} = {}): Promise<SseFixture> {
  // Bun.serve on port 0. GET /sse: a text/event-stream ReadableStream whose first event is
  //   `event: endpoint\ndata: <endpoint>\n\n`. One server-side Transport per stream:
  //   send(message) writes `event: message\ndata: <JSON>\n\n` to that stream.
  // POST /messages?sessionId=<id>: parse the JSON body, hand it to that Transport's onmessage, answer 202.
  // The low-level `Server` behind it lists one tool, `echo`, returning its arguments as JSON text,
  // the same tool `httpServer()` serves. Every request's method, path and lowercased headers are recorded.
}
```

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| The stream GET answers a non-2xx status | `connectMcp` throws `McpConnectError` whose message starts `MCP connect failed:`; the pool retries it like any connect failure |
| The `endpoint` event names another origin | `connectMcp` throws `McpConnectError` whose message starts `MCP connect failed:` and contains `Endpoint origin does not match` |
| The stream GET redirects to another origin | `connectMcp` throws `McpConnectError` whose message starts `MCP connect failed:`; the other origin receives no request |
| A config server sets `command` and `transport` | `parseMcpConfig` returns `ok: false` with an error containing `transport applies only to a url server` |
| An ACP client sends an SSE server with an invalid or non-http(s) url | the server is skipped with the same notice lines as an http server (`url is not valid`, `url must be http or https`) |

There is no automatic fallback between transports: a streamable-HTTP failure is never retried over SSE, and the
reverse.

## Out of Scope

- Automatic transport detection or fallback (trying streamable HTTP, then SSE on a 4xx); the transport is only what `transport` says.
- MCP resources and prompts (G18 step 2, a later feature).
- OAuth for MCP servers and the SDK `authProvider` option (G18 step 3, a later feature); SSE servers take static `headers` only, like http servers.
- Setting `redirectPolicy`, `eventSourceInit` or any other `SSEClientTransport` option beyond `requestInit.headers` and `fetch`.
- Detecting a dropped SSE stream: the SDK's EventSource reconnects on its own, nax adds no detection, and the pool is not told (only stdio connections report a close today).
- `${VAR}` expansion for `url` or `headers` in the `mcp` config block (catalog `.mcp.json` entries keep their existing expansion).
- Any change to the MCP lock format or to `nax mcp lock`.
- koda's project MCP servers (HTTP-only in koda); koda picks SSE up after a nax release.
- Any new export from `@nathapp/nax-agent`, `@nathapp/nax-agent/mcp` or `@nathapp/nax-agent-acp`; the api snapshots list type names only and do not change.
- Any change to `package.json` or `bun.lock`: `@modelcontextprotocol/client` 2.4.0 already ships `SSEClientTransport`.

## Stories

1. **US-001: SSE transport in nax-agent** — `Workdir: packages/nax-agent` — No dependencies. The `mcp` config
   schema gains `transport`, the connection layer gains an `sse` kind built on `SSEClientTransport`,
   `connectMcpServer` maps `transport: "sse"` to it, and the pool passes the server's `transport` through. The
   test helpers gain `sseServer()`.
2. **US-002: SSE servers from an ACP client** — `Workdir: packages/nax-agent-acp` — Depends on US-001. The nax
   ACP agent advertises `sse: true`, parses an ACP `type: "sse"` server into an `sse` parsed server, and connects
   it through the shared layer's `sse` kind.
3. **US-003: SSE servers in nax resources and chat** — `Workdir: packages/nax` — Depends on US-001. A discovered
   `.mcp.json` SSE server is built into the merged MCP config with `transport: "sse"` instead of being dropped,
   and the chat `/mcp` rows report `sse` for such a server. `nax config` describes the new `transport` key.
4. **US-004: SSE transport docs and changelogs** — `Workdir: .` — Depends on US-001, US-002, US-003. The MCP
   guide documents `url`, `headers` and `transport`, the nax-agent README lists the `sse` transport; each package's CHANGELOG records the change under
   `[Unreleased]`.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent/src/mcp/transport.ts` — where the `sse` handle is built
- `packages/nax-agent/src/mcp/server-connect.ts` — `transportConfig` and `connectMcpServer`
- `packages/nax-agent/src/mcp/pool.ts` — `open()` passes the server to `connectServer`
- `packages/nax-agent/test/unit/mcp/connect-http.test.ts` — the pattern the SSE connect tests follow
- `packages/nax-agent/test/unit/mcp/transport-fetch.test.ts` — the injected-fetch pattern
- `packages/nax-agent/test/unit/mcp/pool-call.test.ts` — the stub `connectServer` pattern

**US-002**
- `packages/nax-agent-acp/src/server/mcp/parse.ts` — `entryOf`, `httpEntry`, `ParsedServer`
- `packages/nax-agent-acp/src/server/mcp/connect.ts` — `createMcpConnector`
- `packages/nax-agent-acp/src/server/capabilities.ts` — the advertised MCP capabilities
- `packages/nax-agent-acp/src/server/mcp/secrets.ts` — secrets scrubbed from notice lines

**US-003**
- `packages/nax/src/resources/mcp-merge.ts` — `buildHttp`, `mergeCatalogMcpServers`
- `packages/nax/src/chat/chat-mcp.ts` — `createChatMcp`, `ChatMcpServerRow`
- `packages/nax/src/chat/chat-mcp-listing.ts` — renders `row.transport`
- `packages/nax/src/cli/config-descriptions.ts` — `FIELD_DESCRIPTIONS` for `mcp.servers.<id>.*`
- `packages/nax/test/unit/resources/mcp-merge.test.ts` — merge test patterns
- `packages/nax/test/unit/chat/chat-mcp.test.ts` — `_chatMcpDeps` stubbing pattern

**US-004**
- `docs/guides/mcp-and-interception.md` — the MCP server config table
- `packages/nax-agent/README.md` — the MCP section's transport line
- `packages/nax-agent-acp/README.md` — the MCP section's Transports line
- `packages/nax-agent/CHANGELOG.md` — Keep a Changelog format

### Creates

**US-001**
- `packages/nax-agent/test/unit/mcp/connect-sse.test.ts` — SSE connect, headers, fetch, origin, redirect and close tests

**US-002**
None.

**US-003**
None.

**US-004**
None.

### Modifies

**US-001**
- `packages/nax-agent/test/helpers/mcp-servers.ts` — gains the `sseServer()` fixture and its `SseFixture` type described in Design; `inMemoryServer()` and `httpServer()` keep their behaviour.
- `packages/nax-agent/test/unit/mcp/config-schema.test.ts` — gains the `transport` parse cases of US-001; the existing cases keep their assertions.
- `packages/nax-agent/test/unit/mcp/server-connect.test.ts` — gains the `transport` mapping cases of US-001; the existing cases keep their assertions.
- `packages/nax-agent/test/unit/mcp/pool-call.test.ts` — gains the case that the pool passes `transport` to its stub `connectServer`, using the file's existing stub pattern; the existing cases keep their assertions.

**US-002**
- `packages/nax-agent-acp/test/unit/server/connection.test.ts` — the initialize response pinned `mcpCapabilities` as `{ http: true, sse: false }`; it now pins `{ http: true, sse: true }`.
- `packages/nax-agent-acp/test/unit/server/mcp/parse.test.ts` — the case "sse, acp and unknown types are skipped with a line" expects `old` (type sse) skipped with "`old`: SSE transport is not supported"; it is renamed "acp and unknown types are skipped with a line" and now expects `old` returned in `servers` as an `sse` server and only the acp and unknown lines in `skipped`; other cases are unchanged.
- `packages/nax-agent-acp/test/unit/server/mcp/connect.test.ts` — the tool-limit case uses an url-less `{ type: "sse", name: "old" }` entry only to produce the notice line "`old`: SSE transport is not supported"; an sse entry now needs a url, so that entry becomes `{ type: "acp", name: "old", serverId: "x" }` and the expected first line becomes "`old`: ACP-tunnelled MCP is not supported", with the tool-limit lines unchanged; other cases are unchanged.

**US-003**
- `packages/nax/test/unit/resources/mcp-merge.test.ts` — the case "an sse entry is dropped with a warn" now expects the entry built into the merged config with `transport: "sse"` and no diagnostic; other cases keep their assertions.
- `packages/nax/test/unit/chat/chat-mcp.test.ts` — gains the `transport` row cases of US-003; existing row assertions for stdio and http servers keep their values.
- `packages/nax/src/cli/config-descriptions.ts` — `mcp.servers.<id>.url` says "Streamable-HTTP endpoint"; it now says the endpoint is streamable HTTP unless `transport` is "sse", a `mcp.servers.<id>.transport` entry is added, and `mcp.servers.<id>.headers` says the headers go to an HTTP or SSE MCP server.

**US-004**
- `docs/guides/mcp-and-interception.md` — the server config table gains rows for `url`, `headers` and `transport`, and the `command` row stops saying it is required (a server sets exactly one of `command` and `url`).
- `packages/nax-agent/README.md` — the MCP section says "SSE is not supported"; it now lists `sse` (a url server with `transport: "sse"`) among the transports.
- `packages/nax-agent-acp/README.md` — the MCP section's Transports line says SSE and ACP-tunnelled servers are skipped with a notice; it now lists stdio, streamable HTTP and SSE, and says only ACP-tunnelled servers are skipped.
- `packages/nax-agent/CHANGELOG.md` — has no unreleased section; a `## [Unreleased]` section with `### Added` goes above `## [0.96.1]`, recording the `transport` config field and the `sse` connection kind.
- `packages/nax-agent-acp/CHANGELOG.md` — has no unreleased section; a `## [Unreleased]` section with `### Added` goes above `## [0.96.1]`, recording SSE servers from ACP clients and `mcpCapabilities.sse: true`.
- `packages/nax/CHANGELOG.md` — under the existing `## Unreleased` heading, an `### Added` subsection (created if absent) gets an entry for discovered Claude Code MCP JSON servers of type sse and the chat MCP listing's sse transport label.

### Seams

- US-002 consumes the `kind: "sse"` variant of `McpTransportConfig` that US-001 adds: the US-002 connector AC
  stubs `deps.connect`, triggers `createMcpConnector(deps)(input)` with a parsed `sse` server and asserts the
  config passed.
- US-003 consumes `McpServerConfig.transport` that US-001 adds: the US-003 chat AC stubs
  `_chatMcpDeps.createMcpPool`, triggers `createChatMcp` and asserts the `servers` it received carry
  `transport: "sse"`. The pool's own pass-through of `transport` to `connectServer` is pinned in US-001.

## Acceptance Criteria

### US-001 — SSE transport in nax-agent

- `[unit]` `parseMcpConfig({ servers: { s: { url: "https://x.test/sse", transport: "sse" } } })` returns `ok: true` with `config.servers.s.transport` equal to `"sse"`.
- `[unit]` `parseMcpConfig({ servers: { s: { url: "https://x.test/mcp" } } })` returns `ok: true` and `config.servers.s` has no `transport` key.
- `[unit]` `parseMcpConfig({ servers: { s: { url: "https://x.test/mcp", transport: "http" } } })` returns `ok: true` with `config.servers.s.transport` equal to `"http"`.
- `[unit]` `parseMcpConfig({ servers: { s: { command: "x", transport: "sse" } } })` returns `ok: false` with an `error` containing `transport applies only to a url server`.
- `[unit]` `parseMcpConfig({ servers: { s: { url: "https://x.test/ws", transport: "websocket" } } })` returns `ok: false`.
- `[unit]` `connectMcp({ kind: "sse", url: fixture.url, headers: {} }, opts)` against `sseServer()` returns a connection whose `kind` is `"sse"` and whose `tools` names are `["echo"]`.
- `[unit]` on a connection from `connectMcp` with `kind: "sse"` to `sseServer()`, `connection.call("echo", { a: 1 }, callOpts)` returns `text` equal to `{"a":1}`.
- `[unit]` with `headers: { Authorization: "Bearer tok-123456789" }`, every request the `sseServer()` fixture records for the connection (the stream GET and each POST) carries `authorization` equal to `Bearer tok-123456789`.
- `[unit]` with a `fetch` in the `sse` config, every request of the connection (the stream GET and each POST) goes through that `fetch`, and a global `fetch` replaced for the test is never called.
- `[unit]` `connectMcp` with `kind: "sse"` against `sseServer({ streamStatus: 404 })` throws `McpConnectError` whose message starts `MCP connect failed:`.
- `[unit]` `connectMcp` with `kind: "sse"` against `sseServer({ endpoint: "http://other.test/messages" })` throws `McpConnectError` whose message starts `MCP connect failed:` and contains `Endpoint origin does not match`.
- `[unit]` `connectMcp` with `kind: "sse"` against `sseServer({ redirectTo })`, where `redirectTo` is a second `sseServer()`'s URL on another port (another origin), throws `McpConnectError` and the second fixture records no request.
- `[unit]` after `connection.close()` on an `sse` connection resolves, the `sseServer()` fixture's `openStreams()` reaches 0 (awaited with `waitForCondition`, no fixed sleep) and the fixture has recorded no `DELETE` request.
- `[unit]` `connectMcpServer` with `url` and `transport: "sse"` calls its `deps.connect` with a config whose `kind` is `"sse"` and whose `url` and `headers` are the ones given.
- `[unit]` `connectMcpServer` with `url` and no `transport` calls its `deps.connect` with a config whose `kind` is `"http"`.
- `[unit]` `connectMcpServer` with `url` and `transport: "http"` calls its `deps.connect` with a config whose `kind` is `"http"`.
- `[unit]` `connectMcpServer` with `url`, `transport: "sse"` and a `fetch` calls its `deps.connect` with a config carrying that same `fetch`.
- `[unit]` a pool from `createMcpPool` with server `s` set to `{ url, transport: "sse" }` and a stub `connectServer`, asked for `s`'s tools, calls the stub once with `transport` equal to `"sse"` and `url` equal to the server's url.

Build/static gate note (US-001): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`; `check:api` passes unchanged because no export name is added.

### US-002 — SSE servers from an ACP client

- `[unit]` `initializeResponse(version).agentCapabilities.mcpCapabilities` equals `{ http: true, sse: true }`.
- `[unit]` `parseMcpServers([{ type: "sse", name: "old", url: "https://h.test/sse", headers: [{ name: "X-Key", value: "k1" }] }])` returns one server `{ kind: "sse", name: "old", url: "https://h.test/sse", headers: { "X-Key": "k1" } }` and an empty `skipped`.
- `[unit]` `parseMcpServers` with an `sse` server whose `url` is `not a url` returns no server and the skip line `` `old`: url is not valid ``.
- `[unit]` `parseMcpServers` with an `sse` server whose `url` is `ftp://h.test/sse` returns no server and the skip line `` `old`: url must be http or https ``.
- `[unit]` `createMcpConnector(deps)` given a parsed `sse` server calls `deps.connect` with `{ kind: "sse", url, headers }` taken from that server.
- `[unit]` when `deps.connect` rejects with an error whose message includes `sse-secret-9876` for a parsed `sse` server whose header `Authorization` is `Bearer sse-secret-9876`, the session's notice line for that server starts with `` `old`: `` and has every occurrence of `sse-secret-9876` scrubbed.

Build/static gate note (US-002): `bun run typecheck` and `bun run check:all` in `packages/nax-agent-acp`.

### US-003 — SSE servers in nax resources and chat

- `[unit]` `mergeCatalogMcpServers` with a `claude-project` entry `s` whose server is `{ transport: "sse", url: "https://h.test/sse", headers: {} }` returns `config.servers.s` with `url` `https://h.test/sse` and `transport` `"sse"`, and no diagnostic for `s`.
- `[unit]` `mergeCatalogMcpServers` with an `http` catalog entry returns that server's config with no `transport` key.
- `[unit]` `mergeCatalogMcpServers` with an `sse` entry whose url is `${MISSING_HOST}/sse` and `MISSING_HOST` unset drops it with an error diagnostic containing `mcp server s: ${MISSING_HOST} is not set`.
- `[unit]` `createChatMcp` with a locked config server `s` set to `{ url, transport: "sse" }` and a stubbed `_chatMcpDeps.createMcpPool` calls the stub with `servers.s.transport` equal to `"sse"`.
- `[unit]` `createChatMcp` with a locked config server `s` set to `{ url, transport: "sse" }` reports a row for `s` whose `transport` is `"sse"`.
- `[unit]` `createChatMcp` with a locked config server set to `{ url }` and no `transport` reports a row whose `transport` is `"http"`.
- `[unit]` `FIELD_DESCRIPTIONS["mcp.servers.<id>.transport"]` is a non-empty string that names both `http` and `sse`.

Build/static gate note (US-003): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-004 — SSE transport docs and changelogs

**No-test:** documentation only; no code loads these files.

- `[review]` `docs/guides/mcp-and-interception.md`, the server config key table: a `transport` row says `"http"` (default when omitted) or `"sse"`, valid only with `url`.
- `[review]` `docs/guides/mcp-and-interception.md`, the server config key table: a `url` row and a `headers` row describe the HTTP form, and the `command` row says a server sets exactly one of `command` and `url`.
- `[review]` `packages/nax-agent/README.md`, the MCP section's transports line: lists `stdio`, streamable `http` and `sse` (a url server with `transport: "sse"`).
- `[review]` `packages/nax-agent-acp/README.md`, the MCP section's Transports line: lists `stdio`, streamable HTTP and `sse`, and only ACP-tunnelled servers are skipped.
- `[review]` `packages/nax-agent/CHANGELOG.md`, new `## [Unreleased]` above `## [0.96.1]`, `### Added`: the `transport` field of the `mcp` server config and the `sse` connection kind.
- `[review]` `packages/nax-agent-acp/CHANGELOG.md`, new `## [Unreleased]` above `## [0.96.1]`, `### Added`: SSE MCP servers from ACP clients are connected, and `mcpCapabilities.sse` is `true`.
- `[review]` `packages/nax/CHANGELOG.md`, existing `## Unreleased`, `### Added`: discovered `.mcp.json` servers with `"type": "sse"` are connected instead of dropped, and `/mcp` shows `sse` for them.
