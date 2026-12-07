# SPEC: MCP prompts as /server:prompt commands in nax chat

## Summary

In nax chat a person can type `/server:prompt [args]` to run one MCP prompt: nax asks the server for the prompt
(`prompts/get`) with the typed arguments filled in positionally, and sends what the server answers as ONE user
turn. The turn travels in a new `<mcp-prompt>` envelope, so the transcript shows one compact row (the typed line,
then `MCP prompt <server>:<prompt> · N lines`, expandable) the way a skill invocation does. Image parts of the
prompt become real image attachments when the model reads images. The `/` menu lists the prompts of every server
that qualifies. A server qualifies only when the chat's agent may call at least one of the server's own tools,
because prompt text is server-written and is sent as the person's own message.

## Motivation

This is G18 step 2b-ii. Step 2a (#3136) gave the agent resource tools and step 2b-i (#3137) gave the person
`@server:uri` resource mentions. MCP servers also publish prompts: named, parameterised messages ("review this
file", "summarise this ticket") meant to be picked by a person. nax drops them today. Claude Code offers them as
slash commands; nax chat already runs skills and catalog commands as `/name`, so prompts join the same surface.

## Design

### User rulings (2026-12-07)

1. **Gate.** A server's prompts are offered (menu rows) and run (`/server:prompt`) only when the server is attached
   to the chat AND the chat's provider for that server offers at least one of the server's OWN tools, i.e. a tool
   without the `builtin` marker (the lock admits it and `allowedTools` keeps it). The server must also advertise
   the `prompts` capability. No lock change.
2. **Name clash.** Built-ins win, then catalog commands and skills (including plugin-qualified `/<plugin>:<name>`),
   then MCP prompts. A prompt whose `server:prompt` name a built-in or catalog entry answers is unreachable and has
   no menu row.
3. **Send shape.** All of the prompt's messages become ONE user turn inside an `<mcp-prompt>` envelope; an
   assistant message is kept under an `[assistant]` label line. The transcript shows one compact row, like a skill.
4. **Non-text parts.** Image parts are attached as real images (subject to the brain and the image limits);
   audio, blobs and resource links become one-line text notes.
5. **Arguments.** Positional: a double-quoted token keeps its spaces, the last declared argument takes the rest of
   the line, a missing required argument shows the usage line and sends nothing.

### Layers

`connectMcp` (connection, `McpConnection`) → `connectMcpServer` (`McpServerConnection`) → `createMcpPool`
(`McpPool`) → `createChatMcp` (`ChatMcpState.prompts`) → slash dispatch and the `/` menu. Each layer mirrors how 2a
carried resources through the same layers.

### Connection layer (US-001)

New types in `packages/nax-agent/src/mcp/types.ts`:

```ts
export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  /** The server's `required`; absent on the wire reads as false. */
  readonly required: boolean;
}
export interface McpPromptInfo {
  readonly name: string;
  readonly description?: string;
  /** The server's declared arguments in its order; [] when it declared none. */
  readonly arguments: readonly McpPromptArgument[];
}
export type McpPromptContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string } // base64 as the server sent it
  | { readonly type: "audio"; readonly mimeType: string; readonly bytes: number } // decoded byte count only
  | { readonly type: "resource"; readonly uri: string; readonly text: string }
  | { readonly type: "resource"; readonly uri: string; readonly blobBytes: number }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string };
export interface McpPromptMessage {
  readonly role: "user" | "assistant";
  readonly content: McpPromptContent;
}
export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}
```

`McpConnection` (baseline: `{ kind; pid; tools; instructions?; resources?; listResources?; readResource?; call;
onClose; close }`) gains, as optional members exactly like 2a's resource members:

- `readonly prompts?: boolean` — whether the server declared the `prompts` capability; `connectMcp` always sets it.
- `listPrompts?(opts: McpResourceCallOptions): Promise<readonly McpPromptInfo[]>` — `client.listPrompts(undefined,
  options)` with `options` from the existing `resourceRequestOptions` (so `cacheMode: "bypass"`: a server's `ttlMs`
  never makes a second call answer from the SDK cache). Called without a cursor, the SDK walks every page itself (up
  to its `listMaxPages` cap, 64), exactly as `listResourcesAll` relies on for `resources/list`.
- `getPrompt?(name: string, args: Readonly<Record<string, string>>, opts: McpResourceCallOptions): Promise<McpPromptResult>`
  — one `client.getPrompt({ name, arguments: args }, { signal, timeout })` request. `getPrompt` is not a cacheable
  SDK verb, so its options are plain request options with no `cacheMode`.

A failure rejects with `McpCallError` whose message is `MCP prompt list failed: <reason>` or
`MCP prompt get <name> failed: <reason>`, the reason built by the existing `callFailureReason` (an SDK request
timeout reads `timed out after <n> ms`), through the existing `resourceCall` helper. A closed connection rejects
with the same prefix and the existing `CLOSED_REASON`.

The mapping from the SDK's prompt content to `McpPromptContent` lives in a new
`packages/nax-agent/src/mcp/prompt-content.ts` (`toPromptContent`), so `connect.ts` stays under the 600-line ceiling.

`McpServerConnection` in `server-types.ts` gains the same three members, the verbs taking `opts: { timeoutMs }`;
`connectMcpServer` forwards them exactly as it forwards `listResources` / `readResource` (a signal of
`AbortSignal.timeout(opts.timeoutMs)`), rejecting with `MCP prompt list failed: the connection does not support
prompts` / `MCP prompt get <name> failed: the connection does not support prompts` when the shared connection has no
such verb.

Test fixture: `inMemoryServer` (`packages/nax-agent/test/helpers/mcp-servers.ts`) gains an optional sixth parameter
`prompts?: FixturePrompts`; when given, the server declares the `prompts` capability and answers both verbs:

```ts
export interface FixturePrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly { readonly name: string; readonly description?: string; readonly required?: boolean }[];
}
export interface FixturePrompts {
  readonly list: readonly FixturePrompt[];
  /** Answers prompts/get; a throw becomes a JSON-RPC error answer. */
  readonly get: (name: string, args: Record<string, string>) => GetPromptResult | Promise<GetPromptResult>;
  /** When set, prompts/list answers this error instead of the list. */
  readonly listError?: string;
  /** When set, prompts/list answers carry this ttlMs. */
  readonly listTtlMs?: number;
}
```

`InMemoryFixture` gains `promptCalls: { method: "prompts/list" | "prompts/get"; name?: string; args?: Record<string, string> }[]`,
one entry appended per request the server receives, in arrival order.

### Pool layer (US-002)

New file `packages/nax-agent/src/mcp/pool-prompts.ts` (`pool.ts` is near the 600-line source ceiling), built like
`pool-resources.ts` and reaching connections only through the pool's `entry()`:

```ts
export type McpPromptAnswer =
  | { readonly ok: true; readonly result: McpPromptResult }
  | { readonly ok: false; readonly reason: string };

export interface McpPromptOperations {
  /** The server's prompts, or undefined on ANY failure (unknown, disabled, connect failed, no capability, rejection, deadline). Never throws. */
  promptEntries(serverId: string, workdir: string, opts: { readonly timeoutMs: number }): Promise<readonly McpPromptInfo[] | undefined>;
  /** One prompt, or the reason it could not be had. Never throws. Sent once, never re-dispatched. */
  getPrompt(
    serverId: string,
    workdir: string,
    name: string,
    args: Readonly<Record<string, string>>,
    opts: { readonly timeoutMs: number },
  ): Promise<McpPromptAnswer>;
}
export function createPromptOperations(args: {
  entry: (serverId: string, workdir: string) => Promise<{ readonly connection: McpServerConnection } | undefined>;
  servers: Readonly<Record<string, McpServerConfig>>;
}): McpPromptOperations;
```

`getPrompt`'s `reason` for each failure, in this order:

| Case | `reason` |
|:--|:--|
| `entry()` gives no connection (unknown, disabled, connect failed) | `MCP server "<id>" is unavailable` |
| the connection's `prompts` is not `true`, or it has no `getPrompt` | `MCP server "<id>" offers no prompts` |
| the request rejects | the error's message, passed through `redactMcpReason` with the server's config |
| the request outlives `opts.timeoutMs` (the pool's own deadline, `cancellableDelay` like `listEntries`) | `MCP prompt get <name> failed: timed out after <timeoutMs> ms` |

`McpPool` (baseline: `interface McpPool extends Partial<McpResourceOperations>, Partial<McpResourceListing> { … }`)
target: also extends `Partial<McpPromptOperations>`; `createMcpPool` always implements it by spreading
`createPromptOperations({ entry, servers })` into the pool, as it spreads `createResourceOperations`. The
`./mcp` entry (`packages/nax-agent/src/mcp/index.ts`) additionally exports the types `McpPromptArgument`,
`McpPromptInfo`, `McpPromptContent`, `McpPromptMessage`, `McpPromptResult` and `McpPromptAnswer`; the api snapshot
`packages/nax-agent/api/nax-agent.api.txt` is regenerated with `bun run api:update`.

### Chat state (US-003)

`ChatMcpState` in `packages/nax/src/chat/chat-mcp.ts` (baseline: `{ servers; diagnostics; resources?; events();
withheld() }`) target adds `readonly prompts?: ChatMcpPrompts`, present exactly when `resources` is (at least one
server attached). New interface in the same file:

```ts
export interface ChatMcpPrompts {
  /** The attached server ids, in row order (the same list as resources.ids). */
  readonly ids: readonly string[];
  /** The server's prompts when it passes the gate; undefined otherwise or on any failure. Never rejects. */
  entries(serverId: string, workdir: string): Promise<readonly McpPromptInfo[] | undefined>;
  /** One prompt when the server passes the gate; { ok: false } otherwise. Never rejects. */
  get(serverId: string, workdir: string, name: string, args: Readonly<Record<string, string>>): Promise<McpPromptAnswer>;
}
```

Gate (ruling 1): the provider whose `id` is the server id is asked `tools(workdir)` on every `entries` and `get`,
and the server passes when the answer contains at least one tool whose `builtin` is not `true`. A missing provider,
a rejecting `tools`, or no such tool fails the gate. A failed gate makes `entries` resolve `undefined` and `get`
resolve `{ ok: false, reason: 'MCP server "<id>" offers no prompts to this chat' }`, without calling the pool. A
pass calls `pool.promptEntries` / `pool.getPrompt` with the server's configured `timeoutMs`. A pool without the
method answers the same as a failed gate. Types come from `@nathapp/nax-agent/mcp`.

### Envelope (US-004) and transcript row (US-005)

New module `packages/nax/src/chat/mcp-prompt-message.ts`:

- `renderMcpPrompt(result: McpPromptResult, opts: { readonly readsImages: boolean; readonly model: string }): { readonly body: string; readonly images: readonly ImageAttachment[] }`.
  The messages in order, joined by one blank line (`"\n\n"`). A user message is its content's text. An assistant
  message is the line `[assistant]`, a newline, then its content's text. Content text per type:

  | Part | Text |
  |:--|:--|
  | text | the text as sent |
  | resource with text | the text as sent |
  | resource with blob | `[binary content, <blobBytes> bytes, not shown]` |
  | resource_link | `[resource link: <name> <uri>]` |
  | audio | `[audio content, <mimeType>, <bytes> bytes, not shown]` |
  | image, attached | `[Image #<n>]`, n = 1-based position among this render's attachments |
  | image, not attached | `[image content, <mimeType>, not attached: <why>]` |

  An image is attached as `{ mimeType, data }` unless, checked in this order: `readsImages` is false
  (why = `<model> cannot read images`); `validateImageAttachments([image])` returns a reason (why = that reason);
  `MAX_IMAGES_PER_MESSAGE` images are already attached (why = `more than <MAX_IMAGES_PER_MESSAGE> images`); its
  `data.length` plus the attached images' total would exceed `MAX_REQUEST_IMAGE_BASE64_CHARS` (why =
  `images over the per-message size limit`). The prompt is still sent; only the image is replaced by its note.
- `buildMcpPromptMessage({ server, name, args, body }): string` — `<mcp-prompt server="<server>" name="<name>">`,
  newline, body, then `"\n</mcp-prompt>"`; followed by `"\n\n" + args` when `args` (the typed rest, trimmed) is not
  empty. Server ids match `MCP_SERVER_ID_RE`; a prompt name is never offered or run when it contains whitespace,
  `"`, or a control character (US-007, US-009), so neither attribute needs escaping.
- `parseMcpPromptMessage(message): { server; name; args; body } | undefined` — the inverse, with the delimiters
  `parseSkillInvocation` uses: a message ending in `"\n</mcp-prompt>"` has no args; otherwise the LAST
  `"\n</mcp-prompt>\n\n"` ends the body and the text after it is the args. So a body containing `</mcp-prompt>`
  round-trips. The header is the first line and must match `<mcp-prompt server="<id>" name="<name>">` exactly
  (attribute values with no `"`); any other first line, or no closing delimiter, answers `undefined`.

Transcript: the `skill` entry of `TranscriptEntry` (baseline `{ kind: "skill"; name; args; body; open? }`) target
adds `origin?: "mcp"`. `sentEntries` (`packages/nax/src/tui/chat/mention-send.ts`) checks `parseMcpPromptMessage`
right after `parseSkillInvocation` and returns `{ kind: "skill", name: "<server>:<name>", args, body, origin: "mcp" }`
followed by `imageRows(images, 0, missing)`, so a live turn and a resumed one draw alike. `skillLines`
(`packages/nax/src/tui/chat/layout.ts`) uses the label `MCP prompt <name> · <n> <line|lines> <hint>` when `origin`
is `"mcp"`, and today's `skill <name> · …` otherwise.

### Arguments (US-006), send preparation (US-007), dispatch and screen wiring (US-008)

`SlashOutcome` (`packages/nax/src/tui/chat/slash-commands.ts`) gains
`{ kind: "mcp-prompt"; serverId: string; prompt: string; rest: string }`. `catalogCommand`, after the catalog
command and skill lookups miss and before `unknown command`, returns that outcome when `host.mcp?.prompts` is
present, the command name contains `:`, the part before the FIRST `:` is in `prompts.ids`, and the part after is
not empty. Built-ins are matched earlier by the `switch`, and the catalog lookups run first, so ruling 2 holds
without a new check. On an ACP brain `acpDispatch` forwards every non-built-in line as typed before this is reached
(unchanged).

New module `packages/nax/src/tui/chat/mcp-prompt-args.ts` (US-006) holds `parsePromptArgs` and `promptUsage`;
new module `packages/nax/src/tui/chat/mcp-prompt-send.ts` (US-007) holds `prepareMcpPromptSend`:

- `parsePromptArgs(rest: string, declared: readonly McpPromptArgument[]): { ok: true; args: Record<string, string> } | { ok: false }`.
  Tokens are split on whitespace (space, tab, newline). A `"` opens a quoted token only at the start of a token; it
  runs to the next `"` (the quotes are removed; an unclosed quote runs to the end of the line), and text right after
  the closing quote starts the next token. A `"` inside an unquoted token is literal. A quoted token may be empty
  (`""`), and an empty value still counts as given. Token i fills declared argument i. When there are more tokens than
  declared arguments, the LAST declared argument takes the text of the line from the start of its token to the end,
  trimmed, exactly as typed (quotes included). An argument with no token is omitted from `args`. `ok: false` when
  a required argument has no token, or when no argument is declared and `rest` is not blank.
- `promptUsage(serverId, prompt, declared): string` — `usage: /<server>:<prompt>` then, per declared argument, ` <name>`
  when required and ` [name]` when not.
- `prepareMcpPromptSend(input: { serverId; prompt; rest; prompts: ChatMcpPrompts; cwd; model; acceptsImages: () => Promise<boolean> }): Promise<{ message: string; images: readonly ImageAttachment[] } | { notice: string }>`.
  Steps, each failure a `notice` and nothing sent (`<line>` = `/<serverId>:<prompt>`):
  1. `prompts.entries(serverId, cwd)`; `undefined` → `prompt <line> not sent: MCP server "<serverId>" listed no prompts`.
  2. The entry whose `name` equals `prompt`; none, or a name with whitespace, `"` or a control character →
     `prompt <line> not sent: no prompt "<prompt>" on MCP server "<serverId>"`.
  3. `parsePromptArgs`; `ok: false` → the notice is `promptUsage(...)`.
  4. `prompts.get(serverId, cwd, prompt, args)`; `ok: false` → `prompt <line> not sent: <reason's first line, cut to 200 characters>`.
  5. `acceptsImages()` is called only when a message has an image part; a rejection reads as `false`.
  6. `renderMcpPrompt`; an empty body (no messages, or only empty text) → `prompt <line> not sent: the prompt
     returned no content`; a body longer than `MENTION_TOTAL_MAX_CHARS` characters →
     `prompt <line> not sent: the prompt is longer than <MENTION_TOTAL_MAX_CHARS> characters`.
  7. `{ message: buildMcpPromptMessage({ server, name: prompt, args: rest.trim(), body }), images }`.
  A rejection anywhere (a host that broke the never-rejects contract) → `prompt <line> not sent: <error message>`.

`ChatApp.runCommand` (`packages/nax/src/tui/chat/ChatApp.tsx`, US-008) narrows `outcome.kind === "mcp-prompt"` BEFORE
the existing catalog-command fall-through (which destructures `{ name, template, rest }`) and calls
`sendTurn({ message: "/<serverId>:<prompt><rest>" }, prepare)`, where `prepare` calls `prepareMcpPromptSend` with the screen's
`cwd`, `host.current().model` and `host.acceptsImages` (absent → `false`), returns a `notice` as is, and on success
calls `noteUserTurn()` and returns `{ message, images }`.

### Menu rows (US-009)

New module `packages/nax/src/tui/chat/mcp-prompt-index.ts`:
`createMcpPromptIndex(prompts: ChatMcpPrompts | undefined, workdir: string, onChange: () => void): { rows(): readonly McpPromptRow[]; dispose(): void }`
with `McpPromptRow = { serverId: string; prompt: McpPromptInfo }`. On creation it lists the servers ONE AFTER
ANOTHER in `ids` order (the next `entries` call only after the previous settled), so this index has at most one
listing in flight (the 2b-i resource index runs its own sequence beside it). Each listing that resolves a list is kept for the index's lifetime and calls `onChange` once;
`undefined` or a rejection keeps no rows for that server and is not retried (the run path asks the server again).
`rows()` returns the kept rows, servers in `ids` order, each server's prompts in its order. Listing at mount is
intended (the menu must have rows before anyone types `/`); each listing may connect its server. The index also has
`dispose()`: after it, a listing that settles keeps no rows and calls no `onChange`, and no further server is listed.
`ChatApp` disposes the index on unmount.

`slashMenuItemsForModel(catalog, model, promptRows = [])` (`packages/nax/src/tui/chat/slash-menu.ts`) appends, after
the catalog items and only when the brain is not ACP, one item per row whose name `<serverId>:<prompt.name>` is not
a built-in, `catalog.findCommand(name)` and `catalog.findSkill(name)` are both `undefined`, and `prompt.name` has no
whitespace, `"` or control character. The item's description is `(mcp prompt) <description>`, or `(mcp prompt)` when
the description is absent or blank, through the same `displayText` the catalog items use. `ChatApp` creates the
index once per mount with `host.mcp?.prompts` and the screen's `cwd`, keeps a counter state that `onChange` bumps,
and passes `index.rows()` into the menu memo, whose dependencies gain the counter.

### Integration

Symbols read and used as they are:

- `resourceCall`, `callFailureReason`, `CLOSED_REASON`, `resourceRequestOptions` — `packages/nax-agent/src/mcp/connect.ts`.
- `cancellableDelay` — `packages/nax-agent/src/mcp/delay.ts`; `redactMcpReason` — `packages/nax-agent/src/mcp/redact.ts`.
- `createResourceOperations`, `listEntries` (the deadline pattern) — `packages/nax-agent/src/mcp/pool-resources.ts`.
- `ProviderTool.builtin` — `packages/nax-agent/src/tools/provider-types.ts`.
- `validateImageAttachments`, `MAX_IMAGES_PER_MESSAGE`, `MAX_REQUEST_IMAGE_BASE64_CHARS`, `ImageAttachment` — `@nathapp/nax-agent`.
- `MENTION_TOTAL_MAX_CHARS` — `packages/nax/src/chat/mentions/types.ts`.
- `parseSlashCommand`, `acpDispatch`, `runSlashCommand` — `packages/nax/src/tui/chat/slash-commands.ts`.
- `parseSkillInvocation` — `packages/nax/src/chat/skill-invocation.ts`; `imageRows` — `packages/nax/src/tui/chat/mention-send.ts`.
- `inMemoryServer` and its fixture types — `packages/nax-agent/test/helpers/mcp-servers.ts`; `fakeConnection` — `packages/nax-agent/test/helpers/mcp-pool-fakes.ts`.

Symbols this feature changes (the baseline is given only to locate the code; it is never the interface to
implement): `McpConnection`, `McpServerConnection`, `connectMcp`'s `liveConnection`, `connectMcpServer`, `McpPool`,
`createMcpPool`, `ChatMcpState`, `createChatMcp`, `TranscriptEntry` (`skill`), `sentEntries`, `skillLines`,
`SlashOutcome`, `catalogCommand`, `ChatApp.runCommand`, `slashMenuItemsForModel`, `inMemoryServer` — each target is
stated in the sections above.

### Failure Handling

| Failure | Behaviour |
|:--|:--|
| `prompts/list` or `prompts/get` fails at the connection | `McpCallError` with the `MCP prompt list failed:` / `MCP prompt get <name> failed:` prefix |
| The pool cannot reach a connection, or it offers no prompts | `promptEntries` → `undefined`; `getPrompt` → `ok: false` with the table's reason |
| `getPrompt` outlives its deadline | `ok: false`, `timed out after <n> ms`; the request is not re-sent |
| A server fails the chat gate | no menu rows; `/server:prompt` → `prompt <line> not sent: MCP server "<id>" listed no prompts` (step 1: `entries` answers `undefined`). `offers no prompts to this chat` reaches the person only when the gate passes at `entries` and fails at `get` |
| Unknown prompt name, bad arguments | notice (no prompt / usage); nothing sent |
| Too-long prompt body | notice; nothing sent |
| Image part the brain or the limits refuse | text note in its place; the prompt is still sent |

## Out of Scope

- Argument completion (`completion/complete`) and any argument picker: arguments are typed positionally.
- `notifications/prompts/list_changed`: the menu keeps the listing it made when the chat opened; the run path asks the server again each time.
- Retrying a menu listing that failed or timed out: that server has no menu rows until the next chat start.
- MCP prompts on an ACP brain, in `nax agents run`, the ACP agent, koda, or any surface other than the nax chat TUI.
- Audio parts attached as audio: they are always a text note.
- A prompt name containing whitespace, `"` or a control character: never offered and never run.
- A transfer cap on a `prompts/get` answer: the whole answer is received before the `MENTION_TOTAL_MAX_CHARS` check refuses an oversized body.
- Any change to the MCP lock format, `nax mcp lock`, 2a's provider gating, or the `<nax-mentions>` envelope.
- `/help` overlay counts or rows for MCP prompts.
- Prompts whose `server:prompt` name a built-in, catalog command or skill already answers (ruling 2): unreachable by design.

## Stories

1. **US-001: prompts on the MCP connection** — `Workdir: packages/nax-agent` — No dependencies.
   `connectMcp` and `connectMcpServer` carry the `prompts` flag, `listPrompts` and `getPrompt`; `inMemoryServer` serves prompts.
2. **US-002: pool prompt operations** — `Workdir: packages/nax-agent` — Depends on US-001.
   `createMcpPool` gains `promptEntries` and `getPrompt` (new `pool-prompts.ts`); the `./mcp` entry exports the types.
3. **US-003: ChatMcpPrompts** — `Workdir: packages/nax` — Depends on US-002.
   `createChatMcp` exposes `state.prompts`, gated on the server's own tools; `@/chat` exports the type.
4. **US-004: prompt rendering and envelope** — `Workdir: packages/nax` — Depends on US-001, US-002.
   `renderMcpPrompt`, `buildMcpPromptMessage`, `parseMcpPromptMessage`.
5. **US-005: prompt transcript row** — `Workdir: packages/nax` — Depends on US-004.
   `sentEntries` turns the envelope into an `mcp` skill entry; `skillLines` labels it `MCP prompt`.
6. **US-006: prompt arguments** — `Workdir: packages/nax` — Depends on US-001.
   `parsePromptArgs` and `promptUsage` in the new `mcp-prompt-args.ts`.
7. **US-007: prompt send preparation** — `Workdir: packages/nax` — Depends on US-003, US-004, US-006.
   `prepareMcpPromptSend` in the new `mcp-prompt-send.ts`.
8. **US-008: /server:prompt dispatch and screen wiring** — `Workdir: packages/nax` — Depends on US-005, US-007.
   The `mcp-prompt` slash outcome from `catalogCommand`, and `ChatApp.runCommand` sending through `prepareMcpPromptSend`.
9. **US-009: prompt rows in the / menu** — `Workdir: packages/nax` — Depends on US-003, US-008.
   `createMcpPromptIndex` and `slashMenuItemsForModel`'s prompt rows, wired in `ChatApp`.
10. **US-010: docs and changelogs** — `Workdir: .` — Depends on US-001, US-002, US-003, US-004, US-005, US-006, US-007, US-008, US-009.
   The chat and MCP guides describe /server:prompt; both changelogs record the change.

Ten stories, one capability (MCP prompts in nax chat): the split follows the layers and the AC gate, not separate features.

Paths below are repo-rooted.

### Context Files

**US-001**
- `packages/nax-agent/src/mcp/connect.ts` — `liveConnection`, `resourceCall`, `resourceRequestOptions`, `listResourcesAll`
- `packages/nax-agent/src/mcp/server-connect.ts` — resource verb forwarding
- `packages/nax-agent/src/mcp/types.ts` — `McpConnection`, resource types
- `packages/nax-agent/test/unit/mcp/connect-resources.test.ts` — fixture-server connection test patterns
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `inMemoryServer`, `FixtureResources`

**US-002**
- `packages/nax-agent/src/mcp/pool-resources.ts` — `createResourceOperations`, `listEntries`
- `packages/nax-agent/src/mcp/pool.ts` — `McpPool`, `createMcpPool`, `entry`
- `packages/nax-agent/test/helpers/mcp-pool-fakes.ts` — fake server connections
- `packages/nax-agent/test/unit/mcp/pool-resource-entries.test.ts` — listing test patterns, `Object.assign` onto a fake connection

**US-003**
- `packages/nax/src/chat/chat-mcp.ts` — `createChatResources`, `offersBuiltinResource`, `_chatMcpDeps`
- `packages/nax/test/unit/chat/chat-mcp-resources.test.ts` — stubbing pool and providers

**US-004**
- `packages/nax/src/chat/skill-invocation.ts` — envelope parse pattern
- `packages/nax-agent/src/session/image-input.ts` — `validateImageAttachments` and the image limits

**US-005**
- `packages/nax/src/tui/chat/mention-send.ts` — `sentEntries`, `imageRows`
- `packages/nax/src/tui/chat/layout.ts` — `skillLines`
- `packages/nax/test/unit/tui/chat/mention-send.test.ts` — `sentEntries` test patterns

**US-006**
- `packages/nax-agent/src/mcp/types.ts` — `McpPromptArgument` (added by US-001)
- `packages/nax/src/tui/chat/slash-commands.ts` — `parseSlashCommand`, how `rest` is cut from the line

**US-007**
- `packages/nax/src/chat/chat-mcp.ts` — `ChatMcpPrompts` (created by US-003)
- `packages/nax/src/chat/mcp-prompt-message.ts` — created by US-004, used here
- `packages/nax/src/chat/mentions/types.ts` — `MENTION_TOTAL_MAX_CHARS`

**US-008**
- `packages/nax/src/tui/chat/slash-commands.ts` — `catalogCommand`, `SlashOutcome`, `runSlashCommand`
- `packages/nax/src/tui/chat/ChatApp.tsx` — `runCommand`, `sendTurn`
- `packages/nax/test/ui/chat/slash-commands.test.tsx` — slash command screen tests
- `packages/nax/test/ui/chat/chat-app-resource-mentions.test.tsx` — a host with `mcp` stubs

**US-009**
- `packages/nax/src/tui/chat/slash-menu.ts` — `slashMenuItemsForModel`, `catalogItems`, `displayText`
- `packages/nax/src/tui/chat/ChatApp.tsx` — the `menuItems` memo
- `packages/nax/test/ui/chat/slash-menu-winners.test.tsx` — name-winner tests
- `packages/nax/test/ui/chat/slash-menu-acp.test.tsx` — ACP brain menu tests

**US-010**
- `docs/guides/chat.md` — `## Skills, commands and subagents`
- `docs/guides/mcp-and-interception.md` — the resources section 2a added

### Creates

**US-001**
- `packages/nax-agent/src/mcp/prompt-content.ts` — `toPromptContent`, the SDK content to `McpPromptContent` mapping
- `packages/nax-agent/test/unit/mcp/connect-prompts.test.ts` — connection and server-layer prompt tests

**US-002**
- `packages/nax-agent/src/mcp/pool-prompts.ts` — `createPromptOperations`, `McpPromptOperations`, `McpPromptAnswer`
- `packages/nax-agent/test/unit/mcp/pool-prompts.test.ts` — pool prompt tests

**US-003**
- `packages/nax/test/unit/chat/chat-mcp-prompts.test.ts` — `ChatMcpPrompts` tests

**US-004**
- `packages/nax/src/chat/mcp-prompt-message.ts` — render, build, parse
- `packages/nax/test/unit/chat/mcp-prompt-message.test.ts` — render, build and parse tests

**US-005**
- `packages/nax/test/unit/tui/chat/layout-mcp-prompt.test.ts` — the layout of an `mcp` skill entry

**US-006**
- `packages/nax/src/tui/chat/mcp-prompt-args.ts` — `parsePromptArgs`, `promptUsage`
- `packages/nax/test/unit/tui/chat/mcp-prompt-args.test.ts` — argument tests

**US-007**
- `packages/nax/src/tui/chat/mcp-prompt-send.ts` — `prepareMcpPromptSend`
- `packages/nax/test/unit/tui/chat/mcp-prompt-send.test.ts` — prepare tests

**US-008**
- `packages/nax/test/ui/chat/chat-app-mcp-prompts.test.tsx` — slash outcome and screen-level run tests

**US-009**
- `packages/nax/src/tui/chat/mcp-prompt-index.ts` — `createMcpPromptIndex`
- `packages/nax/test/unit/tui/chat/mcp-prompt-index.test.ts` — index tests
- `packages/nax/test/ui/chat/slash-menu-mcp-prompts.test.tsx` — menu row tests

**US-010**
None.

### Modifies

**US-001**
- `packages/nax-agent/src/mcp/types.ts` — adds the prompt types and the three optional prompt members of `McpConnection`; existing members unchanged.
- `packages/nax-agent/src/mcp/connect.ts` — `liveConnection` sets `prompts` from the server's capabilities and implements `listPrompts` and `getPrompt` through `resourceCall`; resource and tool behaviour unchanged.
- `packages/nax-agent/src/mcp/server-types.ts` — `McpServerConnection` gains the three optional prompt members.
- `packages/nax-agent/src/mcp/server-connect.ts` — forwards the prompt flag and verbs like the resource verbs.
- `packages/nax-agent/test/helpers/mcp-servers.ts` — `inMemoryServer` gains the optional sixth parameter `prompts?: FixturePrompts` and the fixture gains `promptCalls`, as the Design's fixture section states; existing callers unchanged.

**US-002**
- `packages/nax-agent/src/mcp/pool.ts` — `McpPool` also extends `Partial<McpPromptOperations>`; `createMcpPool` spreads `createPromptOperations`'s result into the pool.
- `packages/nax-agent/src/mcp/index.ts` — exports the six prompt types.
- `packages/nax-agent/api/nax-agent.api.txt` — regenerated by `bun run api:update` for the new exports.

**US-003**
- `packages/nax/src/chat/chat-mcp.ts` — adds `ChatMcpPrompts` and `ChatMcpState.prompts`; existing fields unchanged.
- `packages/nax/src/chat/index.ts` — exports the `ChatMcpPrompts` type.

**US-004**
- `packages/nax/src/chat/index.ts` — exports `renderMcpPrompt`, `buildMcpPromptMessage` and `parseMcpPromptMessage`.

**US-005**
- `packages/nax/src/tui/chat/transcript-model.ts` — the `skill` entry gains `origin?: "mcp"`.
- `packages/nax/src/tui/chat/mention-send.ts` — `sentEntries` recognises the mcp-prompt envelope right after the skill check.
- `packages/nax/src/tui/chat/layout.ts` — `skillLines` labels an `mcp` entry `MCP prompt <name>`.
- `packages/nax/test/unit/tui/chat/mention-send.test.ts` — gains the `sentEntries` cases for the mcp-prompt envelope; existing cases unchanged.

**US-006**
None. US-006 only creates files.

**US-007**
None. US-007 only creates files: it consumes US-003's, US-004's and US-006's exports without changing them.

**US-008**
- `packages/nax/src/tui/chat/slash-commands.ts` — `SlashOutcome` gains `mcp-prompt`; `catalogCommand` returns it before `unknown command`.
- `packages/nax/src/tui/chat/ChatApp.tsx` — `runCommand` narrows the `mcp-prompt` outcome before the catalog-command fall-through and sends it through `sendTurn` with a prepare step.

**US-009**
- `packages/nax/src/tui/chat/slash-menu.ts` — `slashMenuItemsForModel` takes an optional third `promptRows` argument and appends the prompt items.
- `packages/nax/src/tui/chat/ChatApp.tsx` — creates the prompt index once per mount and feeds its rows and change counter into the menu memo.

**US-010**
- `docs/guides/chat.md` — the Skills, commands and subagents section gains a /server:prompt [args] entry: runs one MCP prompt, positional arguments, which servers qualify, the menu rows, name precedence.
- `docs/guides/mcp-and-interception.md` — a prompts paragraph after the resources section: gate, what is sent, image handling.
- `packages/nax-agent/CHANGELOG.md` — under the Unreleased heading, an Added entry: MCP prompts on the connection and the pool, and the exported prompt types.
- `packages/nax/CHANGELOG.md` — under the Unreleased heading, an Added entry: /server:prompt MCP prompt commands in nax chat.

### Seams

- US-002 consumes US-001's `listPrompts` and `getPrompt`: its ACs build `createMcpPool` over fake connections whose verbs are spies.
- US-003 consumes US-002's `promptEntries` and `getPrompt`: its ACs stub the pool with spies and assert their arguments.
- US-007 consumes US-003's `ChatMcpPrompts`, US-004's render and build, and US-006's `parsePromptArgs`: its ACs call `prepareMcpPromptSend` with a stub `prompts` and assert the stub's calls.
- US-008 consumes US-007's `prepareMcpPromptSend` and US-005's row: its screen ACs mount `ChatApp` with a host whose `mcp.prompts` is a stub, type and submit `/docs:review a.ts`, and assert `host.send`'s message and the drawn row.
- US-009 consumes US-003's `entries` and US-008's name precedence: its screen ACs mount `ChatApp` and assert the drawn menu rows.

## Acceptance Criteria

### US-001 — prompts on the MCP connection

The ACs connect with `connectMcp` to an `inMemoryServer` whose `prompts` fixture lists `review` (description
`Review a file`, arguments `file` required and `focus` with no `required`) and `hello` (no arguments), unless an
AC says otherwise.

- `[unit]` the connection's `prompts` is `true` for a fixture with prompts.
- `[unit]` the connection's `prompts` is `false` for a fixture without prompts.
- `[unit]` `listPrompts({ signal, timeoutMs: 1000 })` resolves `review` first, with `description` `Review a file` and `arguments` `[{ name: "file", required: true }, { name: "focus", required: false }]`.
- `[unit]` the `hello` entry from `listPrompts` has `arguments` equal to `[]`.
- `[unit]` two `listPrompts` calls on a fixture whose `listTtlMs` is `60000` append two `prompts/list` entries to the fixture's `promptCalls`.
- `[unit]` `getPrompt("review", { file: "a.ts" }, opts)` appends `{ method: "prompts/get", name: "review", args: { file: "a.ts" } }` to the fixture's `promptCalls`.
- `[unit]` a fixture `get` answering one user text message `Review a.ts` makes `getPrompt` resolve `messages` `[{ role: "user", content: { type: "text", text: "Review a.ts" } }]`.
- `[unit]` a fixture `get` answering an assistant text message makes `getPrompt` resolve a message whose `role` is `assistant`.
- `[unit]` a fixture image part `{ data: "aGk=", mimeType: "image/png" }` resolves content `{ type: "image", mimeType: "image/png", data: "aGk=" }`.
- `[unit]` a fixture audio part of base64 `aGk=` resolves content `{ type: "audio", mimeType, bytes: 2 }`.
- `[unit]` a fixture embedded text resource resolves content `{ type: "resource", uri, text }`.
- `[unit]` a fixture embedded blob resource of base64 `aGk=` resolves content `{ type: "resource", uri, blobBytes: 2 }`.
- `[unit]` a fixture resource link resolves content `{ type: "resource_link", uri, name }`.
- `[unit]` `getPrompt("nope", {}, opts)` against a fixture `get` that throws for `nope` rejects with `McpCallError` whose message starts with `MCP prompt get nope failed: `.
- `[unit]` `listPrompts` on a fixture with `listError` set rejects with `McpCallError` whose message starts with `MCP prompt list failed: `.
- `[unit]` `listPrompts` after `close()` rejects with `McpCallError` whose message starts with `MCP prompt list failed: `.
- `[unit]` `connectMcpServer` over the prompts fixture forwards `prompts` as `true`.
- `[unit]` `connectMcpServer`'s `getPrompt("review", { file: "a.ts" }, { timeoutMs: 1000 })` resolves the fixture's messages.
- `[unit]` `connectMcpServer` over a stubbed shared connection with no `listPrompts` rejects `listPrompts({ timeoutMs: 1000 })` with `McpCallError` `MCP prompt list failed: the connection does not support prompts`.
- `[unit]` `connectMcpServer` over a stubbed shared connection with no `getPrompt` rejects `getPrompt("review", {}, { timeoutMs: 1000 })` with `McpCallError` `MCP prompt get review failed: the connection does not support prompts`.

Build/static gate note (US-001): `bun run typecheck` and `bun run check:all` in `packages/nax-agent`.

### US-002 — pool prompt operations

The ACs build `createMcpPool` over one enabled server `docs` whose fake connection (`fakeConnection`, extended with
`Object.assign` as `pool-resource-entries.test.ts` does) has `prompts: true` and `listPrompts` / `getPrompt` spies,
unless an AC says otherwise.

- `[unit]` `pool.promptEntries("docs", "/w", { timeoutMs: 500 })` resolves the list the connection's `listPrompts` resolved.
- `[unit]` `pool.promptEntries` calls the connection's `listPrompts` exactly once, with `timeoutMs: 500`.
- `[unit]` `pool.promptEntries` for a server id the pool does not know resolves `undefined`.
- `[unit]` `pool.promptEntries` whose connection's `prompts` is `false` resolves `undefined` without calling `listPrompts`.
- `[unit]` `pool.promptEntries` whose `listPrompts` rejects resolves `undefined`.
- `[unit]` `pool.promptEntries` with `timeoutMs: 100` whose `listPrompts` never settles resolves `undefined` after the deadline.
- `[unit]` `pool.getPrompt("docs", "/w", "review", { file: "a.ts" }, { timeoutMs: 500 })` calls the connection's `getPrompt` once with `"review"`, `{ file: "a.ts" }` and `{ timeoutMs: 500 }`.
- `[unit]` `pool.getPrompt` resolves `{ ok: true, result }` with the result the connection's `getPrompt` resolved.
- `[unit]` `pool.getPrompt` for a server whose connect fails resolves `{ ok: false, reason: 'MCP server "docs" is unavailable' }`.
- `[unit]` `pool.getPrompt` whose connection's `prompts` is `false` resolves `{ ok: false, reason: 'MCP server "docs" offers no prompts' }` without calling `getPrompt`.
- `[unit]` `pool.getPrompt` whose `getPrompt` rejects with `McpCallError("MCP prompt get review failed: boom")` resolves `{ ok: false, reason: "MCP prompt get review failed: boom" }`.
- `[unit]` `pool.getPrompt` for an http server `docs` configured with header value `s3cret`, whose `getPrompt` rejects with a message containing `s3cret`, resolves a `reason` that does not include `s3cret`.
- `[unit]` `pool.getPrompt` with `timeoutMs: 100` whose `getPrompt` never settles resolves `{ ok: false, reason: "MCP prompt get review failed: timed out after 100 ms" }`.
- `[unit]` in the same deadline setup, the connection's `getPrompt` was called exactly once.
- `[unit]` a value `{ ok: false, reason: "x" }` typed as `McpPromptAnswer` imported from `@nathapp/nax-agent/mcp` type-checks, and `McpPromptInfo` and `McpPromptResult` import from the same entry.
- `[integration]` `createMcpPool` over one url server (with `_mcpTransportDeps.create` replaced to return an `inMemoryServer` fixture's client transport, as `connect-resources.test.ts` does) whose fixture serves prompt `hello` answers `getPrompt("docs", "/w", "hello", {}, { timeoutMs: 1000 })` with `ok: true` and the fixture's one message.

Build/static gate note (US-002): `bun run typecheck`, `bun run check:all` and `bun run check:api` in `packages/nax-agent`.

### US-003 — ChatMcpPrompts

The ACs stub `_chatMcpDeps.createMcpPool` with a stub pool whose `promptEntries` and `getPrompt` are spies,
`_chatMcpDeps.readLock`, and `_chatMcpDeps.createMcpProviders` with providers whose `id` is the server id and whose
`tools(workdir)` returns the chosen tools. One enabled configured server `docs` with `timeoutMs: 7000`, whose
provider returns one tool `search` with no `builtin`, unless an AC says otherwise.

- `[unit]` `createChatMcp` with no enabled MCP server returns `state.prompts` undefined.
- `[unit]` `createChatMcp` with enabled configured servers `docs` and `tickets` returns `state.prompts.ids` equal to `["docs", "tickets"]`.
- `[unit]` `state.prompts.entries("docs", "/w")` calls the pool's `promptEntries` once with `"docs"`, `"/w"` and `{ timeoutMs: 7000 }`.
- `[unit]` `state.prompts.entries("docs", "/w")` resolves the list the pool's `promptEntries` resolved.
- `[unit]` `state.prompts.entries("docs", "/w")` calls the `docs` provider's `tools` with `"/w"`.
- `[unit]` `state.prompts.entries` when the `docs` provider's tools are only `list_resources` and `read_resource` marked `builtin: true` resolves `undefined` without calling `promptEntries`.
- `[unit]` `state.prompts.entries` when the `docs` provider's `tools` resolves `[]` resolves `undefined`.
- `[unit]` `state.prompts.entries` when the `docs` provider's `tools` rejects resolves `undefined`.
- `[unit]` `state.prompts.entries("ghost", "/w")` for an id no provider has resolves `undefined`.
- `[unit]` `state.prompts.entries` when the pool's `promptEntries` rejects resolves `undefined`.
- `[unit]` `state.prompts.get("docs", "/w", "review", { file: "a.ts" })` calls the pool's `getPrompt` once with `"docs"`, `"/w"`, `"review"`, `{ file: "a.ts" }` and `{ timeoutMs: 7000 }`.
- `[unit]` `state.prompts.get` resolves the pool's `getPrompt` answer unchanged.
- `[unit]` `state.prompts.get` when the `docs` provider offers only builtin tools resolves `{ ok: false, reason: 'MCP server "docs" offers no prompts to this chat' }` without calling `getPrompt`.
- `[unit]` `state.prompts.get` over a stub pool with no `getPrompt` method resolves `{ ok: false, reason: 'MCP server "docs" offers no prompts to this chat' }`.
- `[unit]` with the real `createMcpProviders` over a stub pool whose `listTools` returns one tool `search` and a `readLock` whose lock lists `docs` with no admitted tool, `state.prompts.entries("docs", "/w")` resolves `undefined` without calling `promptEntries`.
- `[unit]` with the real `createMcpProviders` and a lock that admits `search` for `docs`, `state.prompts.entries("docs", "/w")` calls the pool's `promptEntries` once.

Build/static gate note (US-003): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-004 — prompt rendering and envelope

`renderMcpPrompt` ACs use `{ readsImages: true, model: "m1" }` unless an AC says otherwise; `PNG` below is a valid
base64 PNG.

- `[unit]` `renderMcpPrompt` of two user text messages `a` and `b` returns `{ body: "a\n\nb", images: [] }`.
- `[unit]` `renderMcpPrompt` of a user text `q` then an assistant text `r` returns body `"q\n\n[assistant]\nr"`.
- `[unit]` `renderMcpPrompt` of one user image part `{ mimeType: "image/png", data: PNG }` returns `{ body: "[Image #1]", images: [{ mimeType: "image/png", data: PNG }] }`.
- `[unit]` `renderMcpPrompt` of two image parts returns body `"[Image #1]\n\n[Image #2]"`.
- `[unit]` `renderMcpPrompt` of an image part with `readsImages: false` returns `{ body: "[image content, image/png, not attached: m1 cannot read images]", images: [] }`.
- `[unit]` `renderMcpPrompt` of an image part with `mimeType` `image/bmp` returns `images` `[]`.
- `[unit]` `renderMcpPrompt` of an image part with `mimeType` `image/bmp` returns a body starting with `[image content, image/bmp, not attached: `.
- `[unit]` `renderMcpPrompt` of `MAX_IMAGES_PER_MESSAGE + 1` image parts returns `MAX_IMAGES_PER_MESSAGE` images.
- `[unit]` in the same setup, the body's last paragraph is `[image content, image/png, not attached: more than 10 images]`.
- `[unit]` `renderMcpPrompt` of five `image/png` parts whose `data` is each a valid base64 string of 4,194,308 characters (each under the per-image cap; together over `MAX_REQUEST_IMAGE_BASE64_CHARS`) returns a body whose fifth paragraph ends `not attached: images over the per-message size limit]`.
- `[unit]` `renderMcpPrompt` of an audio part `{ mimeType: "audio/wav", bytes: 12 }` returns body `[audio content, audio/wav, 12 bytes, not shown]`.
- `[unit]` `renderMcpPrompt` of a resource part with text `t` returns body `t`.
- `[unit]` `renderMcpPrompt` of a resource part with `blobBytes: 5` returns body `[binary content, 5 bytes, not shown]`.
- `[unit]` `renderMcpPrompt` of a resource link `{ uri: "mem://a", name: "a" }` returns body `[resource link: a mem://a]`.
- `[unit]` `renderMcpPrompt` of `messages: []` returns body `""`.
- `[unit]` `buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "B" })` returns `<mcp-prompt server="docs" name="review">\nB\n</mcp-prompt>\n\na.ts`.
- `[unit]` `buildMcpPromptMessage` with `args` `""` returns a message ending in `\n</mcp-prompt>`.
- `[unit]` `parseMcpPromptMessage` of `buildMcpPromptMessage(x)` returns `x` for a body containing the text `</mcp-prompt>`.
- `[unit]` `parseMcpPromptMessage` of `buildMcpPromptMessage(x)` with `args` `""` returns `x`.
- `[unit]` `parseMcpPromptMessage("hello")` returns `undefined`.
- `[unit]` `parseMcpPromptMessage` of `<mcp-prompt server="docs" name="r">` followed by a newline and `body` with no closing delimiter returns `undefined`.

Build/static gate note (US-004): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-005 — prompt transcript row

`M` below is `buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "l1\nl2\nl3" })`.

- `[unit]` `sentEntries(M)` returns `[{ kind: "skill", name: "docs:review", args: "a.ts", body: "l1\nl2\nl3", origin: "mcp" }]`.
- `[unit]` `sentEntries(M, [one PNG image])` returns the same skill entry followed by one image row.
- `[unit]` `sentEntries` of a `buildSkillInvocationMessage` message returns a `skill` entry with no `origin` key.
- `[unit]` the layout of the `mcp` skill entry from `sentEntries(M)`, collapsed, draws a row containing `MCP prompt docs:review · 3 lines`.
- `[unit]` the layout of a skill entry with no `origin` draws a row containing `skill ` followed by its name.

Build/static gate note (US-005): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-006 — prompt arguments

`[file req, focus opt]` below is `[{ name: "file", required: true }, { name: "focus", required: false }]`.

- `[unit]` `parsePromptArgs('a.ts "be strict"', [file req, focus opt])` returns `{ ok: true, args: { file: "a.ts", focus: "be strict" } }`.
- `[unit]` `parsePromptArgs("a.ts be very strict", [file req, focus opt])` returns `focus` `be very strict`.
- `[unit]` `parsePromptArgs("a.ts", [file req, focus opt])` returns `args` `{ file: "a.ts" }`.
- `[unit]` `parsePromptArgs("", [file req])` returns `{ ok: false }`.
- `[unit]` `parsePromptArgs("x", [])` returns `{ ok: false }`.
- `[unit]` `parsePromptArgs('"a b', [file req])` returns `file` `a b`.
- `[unit]` `parsePromptArgs('""', [file req])` returns `{ ok: true, args: { file: "" } }`.
- `[unit]` `parsePromptArgs('"a"b', [file req, focus opt])` returns `args` `{ file: "a", focus: "b" }`.
- `[unit]` `promptUsage("docs", "review", [file req, focus opt])` returns `usage: /docs:review <file> [focus]`.
- `[unit]` `parsePromptArgs('"a b" c', [file req])` returns `file` `"a b" c` (the last argument takes the rest of the line as typed).

Build/static gate note (US-006): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-007 — prompt send preparation

`[file req, focus opt]` is as in US-006. Prepare ACs use `serverId` `docs`, `prompt` `review`, `cwd` `/w`, model `m1`, and a stub `prompts` whose `ids` is `["docs"]`,
whose `entries` resolves `[{ name: "review", arguments: [file req, focus opt] }]`, and whose `get` resolves
`{ ok: true, result: { messages: [{ role: "user", content: { type: "text", text: "Review it" } }] } }`, unless an AC
says otherwise.

- `[unit]` `prepareMcpPromptSend` with rest `" a.ts"` calls `prompts.get` once with `"docs"`, `"/w"`, `"review"` and `{ file: "a.ts" }`.
- `[unit]` `prepareMcpPromptSend` with rest `" a.ts"` returns `message` equal to `buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "Review it" })`.
- `[unit]` `prepareMcpPromptSend` with rest `""` returns notice `usage: /docs:review <file> [focus]`.
- `[unit]` `prepareMcpPromptSend` with `entries` resolving `undefined` returns notice `prompt /docs:review not sent: MCP server "docs" listed no prompts`.
- `[unit]` `prepareMcpPromptSend` for prompt `nope` returns notice `prompt /docs:nope not sent: no prompt "nope" on MCP server "docs"`.
- `[unit]` `prepareMcpPromptSend` for prompt `a"b`, with `entries` listing a prompt named `a"b`, returns notice `prompt /docs:a"b not sent: no prompt "a"b" on MCP server "docs"`.
- `[unit]` `prepareMcpPromptSend` for a prompt whose listed name contains the control character U+0007 returns a notice starting with `prompt /docs:`.
- `[unit]` `prepareMcpPromptSend` with `get` resolving `{ ok: false, reason: "boom\nmore" }` returns notice `prompt /docs:review not sent: boom`.
- `[unit]` `prepareMcpPromptSend` with `get` resolving `{ ok: true, result: { messages: [] } }` returns notice `prompt /docs:review not sent: the prompt returned no content`.
- `[unit]` `prepareMcpPromptSend` with `get` resolving a text message of `MENTION_TOTAL_MAX_CHARS + 1` characters returns a notice starting with `prompt /docs:review not sent: the prompt is longer than`.
- `[unit]` `prepareMcpPromptSend` with a text-only result does not call `acceptsImages`.
- `[unit]` `prepareMcpPromptSend` with a result carrying one PNG image part and `acceptsImages` resolving `true` returns `images` with that one image.
- `[unit]` `prepareMcpPromptSend` with a result carrying one PNG image part and `acceptsImages` rejecting returns a message containing `not attached: m1 cannot read images`.
- `[unit]` `prepareMcpPromptSend` with `entries` rejecting `new Error("x")` returns notice `prompt /docs:review not sent: x`.

- `[unit]` `prepareMcpPromptSend` for prompt `a\u0007b`, with `entries` listing a prompt with that name, does not call `get`.

Build/static gate note (US-007): `bun run typecheck` and `bun run check:all` in `packages/nax`.

### US-008 — /server:prompt dispatch and screen wiring

Outcome ACs call `runSlashCommand` on a native brain with a host whose `mcp.prompts.ids` is `["docs"]` and whose
catalog is empty, unless an AC says otherwise. Screen ACs mount `ChatApp` on a native model with a host whose
`mcp.prompts` is a stub with `ids` `["docs"]`, `entries` resolving `[{ name: "review", arguments: [{ name: "file",
required: true }] }]` and `get` resolving one user text message `Review it`.

- `[unit]` `runSlashCommand` for `/docs:review a.ts` returns `{ kind: "mcp-prompt", serverId: "docs", prompt: "review", rest: " a.ts" }`.
- `[unit]` `runSlashCommand` for `/docs:review` when the catalog's `findCommand("docs:review")` returns a command returns the `command` outcome.
- `[unit]` `runSlashCommand` for `/docs:review` when the catalog's `findSkill("docs:review")` returns a skill returns a `send` outcome.
- `[unit]` `runSlashCommand` for `/other:review` shows `unknown command /other:review`.
- `[unit]` `runSlashCommand` for `/docs:` shows `unknown command /docs:`.
- `[integration]` typing `/docs:review a.ts` and pressing return makes `host.send` receive `buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "Review it" })`.
- `[integration]` after that send, the transcript draws a row containing `MCP prompt docs:review`.
- `[integration]` typing `/docs:review` and pressing return draws the notice `usage: /docs:review <file>`, and `host.send` is not called.
- `[integration]` with `entries` resolving `undefined` (the server failed the gate), typing `/docs:review a.ts` and pressing return draws the notice `prompt /docs:review not sent: MCP server "docs" listed no prompts`, and `host.send` is not called.
- `[integration]` with `get` resolving one user image part (a valid PNG) and `host.acceptsImages` resolving `true`, typing `/docs:review a.ts` and pressing return makes `host.send` receive exactly one image.

Build/static gate note (US-008): `bun run typecheck` and `bun run check:all` in `packages/nax`; screen tests run under `test:ui`.

### US-009 — prompt rows in the / menu

Index ACs build `createMcpPromptIndex(prompts, "/w", onChange)` with `prompts` a stub whose `ids` is `["docs"]` and
whose `entries` is a spy, and `onChange` a spy, unless an AC says otherwise. `row(name, description?)` below is
`{ serverId: "docs", prompt: { name, description, arguments: [] } }`.

- `[unit]` creating the index calls `entries("docs", "/w")` once.
- `[unit]` with `ids` `["docs", "tickets"]`, creating the index calls `entries` for `docs` only; `entries` for `tickets` is called once after the `docs` listing settles.
- `[unit]` before `entries` settles, `rows()` returns `[]`.
- `[unit]` after `entries` resolves `[{ name: "review", arguments: [] }]`, `rows()` returns `[{ serverId: "docs", prompt: { name: "review", arguments: [] } }]`.
- `[unit]` after `entries` resolves a list, `onChange` has been called exactly once.
- `[unit]` when `entries` resolves `undefined`, `onChange` is not called.
- `[unit]` when `entries` rejects, `rows()` returns `[]`.
- `[unit]` with `prompts` undefined, `rows()` returns `[]`.
- `[unit]` when `dispose()` is called before `entries` resolves a list, `onChange` is not called and `rows()` returns `[]`.
- `[unit]` `slashMenuItemsForModel(undefined, "m1", [row("review", "Review a file")])` ends with the item `{ name: "docs:review", description: "(mcp prompt) Review a file" }`.
- `[unit]` `[row("review")]` yields an item whose description is `(mcp prompt)`.
- `[unit]` a row whose `docs:review` the catalog's `findCommand` answers yields no `(mcp prompt)` item.
- `[unit]` a row whose `docs:review` the catalog's `findSkill` answers yields no `(mcp prompt)` item.
- `[unit]` `[row("re view")]` yields no `(mcp prompt)` item.
- `[unit]` `[row('a"b')]` yields no `(mcp prompt)` item.
- `[unit]` a row whose name contains the control character U+0007 yields no `(mcp prompt)` item.
- `[unit]` `[row("review", "\u001b[31mred")]` yields a description with no escape character.
- `[unit]` `slashMenuItemsForModel` for an `acp:` model with `[row("review")]` returns no `(mcp prompt)` item.
- `[integration]` `ChatApp` mounted with a host whose `mcp.prompts` has `ids` `["docs"]` and an `entries` spy resolving `[{ name: "review", description: "Review a file", arguments: [] }]`: after the listing resolves, typing `/doc` draws a menu row `docs:review` with `(mcp prompt) Review a file`.
- `[integration]` in the same setup, `entries` was called once at mount, before anything was typed.

Build/static gate note (US-009): `bun run typecheck` and `bun run check:all` in `packages/nax`; screen tests run under `test:ui`.

### US-010 — docs and changelogs

**No-test:** documentation only; no code loads these files.

- `[review]` `docs/guides/chat.md`, `## Skills, commands and subagents`: a /server:prompt [args] entry states that it runs one MCP prompt with positional arguments.
- `[review]` `docs/guides/chat.md`, the same entry: states that only servers whose own tools the agent may call offer prompts, and that built-ins and catalog commands win a name clash.
- `[review]` `docs/guides/mcp-and-interception.md`, after the resources section: a prompts paragraph states that image parts are attached when the model reads images and noted otherwise.
- `[review]` `packages/nax-agent/CHANGELOG.md`, the Unreleased Added list: an entry for MCP prompts on the connection and the pool and the exported prompt types.
- `[review]` `packages/nax/CHANGELOG.md`, the Unreleased Added list: an entry for /server:prompt MCP prompt commands in nax chat.
