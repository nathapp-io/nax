# SPEC: MCP resource mentions in nax chat

## Summary

In nax chat a person can type `@server:uri` to attach one MCP resource to a message, the way `@path` attaches a
file today, and the `@` picker lists the resources of every MCP server whose resources the agent may read. The
resource is read once, when the message is sent, through the same MCP pool the chat's agent tools use, and travels
in the existing `<nax-mentions>` envelope as a mention record whose path is `server:uri`. A server qualifies under
the same rule as step 2a's `read_resource` tool: a person cannot mention what the agent could not read.

## Motivation

This is G18 step 2b-i (step 2a, #3136, gave the agent `<server>__list_resources` and `<server>__read_resource`).
Today a person who wants a resource's content in the conversation has to ask the agent to read it, spending a
turn and a tool call, or copy it by hand. Claude Code offers `@server:protocol://path` mentions for the same
purpose. Step 2b-ii, a separate later feature, adds MCP prompts as `/server:prompt` commands.

## Design

### Gating (user ruling: same as 2a)

A server's resources can be mentioned exactly when the chat's MCP provider for that server offers its
`read_resource` tool, and listed in the picker exactly when it offers `list_resources`. 2a's provider already
applies every rule (server enabled and attached, `resources` capability advertised, the lock admits at least one
of the server's own tools, `allowedTools`, name shadowing), so the chat asks the provider rather than re-deciding:
it calls the provider's `tools(workdir)` (the provider whose `id` is the server id) and checks the returned local
names. The provider is asked again on each read and each listing, so connection state is re-read each time; the
lock is the one `createChatMcp` read at session start (a lock change made mid-session is not seen).

### Grammar

A mention token is found by the existing `findMentionTokens`; its `path` is split at the FIRST `:`. When the part
before it equals the id of a server the chat attached (`ChatMcpResources.ids`) and the part after it is not empty,
the token is a resource mention: server id = the part before, URI = the part after. Otherwise the token is a file
mention, resolved exactly as today. An unquoted resource token has trailing sentence punctuation (`.`, `,`, `;`,
`:`, `!`, `?`, `)`) stripped from its URI before the read; a quoted token's URI is used verbatim. A URI that is
empty after stripping (`@docs:` or `@docs:.`) makes the token a file mention, resolved exactly as today. The record's `path` is `<server>:<uri>` (after stripping).

### Resolution (one record per distinct `<server>:<uri>`, in typed order, mixed with file records)

1. Dedup: a second token with the same `<server>:<uri>` adds no record and sends no read.
2. Read: `ChatMcpResources.read(serverId, where.cwd, uri, MENTION_FILE_MAX_CHARS)` with the stripped URI. Only when
   stripping removed characters AND that answer is `isError: true`, a second read is sent with the verbatim
   (unstripped) URI, so a listed URI that really ends in `)` or `?` (inserted unquoted by the picker) still resolves.
   The record is built from the second answer when it is `isError: false` (its path is then `<server>:<verbatim
   uri>`); otherwise from the first answer. A rejection is never retried. The dedup key is the stripped
   `<server>:<uri>`.
3. Answer `isError: false`: `status: "attached"`, `note: "<n> lines"` (the existing line count of the content),
   `body` = the content — unless `bytesPreTruncation` is greater than the content's UTF-8 byte length, which makes
   it `status: "cut"` with `note: "first <content bytes> of <bytesPreTruncation> bytes"`.
4. Answer `isError: true`: `status: "refused"`, `note: "not attached: " + <the content's first line, cut to 200
   characters>`, `body: ""`. Server text is untrusted and multi-line; only its first line reaches the transcript.
   When that first line is empty, the note is `not attached: no reason given`.
5. A read that rejects becomes a `refused` record whose note is `not attached: <error message>` (the expander never
   rejects, as today); the remaining tokens are still processed.
6. The existing message total cap (`MENTION_TOTAL_MAX_CHARS`) applies to resource bodies exactly as to file bodies:
   a body that would push the total over becomes `path-only` with note `path only: message too large`.

A blob resource needs no new rule: the pool's formatter already renders it as
`[binary content, <n> bytes, not shown]`, which is attached as text.

### Picker rows

The `@` picker's index becomes a composite: `createMentionResourceIndex(files, resources, workdir)` returns a
`MentionFileIndex` whose `get()` resolves the file list exactly as before and, when the file list has `git: true`,
appends one row `{ path: "<server>:<uri>", folder: false }` per listed resource, servers in `ids` order and each
server's resources in its own order (templates are not listed).

When the listings are requested matters, because the picker (`use-mention-menu.ts`) calls `get()` only when it
opens, not again while a query is typed. So `createMentionResourceIndex` starts the listings when it is CREATED (the screen creates it once per mount, at chat start, before anyone types `@`), and `get()`
never waits for a listing: it appends the rows of the listings that have already settled. The listings run ONE
AFTER ANOTHER in `ids` order (the next server's `entries` is called only after the previous one settled), like the
session's own provider resolution, so mounting never connects every server at once. A listing that yields a
list is kept for the composite index's lifetime (one screen mount, i.e. the chat session) and never requested again.
One that yields `undefined` or rejects is requested again on the next `get()`, with at most one request in flight
per server. Asking again helps only for a listing that timed out or failed on a live connection: the pool keeps a
failed connect for the rest of the session, so such a server stays without rows. A listing that settles while the picker is open shows its rows the next time the picker opens;
`use-mention-menu.ts` is not changed.

Rows are filtered and applied by the existing `filterMentionRows` / `applyMentionRow`, unchanged. Because a bare `@`
(empty query) keeps only rows with no `/` after the folder prefix, a resource row whose URI contains `/` is shown
once the person types at least one character of it (for example `@d`), not on the bare `@`.

### Integration

Symbols read and used as they are:

- `findMentionTokens(text): readonly MentionToken[]` — `packages/nax/src/chat/mentions/mention-tokens.ts`.
- `formatMentionMessage(text, records)` / `parseMentionMessage(message)` — `packages/nax/src/chat/mentions/mention-envelope.ts`; the envelope format does not change.
- `MentionRecord`, `MentionFileIndex`, `MentionFileList`, `MentionFileRow`, `MENTION_FILE_MAX_CHARS`, `MENTION_TOTAL_MAX_CHARS` — `packages/nax/src/chat/mentions/types.ts`.
- `filterMentionRows`, `applyMentionRow`, `mentionQueryAt` — `packages/nax/src/tui/chat/mention-menu.ts`.
- `prepareImageSend(input)` — `packages/nax/src/tui/chat/image-send.ts`; passes `input.where` on to the expander.
- `McpResourceOperations` (`resources`, `listResources`, `readResource`) and `createResourceOperations` — `packages/nax-agent/src/mcp/pool-resources.ts`.
- `createMcpProviders` — `packages/nax-agent/src/mcp/provider.ts`; offers `read_resource` / `list_resources` per 2a.
- `McpResourceList` — `packages/nax-agent/src/mcp/types.ts`, exported from `@nathapp/nax-agent/mcp`. `McpResourceInfo` is NOT exported from that entry, so nax code names a listed resource's type as `McpResourceList["resources"][number]`, never by importing `McpResourceInfo`.

Symbols this feature changes. The baseline exists only to locate the code; it is never the interface to implement.

- `McpPool` — `packages/nax-agent/src/mcp/pool.ts`.
  Baseline: `interface McpPool extends Partial<McpResourceOperations> { instructions?; listTools; call; events; close }`.
  Target: also extends `Partial<McpResourceListing>`, a new interface in `pool-resources.ts`:
  `interface McpResourceListing { resourceEntries(serverId: string, workdir: string, opts: { readonly timeoutMs: number }): Promise<McpResourceList | undefined> }`.
  `createMcpPool` always implements it: `createResourceOperations` in `pool-resources.ts` gains the
  `resourceEntries` implementation and returns `McpResourceOperations & McpResourceListing`, which `pool.ts`
  already spreads into the pool. The `McpResourceOperations` interface and 2a's `resourcePoolOf` are unchanged.
- `ChatMcpState` — `packages/nax/src/chat/chat-mcp.ts`.
  Baseline: `{ servers; diagnostics; events(); withheld() }`.
  Target: adds `readonly resources?: ChatMcpResources`, present exactly when at least one server is attached (the
  pool exists). New interface in the same file:
  ```ts
  export interface ChatMcpResources {
    /** The attached server ids, in row order. */
    readonly ids: readonly string[];
    /** The server's resources when its provider offers list_resources; undefined otherwise or on any failure. */
    entries(serverId: string, workdir: string): Promise<McpResourceList["resources"] | undefined>;
    /** One resource as text when its provider offers read_resource; error as data otherwise. Should not throw (a caller still guards a rejection). */
    read(serverId: string, workdir: string, uri: string, maxBytes: number): Promise<McpServerCallResult>;
  }
  ```
  `chat-mcp.ts` imports the `McpServerCallResult` and `McpResourceList` types from `@nathapp/nax-agent/mcp`
  (`@/mcp` does not re-export them under these names).
  `read` passes the server's configured `timeoutMs` to `pool.readResource`; `entries` passes it to
  `pool.resourceEntries`. `entries` resolves `undefined` (never rejects) when no provider has the id, the provider
  does not offer `list_resources`, or its `tools` rejects. A refused `read` (no provider for the id,
  `read_resource` not offered, or the provider's `tools` rejects) answers `{ content: 'MCP server "<id>" offers no mentionable resources', isError: true,
  bytesPreTruncation: <its byte length> }` without calling the pool.
- `MentionWhere` — `packages/nax/src/chat/mentions/mention-expand.ts`.
  Baseline: `{ cwd; repoRoot; images? }`.
  Target: adds `readonly resources?: ChatMcpResources`; absent means no token is a resource mention.
- `ChatApp` — `packages/nax/src/tui/chat/ChatApp.tsx`: the send path's `where` gains the resources only when present,
  as a conditional spread (`...(host.mcp?.resources ? { resources: host.mcp.resources } : {})`), so a host
  without MCP passes the same `where` as today;
  and `useMentionMenu`'s `indexFor` becomes `(dir) => createMentionResourceIndex(_chatAppDeps.mentionFileIndex(dir),
  host.mcp?.resources, dir)`.

`chat-mcp.ts` already holds the pool and the providers it builds; `ChatHost.mcp` already carries `ChatMcpState`
to the screen, so no host wiring changes.

### Module layout (no import cycle)

`mention-resources.ts` (new) imports only types; `mention-expand.ts` imports from it, never the reverse. It exports
pure helpers: `resourceMentionOf(token, ids)` (the Grammar split and strip; `undefined` for a file mention),
`resourceRecord(path, answer)` (the attached / cut / refused record of Resolution steps 3-4),
`resourceRefusal(path, message)` (step 5), and `lineCount(text)`, which moves here from `mention-expand.ts`
(the file branch imports it back, unchanged in behaviour). Dedup, the read call, the rejection guard and
`applyTotalCap` stay in `mention-expand.ts`. Passing `MENTION_FILE_MAX_CHARS` as the read's `maxBytes` makes the
per-mention cap a byte cap for resources; since a character is at least one byte, the body still fits the
character cap.

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| The token's server is attached but its provider does not offer `read_resource` | `refused` record, note `not attached: MCP server "<id>" offers no mentionable resources`; no pool read |
| The pool's read answers `isError: true` (server unavailable, no resources, unknown URI, timeout) | `refused` record, note `not attached: ` + the answer's first line cut to 200 characters |
| `ChatMcpResources.read` rejects | `refused` record, note `not attached: <error message>`; later tokens still processed |
| The resource text exceeds `MENTION_FILE_MAX_CHARS` | the pool cuts it; `cut` record with the byte note |
| A listing fails, times out, or the server offers no `list_resources` | `resourceEntries` / `entries` answer `undefined`; the picker shows no rows for that server and asks again on the next `get()` |
| The pool's `resourceEntries` deadline passes | answers `undefined`; the connection's `listResources` was called once and is not re-sent |

## Out of Scope

- MCP prompts as `/server:prompt` commands (G18 step 2b-ii, a separate later feature).
- Resource templates: the picker lists no template rows and nothing fills in a template; a typed URI is read as typed.
- Resource rows in the `@` picker when git produced no file list (`git: false`): the picker keeps today's `no file list from git` line.
- Image content inside a resource: an image or other blob is attached as the pool's `[binary content, <n> bytes, not shown]` text, never as an image attachment.
- Resource subscriptions and `notifications/resources/list_changed`: a listed resource set is kept for the session.
- A file whose name starts with an attached server id followed by `:`: the resource mention wins; quoting does not change this.
- Resource mentions in `nax agents run`, the ACP agent, koda, or any surface other than the nax chat TUI.
- Any change to the MCP lock format, `nax mcp lock`, 2a's provider gating, or the `<nax-mentions>` envelope format.
- A new status value in `MentionStatus`: resource records reuse `attached`, `cut`, `refused` and `path-only`.
- A new export name from `@nathapp/nax-agent/mcp`: `McpResourceListing` stays internal to the package, reachable only as a member of the exported `McpPool` type.

## Stories

1. **US-001: structured resource listing in the pool** — `Workdir: packages/nax-agent` — No dependencies.
   `createMcpPool` gains `resourceEntries`, the listing as data for the picker.
2. **US-002: ChatMcpResources** — `Workdir: packages/nax` — Depends on US-001.
   `createChatMcp` exposes `state.resources` with `ids`, `entries` and `read`, gated through the provider.
3. **US-003: resource mentions in the expander** — `Workdir: packages/nax` — Depends on US-002.
   `expandChatMentions` resolves `@server:uri` tokens through `where.resources` per Grammar and Resolution.
4. **US-004: picker rows and screen wiring** — `Workdir: packages/nax` — Depends on US-002, US-003.
   `createMentionResourceIndex` adds resource rows; `ChatApp` passes `host.mcp?.resources` to the send path and the
   picker.
5. **US-005: docs and changelogs** — `Workdir: .` — Depends on US-001, US-002, US-003, US-004. The chat guide
   describes `@server:uri`; the two changelogs record the change.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent/src/mcp/pool-resources.ts` — `createResourceOperations`, `sendResource`'s deadline pattern
- `packages/nax-agent/src/mcp/pool.ts` — `McpPool`, `createMcpPool`, `entry`
- `packages/nax-agent/test/helpers/mcp-pool-fakes.ts` — fake server connections for pool tests
- `packages/nax-agent/test/unit/mcp/pool-resources.test.ts` — 2a's pool resource test patterns
- `packages/nax-agent/test/unit/mcp/connect.test.ts` — replacing `_mcpTransportDeps.create` with an in-memory transport

**US-002**
- `packages/nax/src/chat/chat-mcp.ts` — `createChatMcp`, `ChatMcpState`, `_chatMcpDeps`
- `packages/nax/test/unit/chat/chat-mcp.test.ts` — stubbing `_chatMcpDeps` and building a config
- `packages/nax-agent/src/mcp/provider.ts` — `createMcpProviders` and 2a's resource tool gating
- `packages/nax-agent/src/mcp/server-types.ts` — `McpServerCallResult`

**US-003**
- `packages/nax/src/chat/mentions/mention-expand.ts` — `expandChatMentions`, `expandToken`, `applyTotalCap`, `lineCount`
- `packages/nax/src/chat/mentions/types.ts` — `MentionRecord`, limits
- `packages/nax/test/unit/chat/mentions/mention-expand.test.ts` — expander test patterns
- `packages/nax/test/unit/chat/mentions/mention-expand-limits.test.ts` — total-cap test patterns

**US-004**
- `packages/nax/src/chat/mentions/mention-files.ts` — `createMentionFileIndex`
- `packages/nax/src/tui/chat/use-mention-menu.ts` — how the picker calls `get()`
- `packages/nax/src/tui/chat/ChatApp.tsx` — `_chatAppDeps`, `useMentionMenu` options, `imagePrepare`
- `packages/nax/test/ui/chat/chat-app-mentions.test.tsx` — sending a mention through the screen
- `packages/nax/test/ui/chat/chat-mention-picker.test.tsx` — driving the picker through the screen

**US-005**
- `docs/guides/chat.md` — `## Writing messages` table
- `packages/nax-agent/CHANGELOG.md` — `## [Unreleased]`

### Creates

**US-001**
- `packages/nax-agent/test/unit/mcp/pool-resource-entries.test.ts` — `resourceEntries` tests

**US-002**
- `packages/nax/test/unit/chat/chat-mcp-resources.test.ts` — `ChatMcpResources` tests

**US-003**
- `packages/nax/src/chat/mentions/mention-resources.ts` — the resource branch of the expander (split, parse, record building)
- `packages/nax/test/unit/chat/mentions/mention-expand-resources.test.ts` — resource mention tests

**US-004**
- `packages/nax/src/chat/mentions/mention-resource-index.ts` — `createMentionResourceIndex`
- `packages/nax/test/unit/chat/mentions/mention-resource-index.test.ts` — composite index tests
- `packages/nax/test/ui/chat/chat-app-resource-mentions.test.tsx` — screen-level send and picker tests

**US-005**
None.

### Modifies

**US-001**
- `packages/nax-agent/src/mcp/pool-resources.ts` — adds the `McpResourceListing` interface and the `resourceEntries` implementation (single dispatch under its own deadline, `undefined` on any failure); `createResourceOperations` returns `McpResourceOperations & McpResourceListing`. The three 2a operations are unchanged.
- `packages/nax-agent/src/mcp/pool.ts` — `McpPool` also extends `Partial<McpResourceListing>`; the existing spread of `createResourceOperations`'s result already carries `resourceEntries` into the pool.

**US-002**
- `packages/nax/src/chat/chat-mcp.ts` — adds `ChatMcpResources` and `ChatMcpState.resources`; existing fields unchanged.

**US-003**
- `packages/nax/src/chat/mentions/mention-expand.ts` — `MentionWhere` gains `resources`; `expandToken` tries the resource branch first; `lineCount` moves to the new mention-resources module this story creates and is imported back. File-mention behaviour is unchanged.

**US-004**
- `packages/nax/src/tui/chat/ChatApp.tsx` — `imagePrepare`'s `where` gains `resources` by conditional spread, only when `host.mcp?.resources` is present; `useMentionMenu`'s `indexFor` wraps the file index in `createMentionResourceIndex`.
- `packages/nax/src/chat/mentions/index.ts` — exports `createMentionResourceIndex`.
- `packages/nax/src/chat/index.ts` — re-exports `createMentionResourceIndex` and the `ChatMcpResources` type.

**US-005**
- `docs/guides/chat.md` — the `## Writing messages` table gains a `@server:uri` row: attaches one MCP resource, which servers qualify (those whose resources the agent may read), and that the `@` menu lists them.
- `packages/nax-agent/CHANGELOG.md` — under the existing `## [Unreleased]`, `### Added`: `McpPool.resourceEntries`, the structured resource listing.
- `packages/nax/CHANGELOG.md` — under the existing `## Unreleased`, an `### Added` entry: `@server:uri` MCP resource mentions in nax chat and their picker rows.

### Seams

- US-002 consumes US-001's `resourceEntries`: its ACs build `createChatMcp` with a stub pool whose `resourceEntries` is a spy and assert the spy's arguments.
- US-003 consumes US-002's `ChatMcpResources.read`: its ACs call `expandChatMentions` (the entry point the screen's send path calls) with a stub `where.resources` and assert the stub's calls.
- US-004 consumes US-002's `ChatMcpResources` and US-003's expander: its screen ACs mount `ChatApp` with a host whose `mcp.resources` is a stub, type and submit at the prompt, and assert the stub's calls and `host.send`'s message.

## Acceptance Criteria

### US-001 — structured resource listing in the pool

- `[unit]` `pool.resourceEntries("docs", workdir, { timeoutMs: 500 })` from `createMcpPool` over a fake server connection with `resources: true` whose `listResources` returns one resource and one template returns that same list (the resource's `uri` and `name`, and the template's `uriTemplate`).
- `[unit]` in the same setup, the fake connection's `listResources` is called exactly once, with `timeoutMs: 500`.
- `[unit]` `pool.resourceEntries` for a server id not in the pool's servers resolves `undefined` and makes no connection.
- `[unit]` `pool.resourceEntries` for a server whose connect fails resolves `undefined` and does not throw.
- `[unit]` `pool.resourceEntries` for a server whose connection's `resources` is absent resolves `undefined`, and that connection's `listResources` (when present) is not called.
- `[unit]` `pool.resourceEntries` whose connection's `listResources` rejects with `McpCallError` resolves `undefined` and does not throw.
- `[unit]` `pool.resourceEntries` with `timeoutMs: 100` whose connection's `listResources` never settles resolves `undefined` after the deadline, and `listResources` was called exactly once.
- `[unit]` `pool.listResources`, `pool.readResource` and `pool.resources` answer exactly as before for the same fake connection after `resourceEntries` was called on it (a `readResource` returns `isError: false` with the formatted contents).
- `[integration]` `createMcpPool` over one url server (with `_mcpTransportDeps.create` replaced for the test to return the in-memory fixture server's client transport, as `connect.test.ts` does) whose fixture serves two resources answers `resourceEntries` with a list whose `resources` carry the fixture's two URIs in the fixture's order.

Build/static gate note (US-001): `bun run typecheck`, `bun run check:all` and `check:api` in `packages/nax-agent`; no new export name, so the api snapshot is unchanged.

### US-002 — ChatMcpResources

The ACs stub `_chatMcpDeps.createMcpPool` with a stub pool and `_chatMcpDeps.readLock`, and stub
`_chatMcpDeps.createMcpProviders` with providers whose `id` is the server id and whose `tools(workdir)` returns
tools with the chosen local names, unless an AC says the real `createMcpProviders` is used. The config has one
enabled configured server `docs` with `timeoutMs: 7000` unless an AC says otherwise.

- `[unit]` `createChatMcp` with no enabled MCP server returns `state.resources` undefined.
- `[unit]` `createChatMcp` with enabled configured servers `docs` and `tickets` returns `state.resources.ids` equal to `["docs", "tickets"]`.
- `[unit]` `createChatMcp` with a catalog server the lock does not list returns `state.resources.ids` that do not contain that server's id.
- `[unit]` `state.resources.read("docs", "/w", "mem://a", 1000)` when the `docs` provider's `tools("/w")` includes `read_resource` calls the stub pool's `readResource` once with `"docs"`, `"/w"`, `"mem://a"` and `{ timeoutMs: 7000, maxBytes: 1000 }`, and returns the pool's answer unchanged.
- `[unit]` `state.resources.read("docs", "/w", "mem://a", 1000)` calls the `docs` provider's `tools` with `"/w"`.
- `[unit]` `state.resources.read` when the `docs` provider's `tools` lists no `read_resource` returns `isError: true` with content `MCP server "docs" offers no mentionable resources`, and the pool's `readResource` is not called.
- `[unit]` `state.resources.read("ghost", "/w", "mem://a", 1000)` for an id no provider has returns `isError: true` with content `MCP server "ghost" offers no mentionable resources`, and the pool's `readResource` is not called.
- `[unit]` `state.resources.read` when the `docs` provider's `tools` rejects returns `isError: true` with content `MCP server "docs" offers no mentionable resources` and does not throw.
- `[unit]` `state.resources.entries("docs", "/w")` when the `docs` provider's `tools("/w")` includes `list_resources` calls the stub pool's `resourceEntries` once with `"docs"`, `"/w"` and `{ timeoutMs: 7000 }`, and returns the `resources` array of the list it answered.
- `[unit]` `state.resources.entries` when the `docs` provider's `tools` lists no `list_resources` resolves `undefined`, and the pool's `resourceEntries` is not called.
- `[unit]` `state.resources.entries` when the pool's `resourceEntries` resolves `undefined` resolves `undefined`.
- `[unit]` `state.resources.entries` over a stub pool with no `resourceEntries` method resolves `undefined`.
- `[unit]` `state.resources.entries` when the `docs` provider's `tools` rejects resolves `undefined` and does not throw, and the pool's `resourceEntries` is not called.
- `[unit]` with the real `createMcpProviders` over a stub pool whose `listTools` returns one tool `search`, whose `resources` returns true, and which carries `listResources` and `readResource` spies (all three resource operations, as 2a's `resourcePoolOf` requires), and a `readLock` whose lock lists `docs` with no admitted tool, `state.resources.read("docs", "/w", "mem://a", 1000)` returns `isError: true` with content `MCP server "docs" offers no mentionable resources`, and the pool's `readResource` is not called.
- `[unit]` with the real `createMcpProviders` over the same stub pool (all three resource operations present) and a `readLock` whose lock admits `search` for `docs`, `state.resources.read("docs", "/w", "mem://a", 1000)` calls the stub pool's `readResource` once.

Build/static gate note (US-002): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-003 — resource mentions in the expander

The ACs call `expandChatMentions(text, where)` with `where.cwd` and `where.repoRoot` a temporary repo, and
`where.resources` a stub whose `ids` is `["docs"]` and whose `read` is a spy answering
`{ content: "line one\nline two\n", isError: false, bytesPreTruncation: 18 }`, unless an AC says otherwise.

- `[unit]` `"see @docs:mem://a now"` calls `where.resources.read` once with `"docs"`, `where.cwd`, `"mem://a"` and `MENTION_FILE_MAX_CHARS`.
- `[unit]` `"see @docs:mem://a now"` returns one record `{ path: "docs:mem://a", status: "attached", note: "2 lines", body: "line one\nline two\n" }`.
- `[unit]` the message returned for `"see @docs:mem://a now"` parses back with `parseMentionMessage` to text `"see @docs:mem://a now"` and the same one record.
- `[unit]` when `read` answers `{ content: "abc", isError: false, bytesPreTruncation: 5000 }`, the record is `status: "cut"` with note `first 3 of 5000 bytes`.
- `[unit]` when `read` answers `isError: true` with content `MCP resource read mem://a failed: not found\nsecond line`, the record is `status: "refused"`, `body: ""`, note `not attached: MCP resource read mem://a failed: not found`.
- `[unit]` when `read` answers `isError: true` with a single-line content of 500 `x` characters, the record's note is `not attached: ` followed by exactly 200 `x` characters.
- `[unit]` when `read` rejects with an `Error` whose message is `boom`, the record is `status: "refused"` with note `not attached: boom`, and a following `@docs:mem://b` in the same text still yields its own `attached` record.
- `[unit]` `"@other:mem://a"` (an id not in `ids`) calls no `read` and, with no file of that name, returns no record.
- `[unit]` with `where.resources` absent, `"@docs:mem://a"` returns no record and the message equals the text.
- `[unit]` `"@docs:mem://a and @docs:mem://a"` calls `read` once and returns one record.
- `[unit]` `"read @docs:mem://a."` calls `read` exactly once, with `"mem://a"`, and returns a record with path `docs:mem://a`.
- `[unit]` `"@docs:wiki://Foo_(bar)"`, with `read` answering `isError: true` for `"wiki://Foo_(bar"` and `{ content: "page", isError: false, bytesPreTruncation: 4 }` for `"wiki://Foo_(bar)"`, calls `read` twice in that order and returns one `attached` record with path `docs:wiki://Foo_(bar)` and body `page`.
- `[unit]` `"@docs:mem://x)"`, with `read` answering `isError: true` with content `first failure` for `"mem://x"` and `isError: true` for `"mem://x)"`, returns one `refused` record with path `docs:mem://x` and note `not attached: first failure`.
- `[unit]` when `read` answers `isError: true` with content `""`, the record's note is `not attached: no reason given`.
- `[unit]` `'@"docs:mem://a b."'` calls `read` with `"mem://a b."`.
- `[unit]` `"@docs:"` calls no `read` and returns no record.
- `[unit]` `"@docs:."` calls no `read`, and with a committed file named `docs:.` absent returns no record (the token was resolved as a file mention).
- `[unit]` with a committed file `a.txt` in the repo, `"@a.txt @docs:mem://a"` returns two records in that order: the file's `attached` record, then the resource's.
- `[unit]` when `read` answers a body of 300000 characters for every URI, `"@docs:mem://a @docs:mem://b"` returns the first record `attached` and the second `path-only` with note `path only: message too large`.

Build/static gate note (US-003): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-004 — picker rows and screen wiring

Index ACs build `createMentionResourceIndex(files, resources, "/w")` with `files` a stub `MentionFileIndex` whose
`get` resolves `{ git: true, rows: [{ path: "a.txt", folder: false }] }` and `resources` a stub with `ids`
`["docs"]` and an `entries` spy, unless an AC says otherwise.

- `[unit]` creating the index calls `entries("docs", "/w")` once, before any `get()` call.
- `[unit]` with `ids` `["docs", "tickets"]`, creating the index calls `entries` for `docs` only; `entries` for `tickets` is called once after the `docs` listing settles.
- `[unit]` while `entries` has not settled, `get()` resolves `{ git: true, rows: [{ path: "a.txt", folder: false }] }`.
- `[unit]` after `entries("docs", "/w")` resolved `[{ uri: "mem://a", name: "a" }]`, the next `get()` resolves rows `a.txt` then `{ path: "docs:mem://a", folder: false }`.
- `[unit]` once `entries` resolved a list, three further `get()` calls make no further `entries` call.
- `[unit]` when `entries` resolves `undefined`, the next `get()` adds no resource row and calls `entries` a second time.
- `[unit]` when `entries` rejects, `get()` still resolves the file rows, and the next `get()` calls `entries` again.
- `[unit]` after a first `entries` resolved `undefined`, two `get()` calls made before the second `entries` request settles make exactly one more `entries` call between them.
- `[unit]` with `ids` `["docs", "tickets"]` and both listings resolved, the resource rows list every `docs:` row before every `tickets:` row, each server's rows in the order its `entries` returned them.
- `[unit]` with `resources` undefined, `get()` resolves exactly the file index's list.
- `[unit]` when the file index resolves `{ git: false, rows: [] }`, `get()` resolves `{ git: false, rows: [] }` even after `entries` resolved a list.
- `[unit]` when the file index's `get` rejects, `get()` rejects with the same error.
- `[integration]` `ChatApp` mounted with a host whose `mcp.resources` has `ids` `["docs"]` and a `read` spy answering `{ content: "hello", isError: false, bytesPreTruncation: 5 }`: typing `@docs:mem://a hi` and pressing return makes `host.send` receive a message whose `parseMentionMessage` records are one `{ path: "docs:mem://a", status: "attached", body: "hello" }`, and `read` was called with the screen's `cwd` as its workdir.
- `[integration]` `ChatApp` mounted, with `_chatAppDeps.mentionFileIndex` stubbed (as `chat-mention-picker.test.tsx` does) to an index resolving `{ git: true, rows: [] }`, and a host whose `mcp.resources` has `ids` `["docs"]` and an `entries` spy answering `[{ uri: "mem://a", name: "a" }]`: the spy is called once at mount, before anything is typed; after its promise has resolved, typing `@do` (opening the picker for the first time) draws a picker row `docs:mem://a`, and pressing tab leaves a prompt whose text starts with `@docs:mem://a`.
- `[integration]` `ChatApp` mounted with a host whose `mcp` is undefined: typing `@docs:mem://a hi` and pressing return makes `host.send` receive exactly `@docs:mem://a hi`, and the screen's expander is called with a `where` that has no `resources` key.

Build/static gate note (US-004): `bun run typecheck` and `bun run check:all` in `packages/nax`; the screen tests run under the package's `test:ui`.

### US-005 — docs and changelogs

**No-test:** documentation only; no code loads these files.

- `[review]` `docs/guides/chat.md`, `## Writing messages` table: a `@server:uri` row says it attaches one MCP resource and that the `@` menu lists the resources of servers whose resources the agent may read.
- `[review]` `packages/nax-agent/CHANGELOG.md`, `## [Unreleased]`, `### Added`: an entry for `McpPool.resourceEntries`.
- `[review]` `packages/nax/CHANGELOG.md`, `## Unreleased`, `### Added`: an entry for `@server:uri` MCP resource mentions in nax chat.
